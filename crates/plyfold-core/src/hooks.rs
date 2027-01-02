//! Plugin hooks (schema 3): a plugin's handler run when a turn ends, before a merge, when a session is created and when
//! a comparison ends. Each runs in its own sandbox (see plyfold_workflow::run_hook) and reaches Plyfold only through
//! the calls its plugin's permissions allow, answered here for the session the event is about.
//!
//! A hook that fails or runs too long is reported to the session and stops nothing; only a `before_merge` hook that
//! returns `{ block: "reason" }` stops the merge.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::plugins::{self, HookEvent, HookSpec, PluginInfo};
use crate::{CoreError, Engine, EngineEvent};

/// Checks run by hooks at once, across every session, so hooks on many sessions do not swamp the machine
const HOOK_CHECKS: usize = 2;
/// A check a hook runs is stopped after this long
const CHECK_TIMEOUT: Duration = Duration::from_secs(10 * 60);
/// What a hook gets of a check's output: the end, where failures usually are
const KEEP_OUTPUT: usize = 32 * 1024;
/// A hook's prompt to its session
const MAX_PROMPT: usize = 32 * 1024;

/// A PR title (in characters, as GitHub counts them) and body (in bytes) a `pr_create` hook may set
const MAX_PR_TITLE: usize = 256;
const MAX_PR_BODY: usize = 60 * 1024;
/// How long what the `branch_status` hooks said is reused before they are asked again
const BRANCH_STATUS_FOR: Duration = Duration::from_secs(60);

/// What a `branch_status` hook says about a session's branch, for the Git pane
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct BranchStatus {
    /// The plugin's name
    pub plugin: String,
    /// `pass`, `fail`, `pending` or `neutral`; `error` when the hook failed (the label says why)
    pub state: String,
    pub label: Option<String>,
    /// An https link to the details
    pub url: Option<String>,
}

/// A PR title and body the caller drafted; either may be absent
#[derive(Debug, Clone, Default, PartialEq)]
pub struct PrDraft {
    pub title: Option<String>,
    pub body: Option<String>,
}

/// Per session: when its `branch_status` hooks last answered, and what they said
type BranchStatusCache = Mutex<HashMap<String, (Instant, Vec<BranchStatus>)>>;

fn branch_statuses() -> &'static BranchStatusCache {
    static CACHE: OnceLock<BranchStatusCache> = OnceLock::new();
    CACHE.get_or_init(Default::default)
}

fn clipped(v: &Value, max: usize) -> Option<String> {
    let s = v.as_str()?.trim();
    if s.is_empty() {
        return None;
    }
    let mut end = s.len().min(max);
    while !s.is_char_boundary(end) {
        end -= 1;
    }
    Some(s[..end].to_string())
}

/// As [`clipped`], counted in characters: for text people read, which has the same room in every language
fn clipped_chars(v: &Value, max: usize) -> Option<String> {
    let s = v.as_str()?.trim();
    (!s.is_empty()).then(|| s.chars().take(max).collect())
}

pub(crate) fn check_slots() -> &'static tokio::sync::Semaphore {
    static SLOTS: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    SLOTS.get_or_init(|| tokio::sync::Semaphore::new(HOOK_CHECKS))
}

/// What a hook returned and which plugin it came from
pub struct HookRun {
    pub plugin: String,
    pub result: Result<Value, String>,
}

impl Engine {
    /// Ask a plugin's source for its items (the new session draft lists them). `repo` is the repository a repository
    /// plugin belongs to; `query` is what the person typed, passed as is
    pub async fn source_items(&self, dir: &str, repo: Option<&str>, source: &str, query: &str) -> Result<Vec<plugins::SourceItem>, CoreError> {
        let repos: Vec<String> = repo.map(str::to_string).into_iter().collect();
        let plugin = self
            .list_plugins(&repos)
            .into_iter()
            .find(|p| p.dir == dir && p.state == plugins::PluginState::Loaded)
            .ok_or_else(|| CoreError::Plugin("the plugin is not loaded".into()))?;
        let spec = plugin.sources.iter().find(|s| s.id == source).ok_or_else(|| CoreError::Plugin(format!("the plugin has no source \"{source}\"")))?;
        let code = plugins::hook_source(Path::new(&plugin.dir), &spec.script).map_err(CoreError::Plugin)?;
        let host = Arc::new(SourceHost { engine: self.clone(), net: Arc::new(Net::of(&plugin)), handle: tokio::runtime::Handle::current() });
        // Only its network permissions: a source reaches no session, so git, checks, prompts and notices throw
        let permissions: Vec<String> = plugin.permissions.iter().filter(|p| plyfold_workflow::network_host(p).is_some()).cloned().collect();
        let event = json!({ "on": "source", "source": source, "query": query.chars().take(200).collect::<String>() });
        let limits = plyfold_workflow::HookLimits { run_time: SOURCE_TIME, ..Default::default() };
        let out = tokio::task::spawn_blocking(move || {
            let rt = tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?;
            rt.block_on(plyfold_workflow::run_hook(&code, event, &permissions, host, limits))
        })
        .await
        .map_err(|e| CoreError::Plugin(e.to_string()))?
        .map_err(CoreError::Plugin)?;
        plugins::source_items(&out).map_err(CoreError::Plugin)
    }

    /// Turn a plugin's hooks on or off (the Plugins screen)
    pub fn set_plugin_hooks(&self, dir: &str, enabled: bool) -> Result<(), CoreError> {
        let path = self.plugin_approvals_path();
        let mut approvals = plugins::Approvals::load(&path);
        let dir = plugins::dir_key(std::path::Path::new(dir));
        if enabled {
            approvals.hooks_off.remove(&dir);
        } else {
            approvals.hooks_off.insert(dir);
        }
        approvals.save(&path).map_err(|e| CoreError::Plugin(e.to_string()))?;
        self.forget_plugins();
        Ok(())
    }

    /// Save or remove (`None`) one of a plugin's secrets. Only names the plugin declares are kept
    /// (`repo` is the repository of a repository plugin)
    pub fn set_plugin_secret(&self, dir: &str, repo: Option<&str>, name: &str, value: Option<&str>) -> Result<(), CoreError> {
        let repos: Vec<String> = repo.map(str::to_string).into_iter().collect();
        let declared = self.list_plugins(&repos).into_iter().any(|p| p.dir == dir && p.secrets.iter().any(|x| x.name == name));
        let dir = Path::new(dir);
        if !declared {
            return Err(CoreError::Plugin(format!("the plugin declares no secret \"{name}\"")));
        }
        let account = plugins::secret_account(dir, name);
        let result = match value.map(str::trim).filter(|v| !v.is_empty()) {
            Some(v) => self.inner.secrets.set(&account, v),
            None => self.inner.secrets.delete(&account),
        };
        result.map_err(|e| CoreError::Plugin(e.to_string()))
    }

    /// Which of a plugin's secrets have a value saved
    pub fn plugin_secrets_set(&self, dir: &str, names: &[String]) -> Vec<String> {
        let dir = Path::new(dir);
        names.iter().filter(|n| self.inner.secrets.get(&plugins::secret_account(dir, n)).is_ok_and(|v| !v.is_empty())).cloned().collect()
    }

    /// The hooks for `event` that the session's plugins declare and that are on
    fn hooks_for(&self, id: &str, event: HookEvent) -> Vec<(PluginInfo, HookSpec)> {
        let Ok(rec) = self.inner.store.get_session(id) else { return Vec::new() };
        self.session_plugins(&rec)
            .into_iter()
            .filter(|p| p.hooks_enabled)
            .flat_map(|p| p.hooks.iter().filter(|h| h.on == event).cloned().map(|h| (p.clone(), h)).collect::<Vec<_>>())
            .collect()
    }

    /// What every hook receives: the event and the session it is about (no paths)
    fn hook_event(&self, id: &str, event: HookEvent, extra: Value) -> Value {
        let rec = self.inner.store.get_session(id).ok();
        let mut out = json!({
            "on": event.as_str(),
            "session": rec.map(|r| json!({
                "id": r.id,
                "title": r.title,
                "profile": r.profile,
                "agent": r.agent,
                "branch": r.branch,
                "repo": r.repo_path.as_deref().and_then(|p| Path::new(p).file_name()).map(|n| n.to_string_lossy().into_owned()),
            })),
        });
        if let (Some(out), Value::Object(extra)) = (out.as_object_mut(), extra) {
            out.extend(extra);
        }
        out
    }

    /// Run the session's hooks for `event` one after another and return what each gave back. A failure is reported
    /// to the session as a warning
    pub async fn run_hooks(&self, id: &str, event: HookEvent, extra: Value) -> Vec<HookRun> {
        self.run_hooks_with(id, event, extra, true).await
    }

    /// `run_hooks`, reporting a failure to the session only when `warn` (a hook asked on every look at the Git pane
    /// would fill the conversation)
    async fn run_hooks_with(&self, id: &str, event: HookEvent, extra: Value, warn: bool) -> Vec<HookRun> {
        // Finding them may read the plugins' files
        let (engine, session) = (self.clone(), id.to_string());
        let hooks = tokio::task::spawn_blocking(move || engine.hooks_for(&session, event)).await.unwrap_or_default();
        if hooks.is_empty() {
            return Vec::new();
        }
        let payload = self.hook_event(id, event, extra);
        let mut out = Vec::new();
        for (plugin, hook) in hooks {
            let result = match plugins::hook_source(Path::new(&plugin.dir), &hook.script) {
                Ok(source) => {
                    let host = Arc::new(Host {
                        engine: self.clone(),
                        session: id.to_string(),
                        plugin: plugin.name.clone(),
                        net: Arc::new(Net::of(&plugin)),
                        handle: tokio::runtime::Handle::current(),
                    });
                    let (payload, permissions) = (payload.clone(), plugin.permissions.clone());
                    // QuickJS is not Send: the handler gets a thread and a runtime of its own; its calls run on the engine's
                    tokio::task::spawn_blocking(move || {
                        let rt = tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?;
                        rt.block_on(plyfold_workflow::run_hook(&source, payload, &permissions, host, plyfold_workflow::HookLimits::default()))
                    })
                    .await
                    .map_err(|e| e.to_string())
                    .and_then(|r| r)
                }
                Err(e) => Err(e),
            };
            if let (true, Err(e)) = (warn, &result) {
                let name = &plugin.name;
                let on = event.as_str();
                self.inner.notice_warn(
                    id,
                    plyfold_i18n::tr!(
                        "プラグイン「{name}」の {on} フックが失敗しました: {e}",
                        "The {on} hook of the plugin \"{name}\" failed: {e}",
                        "插件“{name}”的 {on} 钩子失败：{e}",
                        "Falló el hook {on} del plugin «{name}»: {e}",
                        "O hook {on} do plugin \"{name}\" falhou: {e}",
                        "Le hook {on} du plugin « {name} » a échoué : {e}",
                        "플러그인 \"{name}\"의 {on} 훅이 실패했습니다: {e}",
                        "Хук {on} плагина «{name}» завершился с ошибкой: {e}"
                    ),
                );
            }
            out.push(HookRun { plugin: plugin.name, result });
        }
        out
    }

    /// Run hooks without waiting for them
    pub(crate) fn spawn_hooks(&self, id: &str, event: HookEvent, extra: Value) {
        let (engine, id) = (self.clone(), id.to_string());
        tokio::spawn(async move {
            engine.run_hooks(&id, event, extra).await;
        });
    }

    /// Ask the session's `before_merge` hooks; the first that returns `{ block: "reason" }` stops the merge
    pub async fn before_merge(&self, id: &str) -> Result<(), CoreError> {
        let repo = self.inner.store.get_session(id).ok().and_then(|r| r.repo_path);
        let target = match repo {
            Some(repo) => tokio::task::spawn_blocking(move || plyfold_worktree::current_branch(Path::new(&repo))).await.ok().flatten(),
            None => None,
        };
        for run in self.run_hooks(id, HookEvent::BeforeMerge, json!({ "target": target })).await {
            let Ok(v) = run.result else { continue };
            let Some(reason) = v.get("block").and_then(Value::as_str).map(str::trim).filter(|r| !r.is_empty()) else { continue };
            let reason: String = reason.chars().take(500).collect();
            let name = run.plugin;
            return Err(CoreError::Plugin(plyfold_i18n::tr!(
                "プラグイン「{name}」がマージを中止しました: {reason}",
                "The plugin \"{name}\" stopped the merge: {reason}",
                "插件“{name}”阻止了合并：{reason}",
                "El plugin «{name}» detuvo la fusión: {reason}",
                "O plugin \"{name}\" impediu a mesclagem: {reason}",
                "Le plugin « {name} » a arrêté la fusion : {reason}",
                "플러그인 \"{name}\"이 병합을 막았습니다: {reason}",
                "Плагин «{name}» остановил слияние: {reason}"
            )));
        }
        Ok(())
    }

    /// Open a PR for the session's branch, with the title and body a `pr_create` hook gives (the first that gives each).
    /// What no hook gives comes from `draft` (a title and body the caller wrote, e.g. from a comparison), then the defaults
    pub async fn create_pr_checked(&self, id: &str, draft: PrDraft) -> Result<String, CoreError> {
        let repo = self.inner.store.get_session(id).ok().and_then(|r| r.repo_path);
        let target = match repo {
            Some(repo) => tokio::task::spawn_blocking(move || plyfold_worktree::current_branch(Path::new(&repo))).await.ok().flatten(),
            None => None,
        };
        let (mut title, mut body) = (None, None);
        for run in self.run_hooks(id, HookEvent::PrCreate, json!({ "target": target })).await {
            let Ok(v) = run.result else { continue };
            title = title.or_else(|| clipped_chars(&v["title"], MAX_PR_TITLE));
            body = body.or_else(|| clipped(&v["body"], MAX_PR_BODY));
        }
        title = title.or_else(|| clipped_chars(&Value::String(draft.title?), MAX_PR_TITLE));
        body = body.or_else(|| clipped(&Value::String(draft.body?), MAX_PR_BODY));
        let engine = self.clone();
        let id = id.to_string();
        tokio::task::spawn_blocking(move || engine.create_pr_with(&id, title, body)).await.map_err(|e| CoreError::Plugin(e.to_string()))?
    }

    /// What the session's `branch_status` hooks say about its branch. Answers are reused for a minute unless `fresh`;
    /// a failure becomes an `error` row instead of a warning in the conversation
    pub async fn branch_status(&self, id: &str, fresh: bool) -> Vec<BranchStatus> {
        if !fresh
            && let Some((at, rows)) = branch_statuses().lock().unwrap().get(id)
            && at.elapsed() < BRANCH_STATUS_FOR
        {
            return rows.clone();
        }
        let rows: Vec<BranchStatus> = self
            .run_hooks_with(id, HookEvent::BranchStatus, Value::Null, false)
            .await
            .into_iter()
            .filter_map(|run| match run.result {
                Ok(v) => {
                    let state = v["state"].as_str().filter(|s| matches!(*s, "pass" | "fail" | "pending" | "neutral"))?.to_string();
                    let url = clipped(&v["url"], 2048).filter(|u| u.starts_with("https://"));
                    Some(BranchStatus { plugin: run.plugin, state, label: clipped_chars(&v["label"], 120), url })
                }
                Err(e) => Some(BranchStatus { plugin: run.plugin, state: "error".into(), label: clipped(&Value::String(e), 200), url: None }),
            })
            .collect();
        branch_statuses().lock().unwrap().insert(id.to_string(), (Instant::now(), rows.clone()));
        rows
    }

    /// Merge after the `before_merge` hooks agree
    pub async fn merge_checked(&self, id: &str, shown: Option<&str>) -> Result<String, CoreError> {
        self.before_merge(id).await?;
        let engine = self.clone();
        let id = id.to_string();
        let shown = shown.map(str::to_string);
        tokio::task::spawn_blocking(move || engine.merge(&id, shown.as_deref())).await.map_err(|e| CoreError::Plugin(e.to_string()))?
    }

    /// A comparison ended with a run taken: run `compare_end` hooks on that run's session
    pub fn compare_ended(&self, record: &plyfold_store::ComparisonRecord) {
        let Some(taken) = record.taken_session.as_deref() else { return };
        let runs: Vec<Value> = record
            .runs
            .iter()
            .map(|r| {
                json!({
                    "session": r.session_id,
                    "profile": r.profile,
                    "branch": r.branch,
                    "files": r.files,
                    "added": r.added,
                    "removed": r.removed,
                    "checks": r.checks.iter().map(|c| json!({ "command": c.command, "status": c.status })).collect::<Vec<_>>(),
                })
            })
            .collect();
        self.spawn_hooks(taken, HookEvent::CompareEnd, json!({ "comparison": { "title": record.title, "taken": taken, "runs": runs } }));
    }

    /// The next turn of `id` was started by a hook: its end runs no `turn_end` hooks, so a hook cannot loop
    fn mark_hook_prompt(&self, id: &str) {
        self.inner.hook_prompts.lock().unwrap().insert(id.to_string());
    }

    /// Whether the turn that just ended was started by a hook (and forget it)
    pub(crate) fn took_hook_prompt(&self, id: &str) -> bool {
        self.inner.hook_prompts.lock().unwrap().remove(id)
    }

    /// A check from the repository's settings, run in the session's folder
    async fn hook_check(&self, id: &str, command: &str) -> Result<Value, String> {
        let (rec, dir) = self.git_workspace(id).map_err(|e| e.to_string())?;
        let declared = rec.repo_path.as_deref().map(|r| self.repo_settings(r).checks).unwrap_or_default();
        if !declared.iter().any(|c| c == command) {
            return Err(format!("\"{command}\" is not one of the repository's checks ({})", declared.join(", ")));
        }
        let _slot = check_slots().acquire().await.map_err(|e| e.to_string())?;
        Ok(run_check(&dir, command).await)
    }
}

/// Run `command` in a shell in `dir`, with a time limit, and describe how it went
pub(crate) async fn run_check(dir: &PathBuf, command: &str) -> Value {
    let started = Instant::now();
    let mut cmd = if cfg!(windows) {
        let mut c = tokio::process::Command::new("cmd");
        c.arg("/C").arg(command);
        c
    } else {
        let mut c = tokio::process::Command::new("sh");
        c.arg("-c").arg(command);
        c
    };
    cmd.current_dir(dir).stdin(std::process::Stdio::null()).kill_on_drop(true);
    let (status, code, output) = match tokio::time::timeout(CHECK_TIMEOUT, cmd.output()).await {
        Err(_) => ("timeout", None, String::new()),
        Ok(Err(e)) => ("failed", None, e.to_string()),
        Ok(Ok(out)) => {
            let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
            text.push_str(&String::from_utf8_lossy(&out.stderr));
            (if out.status.success() { "passed" } else { "failed" }, out.status.code(), text)
        }
    };
    let cut = output.len() > KEEP_OUTPUT;
    let output = if cut {
        let mut start = output.len() - KEEP_OUTPUT;
        while !output.is_char_boundary(start) {
            start += 1;
        }
        output[start..].to_string()
    } else {
        output
    };
    json!({ "command": command, "status": status, "exit_code": code, "output": output, "truncated": cut, "duration_ms": started.elapsed().as_millis() as u64 })
}

/// A call's task, stopped when nobody waits for it any more
struct AbortOnDrop(tokio::task::JoinHandle<Result<Value, String>>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl Future for AbortOnDrop {
    type Output = Result<Value, String>;
    fn poll(mut self: Pin<&mut Self>, cx: &mut std::task::Context<'_>) -> std::task::Poll<Self::Output> {
        Pin::new(&mut self.0).poll(cx).map(|r| r.map_err(|e| e.to_string()).and_then(|r| r))
    }
}

/// What one hook run may reach on the network: its plugin's declared hosts and secrets, and how many requests it
/// has made
struct Net {
    hosts: Vec<String>,
    dir: PathBuf,
    secrets: Vec<String>,
    made: std::sync::atomic::AtomicUsize,
}

impl Net {
    fn of(p: &PluginInfo) -> Self {
        Self {
            hosts: p.permissions.iter().filter_map(|x| plyfold_workflow::network_host(x)).map(str::to_string).collect(),
            dir: PathBuf::from(&p.dir),
            secrets: p.secrets.iter().map(|x| x.name.clone()).collect(),
            made: Default::default(),
        }
    }
}

/// Answers a source's calls: only the network, since a source is about no session
struct SourceHost {
    engine: Engine,
    net: Arc<Net>,
    handle: tokio::runtime::Handle,
}

impl plyfold_workflow::HookHost for SourceHost {
    fn call(&self, method: String, args: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
        let (engine, net) = (self.engine.clone(), self.net.clone());
        Box::pin(AbortOnDrop(self.handle.spawn(async move {
            match method.as_str() {
                "fetch" => net_fetch(&engine, &net, args).await,
                other => Err(format!("a source has no session to use {other} on")),
            }
        })))
    }
}

/// How long a source may take to answer
const SOURCE_TIME: Duration = Duration::from_secs(30);

/// Answers one hook's calls for the session its event is about
struct Host {
    engine: Engine,
    session: String,
    plugin: String,
    net: Arc<Net>,
    /// The engine's runtime, where the calls run (the handler's own runtime ends with it)
    handle: tokio::runtime::Handle,
}

impl plyfold_workflow::HookHost for Host {
    fn call(&self, method: String, args: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
        let (engine, id, plugin, net) = (self.engine.clone(), self.session.clone(), self.plugin.clone(), self.net.clone());
        let call = AbortOnDrop(self.handle.spawn(async move { answer(engine, id, plugin, net, method, args).await }));
        // A handler that times out drops the call: what it started (a check) stops with it
        Box::pin(call)
    }
}

async fn answer(engine: Engine, id: String, plugin: String, net: Arc<Net>, method: String, args: Value) -> Result<Value, String> {
    match method.as_str() {
        "fetch" => net_fetch(&engine, &net, args).await,
        "git.changedFiles" => {
            let diff = blocking(&engine, move |e| e.diff(&id)).await?;
            Ok(Value::Array(
                diff.files
                    .iter()
                    .map(|f| json!({ "path": f.path, "added": f.added, "removed": f.removed, "untracked": f.untracked, "binary": f.binary }))
                    .collect(),
            ))
        }
        "git.diffStat" => {
            let stats = blocking(&engine, move |e| e.diff_stats(&id, false)).await?;
            serde_json::to_value(stats).map_err(|e| e.to_string())
        }
        "checks.commands" => {
            let rec = engine.inner.store.get_session(&id).map_err(|e| e.to_string())?;
            Ok(json!(rec.repo_path.as_deref().map(|r| engine.repo_settings(r).checks).unwrap_or_default()))
        }
        "checks.run" => {
            let command = args.get("command").and_then(Value::as_str).unwrap_or_default().trim().to_string();
            engine.hook_check(&id, &command).await
        }
        "session.prompt" => {
            let text = args.get("text").and_then(Value::as_str).unwrap_or_default().trim().to_string();
            if text.is_empty() {
                return Err("the prompt is empty".into());
            }
            if text.len() > MAX_PROMPT {
                return Err(format!("the prompt is longer than {} KB", MAX_PROMPT / 1024));
            }
            engine.mark_hook_prompt(&id);
            match engine.prompt(&id, &text).await {
                Ok(()) => Ok(Value::Null),
                Err(e) => {
                    engine.took_hook_prompt(&id);
                    Err(e.to_string())
                }
            }
        }
        "notify" => {
            let text = |k: &str, max: usize| args.get(k).and_then(Value::as_str).unwrap_or_default().chars().take(max).collect::<String>();
            let (title, body) = (text("title", 120), text("body", 500));
            if title.trim().is_empty() {
                return Err("the notification has no title".into());
            }
            engine.inner.emit(EngineEvent::PluginNotify { session_id: id, plugin, title, body });
            Ok(Value::Null)
        }
        other => Err(format!("plyfold has no call {other}")),
    }
}

/// A request a hook or a source makes: only to its plugin's hosts, with only the secrets it declares
async fn net_fetch(engine: &Engine, net: &Net, args: Value) -> Result<Value, String> {
    use std::sync::atomic::Ordering;
    if net.made.fetch_add(1, Ordering::SeqCst) >= plugins::MAX_FETCHES {
        return Err(format!("a hook may make at most {} requests", plugins::MAX_FETCHES));
    }
    let req: plugins::FetchRequest = serde_json::from_value(args).map_err(|e| format!("Invalid request: {e}"))?;
    // Only the secrets the plugin declares, read when a request needs one
    let wanted = [req.url.as_str(), req.body.as_deref().unwrap_or_default()]
        .into_iter()
        .chain(req.headers.values().filter_map(Value::as_str))
        .any(|t| t.contains("{{secret:"));
    let mut secrets = std::collections::HashMap::new();
    if wanted {
        for name in &net.secrets {
            let account = plugins::secret_account(&net.dir, name);
            let store = engine.inner.secrets.clone();
            if let Ok(Ok(v)) = tokio::task::spawn_blocking(move || store.get(&account)).await
                && !v.is_empty()
            {
                secrets.insert(name.clone(), v);
            }
        }
    }
    plugins::hook_fetch(req, &net.hosts, &secrets).await
}

async fn blocking<T: Send + 'static>(engine: &Engine, f: impl FnOnce(&Engine) -> Result<T, CoreError> + Send + 'static) -> Result<T, String> {
    let engine = engine.clone();
    tokio::task::spawn_blocking(move || f(&engine)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_people_read_is_cut_by_characters() {
        let long = Value::String("題".repeat(300));
        assert_eq!(clipped_chars(&long, MAX_PR_TITLE).unwrap().chars().count(), MAX_PR_TITLE);
        assert_eq!(clipped_chars(&Value::String("  a ".into()), 120).as_deref(), Some("a"));
        assert_eq!(clipped_chars(&Value::String("  ".into()), 120), None);
        assert_eq!(clipped_chars(&Value::Null, 120), None);
    }
}
