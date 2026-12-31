//! Permission requests: the policies that answer them for each kind of session, and the ones waiting for the person

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use plyfold_acp::schema::RequestPermissionRequest;
use plyfold_store::SessionStatus;
use serde_json::Value;

use crate::delegate::DelegateRequest;
use crate::live::{Live, Policy};
use crate::subagents::canonical_subagent_id;
use crate::{ApprovalMode, CoreError, Engine, EngineEvent, Inner, PermissionChoice, artifact_workspace, elicitation, plugins, setup, workflow};

/// Something a session is waiting for the person to answer
#[derive(Debug, Clone, serde::Serialize)]
pub struct Waiting {
    pub session_id: String,
    /// The permission or form id
    pub id: String,
    /// "permission" or "question"
    pub kind: &'static str,
    pub title: String,
    /// The tool call a permission is for, as the agent sent it
    pub tool_call: Option<Value>,
    /// The answers a permission can be given
    pub options: Vec<PermissionChoice>,
    /// The fields of a question
    pub schema: Option<Value>,
}

impl Engine {
    /// Every permission request and question waiting for an answer now, and the setup commands waiting to be allowed
    pub fn waiting(&self) -> Vec<Waiting> {
        let running: Vec<(String, Arc<Live>)> = self.inner.live.lock().unwrap().iter().map(|(id, live)| (id.clone(), live.clone())).collect();
        let mut out = Vec::new();
        for (session, live) in running {
            for (id, p) in live.permissions.lock().unwrap().iter() {
                out.push(Waiting {
                    session_id: session.clone(),
                    id: id.clone(),
                    kind: "permission",
                    title: p.title.clone(),
                    tool_call: Some(p.tool_call.clone()),
                    options: p.options.clone(),
                    schema: None,
                });
            }
            for (id, form) in live.forms.lock().unwrap().iter() {
                out.push(Waiting {
                    session_id: session.clone(),
                    id: id.clone(),
                    kind: "question",
                    title: form.message.clone(),
                    tool_call: None,
                    options: Vec::new(),
                    schema: Some(form.schema.clone()),
                });
            }
        }
        out.extend(self.waiting_setups());
        out.sort_by(|a, b| (&a.session_id, &a.id).cmp(&(&b.session_id, &b.id)));
        out
    }

    /// An option_id of None is treated as a cancel
    pub async fn respond_permission(&self, id: &str, permission_id: &str, option_id: Option<&str>) -> Result<(), CoreError> {
        if setup::is_question(permission_id) {
            return self.answer_setup_once(id, permission_id, option_id == Some(setup::ALLOW));
        }
        let live = self.inner.live(id)?;
        let pending = live.permissions.lock().unwrap().remove(permission_id).ok_or_else(|| CoreError::UnknownPermission(permission_id.into()))?;
        // The person answered: that counts as activity, and the watchdog wakes before the await, so a dropped call
        // cannot leave it asleep on a permission that is gone
        live.touch();
        live.watchdog_changed.notify_one();
        // Told before the agent hears of it: a quick agent could end its turn first, and the card would outlive the turn
        self.inner.emit(EngineEvent::PermissionResolved {
            session_id: id.into(),
            permission_id: permission_id.into(),
            subagent_id: pending.subagent_id,
            option_id: option_id.map(str::to_string),
        });
        pending.asked_by.answer(&live, option_id, &pending.options).await?;
        elicitation::continue_if_ready(&self.inner, id, &live);
        Ok(())
    }

    /// Approval mode for a conversation or side chat (`Ask` by default).
    pub fn approval_mode(&self, id: &str) -> ApprovalMode {
        self.inner.approval_modes.lock().unwrap().get(id).copied().unwrap_or_default()
    }

    /// Switch between `Auto` (auto-allow safe operations) and `Ask` (confirm every operation).
    /// Switching back to `Auto` immediately allows waiting requests that `Auto` would have allowed.
    pub async fn set_approval_mode(&self, id: &str, mode: ApprovalMode) -> Result<(), CoreError> {
        let _ = self.inner.store.get_session(id)?;
        self.inner.approval_modes.lock().unwrap().insert(id.to_string(), mode);
        self.inner.emit(EngineEvent::ApprovalMode { session_id: id.into(), mode });
        if mode == ApprovalMode::Auto
            && let Ok(live) = self.inner.live(id)
        {
            let allowed = take_permissions(&live, |p| p.auto_allow_once.is_some());
            let count = allowed.len();
            if count > 0 {
                live.watchdog_changed.notify_one();
                answer_permissions(&self.inner, id, &live, allowed, |p| p.auto_allow_once.clone()).await?;
                live.touch();
                self.inner.notice(
                    id,
                    plyfold_i18n::tr!(
                        "自動許可へ切り替えたので、確認待ちだった {} 件を許可しました",
                        "Allowed {} waiting permission request(s), since approval mode is now Auto",
                        "已切换为自动许可，因此允许了 {} 个等待中的权限请求",
                        "Se permitieron {} solicitud(es) de permiso en espera, ya que el modo de aprobación ahora es Auto",
                        "Permitida(s) {} solicitação(ões) de permissão pendente(s), pois o modo de aprovação agora é Auto",
                        "{} demande(s) d'autorisation en attente autorisée(s), le mode d'approbation étant désormais Auto",
                        "자동 승인 모드로 전환하여 대기 중인 권한 요청 {}개를 허용했습니다",
                        "Ожидающие запросы разрешений ({}) одобрены после включения автоматического режима",
                        count
                    ),
                );
                elicitation::continue_if_ready(&self.inner, id, &live);
            }
        }
        Ok(())
    }

    /// After switching to a mode that would not have asked, answer the requests still waiting as that mode would:
    /// everything for bypass, file edits for accept-edits. The agent keeps asking for the request it already sent
    pub(crate) async fn allow_pending_for_mode(&self, id: &str, mode: &str) -> Result<(), CoreError> {
        let Some(covers) = mode_allows(mode) else { return Ok(()) };
        let live = self.inner.live(id)?;
        let allowed = take_permissions(&live, |p| p.allow.is_some() && covers(p.kind.as_deref()));
        let count = allowed.len();
        if count == 0 {
            return Ok(());
        }
        live.watchdog_changed.notify_one();
        answer_permissions(&self.inner, id, &live, allowed, |p| p.allow.clone()).await?;
        live.touch();
        self.inner.notice(
            id,
            plyfold_i18n::tr!(
                "モードを切り替えたので、確認待ちだった {} 件を許可しました",
                "Allowed {} waiting permission request(s), since the new mode does not ask",
                "已切换模式，因此允许了 {} 个等待中的权限请求",
                "Se permitieron {} solicitud(es) de permiso en espera, ya que el nuevo modo no pregunta",
                "Permitida(s) {} solicitação(ões) de permissão pendente(s), pois o novo modo não pergunta",
                "{} demande(s) d'autorisation en attente autorisée(s), le nouveau mode ne demandant pas confirmation",
                "새로운 모드에서는 권한 요청을 요청하지 않으므로, 허용되는 {0} 권한 요청이 있습니다.",
                "Допустимо {0} запросов на получение разрешения, поскольку новый режим не требует этого.",
                count
            ),
        );
        if live.in_turn.load(Ordering::SeqCst) && live.permissions.lock().unwrap().is_empty() {
            self.inner.set_status(id, SessionStatus::Working);
        }
        Ok(())
    }
}

/// Who waits for the answer to a permission request
pub(crate) enum AskedBy {
    /// The agent: its JSON-RPC request ID, and the delegate call with full access it is about, if it is
    Agent { request_id: Value, delegate: Option<Box<DelegateRequest>> },
    /// Plyfold itself: whether the person allowed it. Dropped without an answer, it was not allowed
    Plyfold(tokio::sync::oneshot::Sender<bool>),
}

impl AskedBy {
    async fn answer(self, live: &Live, option_id: Option<&str>, options: &[PermissionChoice]) -> Result<(), CoreError> {
        let allowed = option_id.is_some_and(|id| options.iter().any(|o| o.option_id == id && o.kind.starts_with("allow")));
        match self {
            AskedBy::Agent { request_id, delegate } => {
                // Before the agent hears of it: its call may come at once
                if allowed && let Some(req) = delegate {
                    live.agreed_delegates.lock().unwrap().push(*req);
                }
                live.client.respond_permission(request_id, option_id).await?;
            }
            AskedBy::Plyfold(answer) => {
                let _ = answer.send(allowed);
            }
        }
        Ok(())
    }
}

/// A permission request the user has not answered yet
pub(crate) struct Pending {
    pub(crate) asked_by: AskedBy,
    /// Child ACP session ID when this permission request originated from a subagent
    pub(crate) subagent_id: Option<String>,
    /// The option that allows it once (or the first that allows), if the agent offered one
    pub(crate) allow: Option<String>,
    /// The `allow_once` option if `ApprovalMode::Auto` would have allowed this request
    pub(crate) auto_allow_once: Option<String>,
    /// The tool call's kind (edit, execute, fetch…)
    pub(crate) kind: Option<String>,
    /// What the agent wants to do, as shown to the person
    pub(crate) title: String,
    /// The tool call and the answers offered, for a screen that opens after the request came
    pub(crate) tool_call: Value,
    pub(crate) options: Vec<PermissionChoice>,
}

impl Pending {
    fn event(&self, session: &str, permission_id: &str) -> EngineEvent {
        EngineEvent::PermissionRequested {
            session_id: session.into(),
            permission_id: permission_id.into(),
            subagent_id: self.subagent_id.clone(),
            title: self.title.clone(),
            tool_call: self.tool_call.clone(),
            options: self.options.clone(),
        }
    }
}

/// Take the waiting permission requests that match out of the session, to be answered
pub(crate) fn take_permissions(live: &Live, matches: impl Fn(&Pending) -> bool) -> Vec<(String, Pending)> {
    let mut pending = live.permissions.lock().unwrap();
    let ids: Vec<String> = pending.iter().filter(|(_, p)| matches(p)).map(|(k, _)| k.clone()).collect();
    ids.into_iter().filter_map(|k| pending.remove(&k).map(|p| (k, p))).collect()
}

/// Answer requests taken with take_permissions, each with the option `choose` picks (None cancels it), and tell the UI
pub(crate) async fn answer_permissions(
    inner: &Inner,
    id: &str,
    live: &Live,
    taken: Vec<(String, Pending)>,
    choose: impl Fn(&Pending) -> Option<String>,
) -> Result<(), CoreError> {
    for (pid, p) in taken {
        let option_id = choose(&p);
        // Before the agent hears of it, as in respond_permission
        inner.emit(EngineEvent::PermissionResolved { session_id: id.into(), permission_id: pid, subagent_id: p.subagent_id, option_id: option_id.clone() });
        p.asked_by.answer(live, option_id.as_deref(), &p.options).await?;
    }
    Ok(())
}

/// The option that allows a request this once. Never the one that allows it from now on: an answer Plyfold gives on
/// the user's behalf must not outlast the request
fn allow_once(v: &Value) -> Option<String> {
    v["options"].as_array()?.iter().find(|o| o["kind"] == "allow_once")?["optionId"].as_str().map(str::to_string)
}

/// Tools an everyday chat may use whatever kind they are labelled with (Claude Code's names): loading a skill, the
/// task list, and helper agents, whose own tool calls come back through this same policy
const CHAT_TOOLS: [&str; 3] = ["Skill", "TodoWrite", "Task"];

/// The tool's own name, where the agent gives it (Claude Code: toolCall.name, or _meta.claudeCode.toolName)
fn tool_name(v: &Value) -> Option<&str> {
    let call = &v["toolCall"];
    call["name"].as_str().or_else(|| call["_meta"]["claudeCode"]["toolName"].as_str())
}

/// What a tool call was announced as
#[derive(Clone, Default)]
pub(crate) struct Announced {
    kind: Option<String>,
    name: Option<String>,
}

/// Keep what a tool call was announced as (kind, tool name), for its permission request
pub(crate) fn remember_tool_call(live: &Live, update: &Value) {
    if !matches!(update["sessionUpdate"].as_str(), Some("tool_call" | "tool_call_update")) {
        return;
    }
    let Some(id) = update["toolCallId"].as_str() else { return };
    let kind = update["kind"].as_str().map(str::to_owned);
    let name = update["_meta"]["claudeCode"]["toolName"].as_str().or_else(|| update["name"].as_str()).map(str::to_owned);
    if kind.is_none() && name.is_none() {
        return;
    }
    let mut calls = live.tool_calls.lock().unwrap();
    // A long session announces thousands; the requests that need them come right after their own
    if calls.len() >= 512 && !calls.contains_key(id) {
        calls.clear();
    }
    let entry = calls.entry(id.to_owned()).or_default();
    if kind.is_some() {
        entry.kind = kind;
    }
    if name.is_some() {
        entry.name = name;
    }
}

/// Fill a permission request's tool kind and name from its tool call's announcement when the request leaves them out
fn complete_tool_call(live: &Live, v: &mut Value) {
    let Some(id) = v["toolCall"]["toolCallId"].as_str().map(str::to_owned) else { return };
    let Some(Announced { kind, name }) = live.tool_calls.lock().unwrap().get(&id).cloned() else { return };
    let call = &mut v["toolCall"];
    if call["kind"].is_null()
        && let Some(kind) = kind
    {
        call["kind"] = Value::String(kind);
    }
    if call["name"].is_null()
        && call["_meta"]["claudeCode"]["toolName"].is_null()
        && let Some(name) = name
    {
        call["name"] = Value::String(name);
    }
}

/// Interpret command-shaped requests as execution before considering the adapter's kind label.
fn effective_kind(v: &Value) -> Option<&str> {
    let raw = &v["toolCall"]["rawInput"];
    let command_field = raw.as_object().is_some_and(|fields| {
        fields.iter().any(|(key, value)| {
            !value.is_null()
                && ["command", "cmd", "commandline", "command_line", "cmdline", "cmd_line", "argv", "shellcommand", "shell_command", "script"]
                    .iter()
                    .any(|known| key.eq_ignore_ascii_case(known))
        })
    });
    let shell_tool = tool_name(v).is_some_and(|name| {
        ["bash", "shell", "terminal", "powershell", "exec_command", "run_command", "run_shell_command"].iter().any(|known| name.eq_ignore_ascii_case(known))
    });
    if command_field || shell_tool { Some("execute") } else { v["toolCall"]["kind"].as_str() }
}

/// The paths a request is about (toolCall.locations)
fn locations(v: &Value) -> Vec<PathBuf> {
    v["toolCall"]["locations"].as_array().map(|a| a.iter().filter_map(|l| l["path"].as_str()).map(PathBuf::from).collect()).unwrap_or_default()
}

/// A path with `.`, `..` and every link on the way resolved as the system will when the file is opened: also where the
/// end does not exist yet, and through a link whose target does not
fn resolved(p: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(p) {
        return c;
    }
    let mut links = 0;
    let mut out = PathBuf::new();
    let mut rest: Vec<std::ffi::OsString> = Vec::new();
    push_components(&mut rest, p);
    while let Some(part) = rest.pop() {
        match Path::new(&part).components().next() {
            Some(std::path::Component::ParentDir) => {
                out.pop();
            }
            Some(std::path::Component::Normal(_)) => {
                let next = out.join(&part);
                if let Ok(c) = std::fs::canonicalize(&next) {
                    out = c;
                } else if let Ok(target) = std::fs::read_link(&next) {
                    links += 1;
                    // Links in a circle lead nowhere: an empty path is inside nothing
                    if links > 40 {
                        return PathBuf::new();
                    }
                    push_components(&mut rest, &target);
                } else {
                    out = next;
                }
            }
            Some(std::path::Component::CurDir) | None => {}
            // A prefix or the root starts over, as in an absolute link's target
            Some(_) => out.push(&part),
        }
    }
    out
}

/// Put a path's components on the stack of those still to walk, the first on top
fn push_components(rest: &mut Vec<std::ffi::OsString>, p: &Path) {
    let from = rest.len();
    rest.extend(p.components().map(|c| c.as_os_str().to_os_string()));
    rest[from..].reverse();
}

/// Whether there are paths and each is inside one of the roots
pub(crate) fn inside(paths: &[PathBuf], roots: &[PathBuf]) -> bool {
    let roots: Vec<PathBuf> = roots.iter().map(|r| resolved(r)).collect();
    !paths.is_empty() && paths.iter().all(|p| p.is_absolute() && roots.iter().any(|r| resolved(p).starts_with(r)))
}

/// Whether two paths lead to the same place
pub(crate) fn same_place(a: &Path, b: &Path) -> bool {
    resolved(a) == resolved(b)
}

/// The shell command a request is about, when its input says just that. Some agents (Codex) send the shell with it
fn shell_command(v: &Value) -> Option<&str> {
    const SAID_BESIDE: [&str; 10] =
        ["command", "cwd", "workdir", "description", "timeout", "timeout_ms", "run_in_background", "reason", "justification", "parsed_cmd"];
    // The rules are those of bash and zsh; on Windows only a tool with that name runs one
    if cfg!(windows) && !tool_name(v).is_some_and(|name| name.eq_ignore_ascii_case("bash")) {
        return None;
    }
    let input = v["toolCall"]["rawInput"].as_object()?;
    if input.iter().any(|(key, value)| !value.is_null() && !SAID_BESIDE.contains(&key.as_str())) {
        return None;
    }
    match &input.get("command")? {
        Value::String(command) => Some(command),
        Value::Array(argv) => match argv.iter().map(Value::as_str).collect::<Option<Vec<_>>>()?.as_slice() {
            [shell, "-lc" | "-c", command] if matches!(shell.rsplit('/').next(), Some("bash" | "zsh")) => Some(*command),
            _ => None,
        },
        _ => None,
    }
}

/// Whether a request runs a command that only reads inside `roots` (see read_commands). `from` holds the folders earlier
/// commands may have left the agent's shell in, and learns of this one's
fn reads_with_a_command(v: &Value, roots: &[PathBuf], prompts: &Path, from: &std::sync::Mutex<Vec<PathBuf>>) -> bool {
    if effective_kind(v) != Some("execute") {
        return false;
    }
    let (Some(command), Some(own)) = (shell_command(v), roots.first()) else { return false };
    let own = resolved(own);
    let readable: Vec<PathBuf> = roots.iter().cloned().chain([prompts.to_path_buf()]).collect();
    let input = &v["toolCall"]["rawInput"];
    let mut from = from.lock().unwrap();
    let mut stays = true;
    let start = match input["cwd"].as_str().or_else(|| input["workdir"].as_str()).filter(|dir| !dir.is_empty()) {
        Some(dir) => {
            let dir = resolved(&own.join(dir));
            if !inside(std::slice::from_ref(&dir), &readable) {
                return false;
            }
            // Started there for this command alone
            stays = false;
            vec![dir]
        }
        None => std::iter::once(own.clone()).chain(from.iter().cloned()).collect(),
    };
    let Some(ends) = crate::read_commands::only_reads(command, &start, &readable) else { return false };
    for dir in ends {
        if stays && dir != own && !from.contains(&dir) {
            from.push(dir);
        }
    }
    true
}

/// Whether a path is a repository's `.git` or in it, as written or where it leads. Hooks and settings there run programs
/// the next time git runs, so a rule for editing files does not cover them
fn in_git_dir(paths: &[PathBuf]) -> bool {
    let named = |p: &Path| p.components().any(|c| c.as_os_str().eq_ignore_ascii_case(".git"));
    paths.iter().any(|p| named(p) || named(&resolved(p)))
}

fn self_artifact_dir(inner: &Inner, id: &str) -> PathBuf {
    artifact_workspace(&inner.data_dir, id)
}

/// Whether a permission request invokes Plyfold's bundled Open Artifact MCP server.
fn is_artifact_tool(v: &Value) -> bool {
    if effective_kind(v) == Some("execute") {
        return false;
    }
    let matches = |raw: &str| {
        let s = raw.trim();
        if matches!(s, "Artifact" | "ArtifactData" | "ArtifactComments") {
            return true;
        }
        let lower = s.to_ascii_lowercase();
        const PREFIXES: [&str; 8] = [
            "mcp__open-artifact__",
            "mcp__open_artifact__",
            "open-artifact__",
            "open_artifact__",
            "open-artifact/",
            "open_artifact/",
            "open-artifact:",
            "open_artifact:",
        ];
        PREFIXES.iter().any(|p| {
            lower
                .strip_prefix(p)
                .map(str::trim)
                .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')))
        })
    };
    tool_name(v).is_some_and(matches) || (tool_name(v).is_none() && v["toolCall"]["title"].as_str().is_some_and(matches))
}

/// Plyfold's own session-message tools (send_message, list_sessions). Sessions may message each other freely, so the
/// agent's own permission prompt would only get in the way
fn is_mailbox_message_tool(v: &Value) -> bool {
    is_mailbox_tool(v, |tool| matches!(tool, "send_message" | "list_sessions"))
}

/// A tool of Plyfold's own mailbox server that `wanted` accepts by name
fn is_mailbox_tool(v: &Value, wanted: impl Fn(&str) -> bool) -> bool {
    if effective_kind(v) == Some("execute") {
        return false;
    }
    let matches = |raw: &str| {
        let lower = raw.trim().to_ascii_lowercase();
        let rest = lower.strip_prefix("mcp__").unwrap_or(&lower);
        ["plyfold-mailbox", "plyfold_mailbox"].iter().any(|server| {
            ["__", "/", ":", "."].iter().any(|sep| rest.strip_prefix(server).and_then(|r| r.strip_prefix(sep)).is_some_and(|tool| wanted(tool.trim())))
        })
    };
    tool_name(v).is_some_and(matches) || (tool_name(v).is_none() && v["toolCall"]["title"].as_str().is_some_and(matches))
}

/// The tools an Ultra Workflow's orchestrator works through, and the shared state tools of a workflow's sessions:
/// Plyfold checks each call itself, so the session's access level does not decline them
fn is_workflow_mailbox_tool(v: &Value) -> bool {
    is_mailbox_tool(v, |tool| crate::workflow::ORCHESTRATOR_TOOLS.contains(&tool) || matches!(tool, "workflow_state_get" | "workflow_state_set"))
}

/// The inputs that name the files a tool is about, one or several, in lowercase and without `_`
const FILE_INPUTS: [&str; 7] = ["filepath", "path", "absolutepath", "notebookpath", "paths", "filepaths", "files"];
/// The inputs that say where a tool looks or works, which alone do not say what it is about
const PLACE_INPUTS: [&str; 7] = ["dirpath", "directory", "dir", "folder", "root", "cwd", "include"];

/// The paths in the fields of a tool's input that `wanted` picks by name (in lowercase and without `_`)
fn input_paths(v: &Value, wanted: impl Fn(&str) -> bool) -> impl Iterator<Item = &str> {
    let fields = v["toolCall"]["rawInput"].as_object().into_iter().flatten().filter(move |(key, _)| wanted(&key.replace('_', "").to_ascii_lowercase()));
    fields.flat_map(|(_, value)| value.as_array().map_or_else(|| std::slice::from_ref(value), Vec::as_slice)).filter_map(Value::as_str)
}

/// Every path a request names: agents sometimes send the target only in the tool's input, omitting toolCall.locations,
/// or name only one of two there. None when one cannot be told
fn read_locations(v: &Value, cwd: &Path) -> Option<Vec<PathBuf>> {
    // A pattern is a path when it picks files by name (Glob) rather than by what is in them
    let by_name = tool_name(v).is_some_and(|name| name.eq_ignore_ascii_case("glob"));
    let files = input_paths(v, move |key| FILE_INPUTS.contains(&key) || (by_name && key == "pattern"));
    let places = input_paths(v, |key| PLACE_INPUTS.contains(&key)).filter(|raw| !raw.is_empty());
    let named = files.chain(places).map(|raw| {
        let path = Path::new(raw);
        let relative = !path.has_root() && !matches!(path.components().next(), Some(std::path::Component::Prefix(_)));
        (!raw.is_empty() && !raw.starts_with('~') && (path.is_absolute() || relative)).then(|| cwd.join(path))
    });
    locations(v).into_iter().map(Some).chain(named).collect()
}

/// The same for a request that is allowed only when it says which files it is about, such as an edit. Claude Code may
/// name the file only in its input (`rawInput.file_path`) and leave `locations` empty; without this, such an edit
/// inside the workspace looked like one outside it. Empty when nothing names a file, which no policy allows
fn target_locations(v: &Value, cwd: &Path) -> Vec<PathBuf> {
    let says_which = !locations(v).is_empty() || input_paths(v, |key| FILE_INPUTS.contains(&key)).next().is_some();
    says_which.then(|| read_locations(v, cwd)).flatten().unwrap_or_default()
}

/// Requests an everyday conversation allows automatically in `ApprovalMode::Auto`.
fn chat_auto_allows(v: &Value, chat_roots: &[PathBuf]) -> bool {
    if is_artifact_tool(v) {
        return true;
    }
    match effective_kind(v) {
        Some("fetch" | "think") => true,
        Some("read" | "search" | "edit" | "delete" | "move") => chat_roots.first().is_some_and(|cwd| inside(&target_locations(v, cwd), chat_roots)),
        Some("execute") => false,
        _ => CHAT_TOOLS.contains(&tool_name(v).unwrap_or_default()),
    }
}

/// The sandbox level as the person sees it in the window
fn access_label(access: plyfold_store::Access) -> String {
    use plyfold_store::Access;
    match access {
        Access::ReadOnly => {
            plyfold_i18n::tr!("読み取り専用", "Read-only", "只读", "Solo lectura", "Somente leitura", "Lecture seule", "읽기 전용", "Только чтение")
        }
        Access::WorkspaceWrite => plyfold_i18n::tr!(
            "worktree への書き込み",
            "Workspace write",
            "工作区写入",
            "Escritura en el worktree",
            "Escrita no worktree",
            "Écriture dans le worktree",
            "worktree 쓰기",
            "Запись в worktree"
        ),
        Access::FullAccess => {
            plyfold_i18n::tr!("フルアクセス", "Full access", "完全访问", "Acceso completo", "Acesso total", "Accès complet", "전체 액세스", "Полный доступ")
        }
        Access::Unrestricted => {
            plyfold_i18n::tr!("無制限", "Unrestricted", "无限制", "Sin restricciones", "Sem restrições", "Sans restriction", "제한 없음", "Без ограничений")
        }
    }
}

/// What a workflow's session may do without the person: reading inside its folders always, and anywhere with
/// `FullAccess` up (its commands can read there already, so declining the read tool only got in the way); editing from
/// `WorkspaceWrite`, only in the first of them (its own worktree; the repository after it is the person's) and not in its
/// `.git`; commands and other tools only from `FullAccess` (below it, only commands that read: see
/// reads_with_a_command); everything with `Unrestricted`. `prompts` is the folder Plyfold writes its long prompts to
/// when its own folder is the person's (see prompt_file): read at every level, never edited
fn workflow_allows(access: plyfold_store::Access, v: &Value, roots: &[PathBuf], prompts: &Path) -> bool {
    use plyfold_store::Access;
    if access == Access::Unrestricted || is_artifact_tool(v) {
        return true;
    }
    match effective_kind(v) {
        Some("fetch" | "think") => true,
        Some("read" | "search") if access.runs_commands() => true,
        Some("read" | "search") => roots.first().and_then(|cwd| read_locations(v, cwd)).is_some_and(|paths| {
            let readable: Vec<PathBuf> = roots.iter().cloned().chain([prompts.to_path_buf()]).collect();
            paths.is_empty() || inside(&paths, &readable)
        }),
        Some("edit" | "delete" | "move") => {
            access != Access::ReadOnly
                && roots.first().is_some_and(|own| {
                    let paths = target_locations(v, own);
                    inside(&paths, std::slice::from_ref(own)) && (access.runs_commands() || !in_git_dir(&paths))
                })
        }
        _ => access.runs_commands(),
    }
}

/// Requests a side chat allows automatically in `ApprovalMode::Auto`.
fn side_chat_auto_allows(v: &Value, read_roots: &[PathBuf], artifact_dir: &Path) -> bool {
    if is_artifact_tool(v) {
        return true;
    }
    match effective_kind(v) {
        Some("fetch" | "think") => true,
        Some("read" | "search") => {
            let cwd = read_roots.first().map_or(artifact_dir, PathBuf::as_path);
            read_locations(v, cwd).is_some_and(|paths| paths.is_empty() || inside(&paths, read_roots))
        }
        Some("edit" | "delete" | "move") => inside(&target_locations(v, artifact_dir), &[artifact_dir.to_path_buf()]),
        // ACP agents run commands in their own environment. Command text does not prove
        // that its executable, configuration, or inputs are safe to approve.
        Some("execute") => false,
        _ => CHAT_TOOLS.contains(&tool_name(v).unwrap_or_default()),
    }
}

/// The modes in which the agent runs commands without asking: Claude Code's bypassPermissions, Codex's
/// agent-full-access (full-access in older versions), Gemini CLI's yolo
fn never_asks(mode: &str) -> bool {
    matches!(mode, "bypassPermissions" | "agent-full-access" | "full-access" | "yolo")
}

/// Which waiting requests a mode would not have asked about: all of them for the modes that never ask
/// (see never_asks), file edits for accept-edits modes
fn mode_allows(mode: &str) -> Option<fn(Option<&str>) -> bool> {
    match mode {
        _ if never_asks(mode) => Some(|_| true),
        "acceptEdits" | "autoEdit" | "auto_edit" => Some(|kind| matches!(kind, Some("edit" | "delete" | "move"))),
        _ => None,
    }
}

/// The delegate call with full access a permission request is about. Some agents (Codex) put the tool's arguments one
/// level down
fn full_access_delegate(v: &Value) -> Option<Box<DelegateRequest>> {
    if !is_mailbox_tool(v, |tool| tool == "delegate") {
        return None;
    }
    let input = &v["toolCall"]["rawInput"];
    [input, &input["arguments"]]
        .into_iter()
        .find_map(|args| serde_json::from_value::<DelegateRequest>(args.clone()).ok())
        .filter(|req| req.access == plyfold_store::Access::FullAccess)
        .map(Box::new)
}

/// What the person is asked before a session starts that may run commands without asking
fn full_access_title(inner: &Arc<Inner>, id: &str, req: &DelegateRequest) -> String {
    let target = req.computer.as_deref().and_then(|handle| Engine { inner: inner.clone() }.errand_target(id, handle));
    let profile = target.map_or_else(|| req.profile.clone(), |(profile, computer)| format!("{profile}, {computer}"));
    let task = crate::delegate::title_of(req.title.as_deref().filter(|t| !t.trim().is_empty()).unwrap_or(&req.prompt));
    plyfold_i18n::tr!(
        "新しいセッション（{profile}）を始めます。このセッションは確認なしでコマンドを実行できます。許可しますか？ 作業: {task}",
        "Start a new session ({profile}) that may run commands without asking you? Task: {task}",
        "要启动一个新会话（{profile}）吗？该会话无需询问即可运行命令。任务：{task}",
        "¿Iniciar una sesión nueva ({profile}) que podrá ejecutar comandos sin preguntarte? Tarea: {task}",
        "Iniciar uma nova sessão ({profile}) que poderá executar comandos sem perguntar a você? Tarefa: {task}",
        "Démarrer une nouvelle session ({profile}) qui pourra exécuter des commandes sans vous demander ? Tâche : {task}",
        "새 세션({profile})을 시작할까요? 이 세션은 묻지 않고 명령을 실행할 수 있습니다. 작업: {task}",
        "Запустить новый сеанс ({profile}), который сможет выполнять команды без вашего подтверждения? Задача: {task}"
    )
}

impl Engine {
    /// Whether the person agrees that session `id` starts `req` with full access. Not asked where they already let the
    /// session run commands without asking (its mode, or the repository's rule), nor again when they allowed this very
    /// call on the agent's own card. Asked on an ordinary permission card otherwise, once for each call
    pub(crate) async fn agrees_to_full_access(&self, id: &str, repo: &str, req: &DelegateRequest) -> bool {
        let (pid, mut answer) = {
            let Ok(live) = self.inner.live(id) else { return false };
            {
                let mut agreed = live.agreed_delegates.lock().unwrap();
                if let Some(at) = agreed.iter().position(|r| r == req) {
                    agreed.remove(at);
                    return true;
                }
            }
            let mode = {
                let info = live.info.lock().unwrap();
                info.option(crate::Category::Mode).and_then(|o| o.current.clone()).or_else(|| info.current_mode.clone())
            };
            // Both: an agent may say it is in a mode nobody chose, and may have left the one that was
            let chosen = live.chosen_mode.lock().unwrap().as_deref().is_some_and(never_asks);
            if (chosen && mode.as_deref().is_some_and(never_asks)) || self.inner.repos.get(repo).allows(Some("execute")) {
                return true;
            }
            let (tx, rx) = tokio::sync::oneshot::channel();
            let choice = |id: &str, name: &str, kind: &str| PermissionChoice { option_id: id.into(), name: name.into(), kind: kind.into() };
            let pid = format!("{OWN_CARD}{}", self.inner.perm_seq.fetch_add(1, Ordering::SeqCst));
            let pending = Pending {
                asked_by: AskedBy::Plyfold(tx),
                subagent_id: None,
                allow: Some("allow".into()),
                auto_allow_once: None,
                kind: Some("execute".into()),
                title: full_access_title(&self.inner, id, req),
                tool_call: serde_json::json!({ "toolCallId": pid, "kind": "execute", "rawInput": req }),
                options: vec![choice("allow", "Allow", "allow_once"), choice("reject", "Reject", "reject_once")],
            };
            live.touch();
            let event = {
                let mut permissions = live.permissions.lock().unwrap();
                // Under the lock: the turn's end clears what waits, so nothing is left behind by a turn that is over
                if !live.in_turn.load(Ordering::SeqCst) || live.closing.load(Ordering::SeqCst) {
                    return false;
                }
                let event = pending.event(id, &pid);
                permissions.insert(pid.clone(), pending);
                event
            };
            live.watchdog_changed.notify_one();
            show(&self.inner, id, event);
            (pid, rx)
        };
        if let Ok(answer) = tokio::time::timeout(self.approval_wait(id), &mut answer).await {
            return answer.unwrap_or(false);
        }
        // Nobody answered in the time the agent waits for its call: take the card away
        if let Ok(live) = self.inner.live(id)
            && let Some(pending) = { live.permissions.lock().unwrap().remove(&pid) }
        {
            live.touch();
            live.watchdog_changed.notify_one();
            self.inner.emit(EngineEvent::PermissionResolved { session_id: id.into(), permission_id: pid, subagent_id: pending.subagent_id, option_id: None });
            elicitation::continue_if_ready(&self.inner, id, &live);
            return false;
        }
        // It was answered just now
        answer.try_recv().unwrap_or(false)
    }
}

/// The ids of the cards Plyfold shows for itself start with this (the window reads it: declining one ends no turn)
const OWN_CARD: &str = "plyfold-";

/// Tell the window, the hooks and the session's status about a request that now waits for the person
fn show(inner: &Arc<Inner>, id: &str, event: EngineEvent) {
    inner.set_status(id, SessionStatus::AwaitingPermission);
    if let EngineEvent::PermissionRequested { title, tool_call, subagent_id, .. } = &event {
        let tool = serde_json::json!({ "title": title, "kind": tool_call["kind"], "subagent": subagent_id.is_some() });
        Engine { inner: inner.clone() }.spawn_hooks(id, plugins::HookEvent::PermissionRequest, serde_json::json!({ "tool": tool }));
    }
    inner.emit(event);
}

/// A permission request from the agent: answered by Plyfold's policy for the session where it can be, otherwise
/// kept and shown to the person
pub(crate) async fn permission_request(inner: &Arc<Inner>, id: &str, live: &Arc<Live>, request_id: Value, request: Box<RequestPermissionRequest>) {
    live.touch();
    let parent_sid = live.sid();
    let subagent_id = (!request.session_id.0.is_empty() && !parent_sid.is_empty() && request.session_id.0.as_ref() != parent_sid)
        .then(|| canonical_subagent_id(request.session_id.0.as_ref()).to_string());
    let mut v = serde_json::to_value(&*request).unwrap_or(Value::Null);
    complete_tool_call(live, &mut v);
    let reject_option = || {
        v["options"]
            .as_array()
            .and_then(|a| a.iter().find(|o| o["kind"].as_str().is_some_and(|k| k.starts_with("reject"))))
            .and_then(|o| o["optionId"].as_str())
            .map(str::to_string)
    };
    let title = v["toolCall"]["title"].as_str().unwrap_or_default().to_string();
    let once = allow_once(&v);

    // Session messages are confirmed by Plyfold itself, so the agent's own prompt is answered here
    if is_mailbox_message_tool(&v)
        && let Some(opt) = once.as_deref()
    {
        let _ = live.client.respond_permission(request_id, Some(opt)).await;
        return;
    }

    // A workflow's or delegated session never asks the person: Plyfold answers by the access it was given
    let workflow_child = inner.workflow_access.lock().unwrap().get(id).cloned();
    if let Some((access, workflow_id)) = workflow_child {
        let roots: Vec<PathBuf> =
            inner.store.get_session(id).map(|rec| [rec.worktree_path, rec.repo_path].into_iter().flatten().map(PathBuf::from).collect()).unwrap_or_default();
        let prompts = crate::prompt_file::state_prompts(&inner.state_dir, id);
        if (workflow_allows(access, &v, &roots, &prompts) || is_workflow_mailbox_tool(&v) || reads_with_a_command(&v, &roots, &prompts, &live.shell_dirs))
            && let Some(opt) = once.as_deref()
        {
            let _ = live.client.respond_permission(request_id, Some(opt)).await;
            return;
        }
        let _ = live.client.respond_permission(request_id, reject_option().as_deref()).await;
        let level = access_label(access);
        let Some(workflow_id) = workflow_id else {
            inner.notice(
                id,
                plyfold_i18n::tr!(
                    "委任したセッションの権限（{level}）を超えるため、断りました: {title}",
                    "Declined, because it goes beyond the delegated session's access ({level}): {title}",
                    "超出委派会话的权限（{level}），已拒绝：{title}",
                    "Rechazado, porque supera el acceso de la sesión delegada ({level}): {title}",
                    "Recusado, porque excede o acesso da sessão delegada ({level}): {title}",
                    "Refusé, car cela dépasse l'accès de la session déléguée ({level}) : {title}",
                    "위임한 세션의 권한({level})을 넘어서 거부했습니다: {title}",
                    "Отклонено: выходит за пределы доступа делегированного сеанса ({level}): {title}"
                ),
            );
            return;
        };
        inner.notice(
            id,
            plyfold_i18n::tr!(
                "ワークフローの権限（{level}）を超えるため、断りました: {title}",
                "Declined, because it goes beyond the workflow's access ({level}): {title}",
                "超出工作流的权限（{level}），已拒绝：{title}",
                "Rechazado, porque supera el acceso del flujo de trabajo ({level}): {title}",
                "Recusado, porque excede o acesso do fluxo de trabalho ({level}): {title}",
                "Refusé, car cela dépasse l'accès du workflow ({level}) : {title}",
                "워크플로 권한({level})을 넘어서 거부했습니다: {title}",
                "Отклонено: выходит за пределы доступа рабочего процесса ({level}): {title}"
            ),
        );
        workflow::audit(inner, &workflow_id, "declined", Some(id), &title);
        return;
    }

    let mut auto_allow_once: Option<String> = None;
    match live.policy {
        Policy::DeclineAll => {
            let _ = live.client.respond_permission(request_id, reject_option().as_deref()).await;
            inner.notice(
                id,
                plyfold_i18n::tr!(
                    "自動レビューは読み取り専用なので、操作を断りました: {title}",
                    "Declined, because automatic review is read-only: {title}",
                    "自动审查为只读，因此已拒绝：{title}",
                    "Rechazado, porque la revisión automática es de solo lectura: {title}",
                    "Recusado, porque a revisão automática é somente leitura: {title}",
                    "Refusé, car la revue automatique est en lecture seule : {title}",
                    "자동 검토 기능이 읽기 전용이기 때문에 거부되었습니다: {title}",
                    "Отказано, поскольку автоматический контроль является только для чтения: {title}"
                ),
            );
            return;
        }
        Policy::SideChat => {
            let artifact_dir = self_artifact_dir(inner, id);
            // Side chats share the active worktree with the main session: never edit workspace files.
            if matches!(effective_kind(&v), Some("edit" | "delete" | "move"))
                && !inside(&target_locations(&v, &artifact_dir), std::slice::from_ref(&artifact_dir))
            {
                let _ = live.client.respond_permission(request_id, reject_option().as_deref()).await;
                inner.notice(
                    id,
                    plyfold_i18n::tr!(
                        "サイドチャットでは作業フォルダーのファイルを変更しないため、断りました: {title}",
                        "Declined, because a side chat does not edit workspace files: {title}",
                        "侧边对话不会更改工作区文件，因此已拒绝：{title}",
                        "Rechazado, porque un chat paralelo no edita archivos del espacio de trabajo: {title}",
                        "Recusado, porque um chat paralelo não edita arquivos do espaço de trabalho: {title}",
                        "Refusé, car un chat parallèle ne modifie pas les fichiers de l'espace de travail : {title}",
                        "거부된 이유는, 사이드 채팅 기능이 작업 공간 파일을 편집할 수 없기 때문입니다: {title}",
                        "Отказано, поскольку дополнительная обработка файлов рабочей области не требуется: {title}"
                    ),
                );
                return;
            }
            let mut read_roots = Vec::new();
            if let Ok(rec) = inner.store.get_session(id) {
                if let Some(wt) = rec.worktree_path {
                    read_roots.push(PathBuf::from(wt));
                }
                if let Some(repo) = rec.repo_path {
                    read_roots.push(PathBuf::from(repo));
                }
            }
            read_roots.push(artifact_dir.clone());
            if side_chat_auto_allows(&v, &read_roots, &artifact_dir) {
                auto_allow_once = once.clone();
            }
        }
        Policy::Chat => {
            let chat_roots = [inner.chat_dir(id), self_artifact_dir(inner, id)];
            if chat_auto_allows(&v, &chat_roots) {
                auto_allow_once = once.clone();
            }
        }
        Policy::Coding => {
            // Match the repository's rule against the effective kind. File operations
            // must also target the repository or its worktree.
            if let Ok(rec) = inner.store.get_session(id)
                && let Some(repo) = rec.repo_path.as_deref()
                && let Some(opt) = once.as_deref()
            {
                let kind = effective_kind(&v);
                let roots: Vec<PathBuf> = [rec.worktree_path.as_deref(), Some(repo)].into_iter().flatten().map(PathBuf::from).collect();
                let within = || match kind {
                    Some("read" | "search") => inside(&target_locations(&v, &roots[0]), &roots),
                    _ => {
                        let paths = target_locations(&v, &roots[0]);
                        inside(&paths, &roots) && !in_git_dir(&paths)
                    }
                };
                let rule = inner.repos.get(repo);
                let ok = rule.allows(kind)
                    && match kind {
                        Some("read" | "search" | "edit" | "delete" | "move") => within(),
                        _ => true,
                    };
                if ok {
                    let _ = live.client.respond_permission(request_id, Some(opt)).await;
                    return;
                }
            }
        }
    }

    let pid = format!("perm-{}", inner.perm_seq.fetch_add(1, Ordering::SeqCst));
    let allow = v["options"].as_array().and_then(|a| {
        let kind = |k: &str| a.iter().find(|o| o["kind"] == k);
        kind("allow_once")
            .or_else(|| a.iter().find(|o| o["kind"].as_str().is_some_and(|k| k.starts_with("allow"))))
            .and_then(|o| o["optionId"].as_str())
            .map(str::to_string)
    });
    let kind = effective_kind(&v).map(str::to_owned);
    let pending_event = {
        let modes = inner.approval_modes.lock().unwrap();
        if modes.get(id) == Some(&ApprovalMode::Auto) && auto_allow_once.is_some() {
            Err((request_id, auto_allow_once))
        } else {
            let delegate = full_access_delegate(&v);
            let plain = delegate.as_deref().map(|req| full_access_title(inner, id, req));
            let title = plain.or_else(|| v["toolCall"]["title"].as_str().map(str::to_string)).unwrap_or_else(|| {
                plyfold_i18n::tr!(
                    "（タイトルなし）",
                    "(untitled)",
                    "（无标题）",
                    "(sin título)",
                    "(sem título)",
                    "(sans titre)",
                    "(제목 없음)",
                    "(Беззапятнанный)"
                )
            });
            let options: Vec<PermissionChoice> = v["options"]
                .as_array()
                .map(|a| {
                    a.iter()
                        .map(|o| PermissionChoice {
                            option_id: o["optionId"].as_str().unwrap_or_default().into(),
                            name: o["name"].as_str().unwrap_or_default().into(),
                            kind: o["kind"].as_str().unwrap_or_default().into(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let pending = Pending {
                asked_by: AskedBy::Agent { request_id, delegate },
                subagent_id,
                allow,
                auto_allow_once,
                kind,
                title,
                tool_call: v["toolCall"].clone(),
                options,
            };
            let event = pending.event(id, &pid);
            live.permissions.lock().unwrap().insert(pid, pending);
            Ok(event)
        }
    };
    match pending_event {
        Err((request_id, option)) => {
            let _ = live.client.respond_permission(request_id, option.as_deref()).await;
        }
        Ok(event) => show(inner, id, event),
    }
}

#[cfg(test)]
mod policy_tests {
    use super::*;

    #[test]
    fn an_edit_named_only_in_its_input_is_judged_by_that_path() {
        use plyfold_store::Access;
        let root = std::env::temp_dir().join(format!("plyfold-edit-locations-{}", std::process::id()));
        std::fs::create_dir_all(root.join("src")).unwrap();
        let roots = [root.clone()];
        let prompts = root.join("no-prompts");
        // What Claude Code sends for an edit: the kind from its tool_call, the file only in rawInput
        let edit = |path: &str| serde_json::json!({ "toolCall": { "title": "Edit src/a.rs", "kind": "edit", "rawInput": { "file_path": path } } });
        let inner = root.join("src/a.rs").display().to_string();
        assert!(workflow_allows(Access::WorkspaceWrite, &edit(&inner), &roots, &prompts));
        assert!(workflow_allows(Access::FullAccess, &edit("src/a.rs"), &roots, &prompts), "a relative path is read from the workspace");
        assert!(!workflow_allows(Access::ReadOnly, &edit(&inner), &roots, &prompts));
        assert!(!workflow_allows(Access::WorkspaceWrite, &edit("/etc/hosts"), &roots, &prompts));
        assert!(!workflow_allows(Access::WorkspaceWrite, &edit("../outside.rs"), &roots, &prompts));
        assert!(!workflow_allows(Access::WorkspaceWrite, &serde_json::json!({ "toolCall": { "kind": "edit" } }), &roots, &prompts), "no path, no edit");
        assert!(chat_auto_allows(&edit(&inner), &roots));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_workflow_session_edits_only_in_its_own_worktree() {
        use plyfold_store::Access;
        let base = std::env::temp_dir().join(format!("plyfold-own-worktree-{}", std::process::id()));
        let (worktree, repo) = (base.join("worktree"), base.join("repo"));
        for dir in [&worktree, &repo] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let roots = [worktree.clone(), repo.clone()];
        let call = |kind: &str, path: PathBuf| json!({ "toolCall": { "kind": kind, "rawInput": { "file_path": path.display().to_string() } } });
        for access in [Access::WorkspaceWrite, Access::FullAccess] {
            for kind in ["edit", "delete", "move"] {
                assert!(workflow_allows(access, &call(kind, worktree.join("a.rs")), &roots, &base.join("none")), "{access:?} {kind}");
                assert!(!workflow_allows(access, &call(kind, repo.join("a.rs")), &roots, &base.join("none")), "{access:?} {kind}");
            }
        }
        // Reading the repository stays allowed
        assert!(workflow_allows(Access::ReadOnly, &call("read", repo.join("a.rs")), &roots, &base.join("none")));
        // Reading elsewhere needs the level that could do it with a command; editing there, the level above it
        let elsewhere = base.join("elsewhere/a.rs");
        for kind in ["read", "search"] {
            assert!(!workflow_allows(Access::ReadOnly, &call(kind, elsewhere.clone()), &roots, &base.join("none")), "{kind}");
            assert!(!workflow_allows(Access::WorkspaceWrite, &call(kind, elsewhere.clone()), &roots, &base.join("none")), "{kind}");
            assert!(workflow_allows(Access::FullAccess, &call(kind, elsewhere.clone()), &roots, &base.join("none")), "{kind}");
        }
        for kind in ["edit", "delete", "move"] {
            assert!(!workflow_allows(Access::FullAccess, &call(kind, elsewhere.clone()), &roots, &base.join("none")), "{kind}");
            assert!(workflow_allows(Access::Unrestricted, &call(kind, elsewhere.clone()), &roots, &base.join("none")), "{kind}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_read_is_judged_by_every_path_its_input_names() {
        use plyfold_store::Access;
        let base = std::env::temp_dir().join(format!("plyfold-read-inputs-{}", std::process::id()));
        let root = base.join("work");
        std::fs::create_dir_all(root.join("src")).unwrap();
        let (roots, none) = ([root.clone()], base.join("none"));
        let out = base.join("elsewhere").display().to_string();
        let allowed = |call: Value| {
            let by_level = workflow_allows(Access::ReadOnly, &call, &roots, &none);
            assert_eq!(by_level, side_chat_auto_allows(&call, &roots, &none), "{call}");
            by_level
        };
        let read = |input: Value| json!({ "toolCall": { "kind": "read", "rawInput": input } });
        for key in ["file_path", "notebook_path", "absolute_path", "dir_path", "directory"] {
            assert!(!allowed(read(json!({ (key): out }))), "{key}");
            assert!(!allowed(read(json!({ (key): "../elsewhere/a" }))), "{key}");
            assert!(allowed(read(json!({ (key): "src/a.rs" }))), "{key}");
        }
        assert!(!allowed(read(json!({ "paths": ["src/a.rs", out] }))));
        assert!(allowed(read(json!({ "paths": ["src/a.rs", "src/*.rs"] }))));
        // An optional place left empty says nothing; an empty file name cannot be told
        assert!(allowed(read(json!({ "path": "src/a.rs", "cwd": "", "include": "", "dir_path": "" }))));
        assert!(!allowed(read(json!({ "path": "", "cwd": "" }))));
        // A pattern of file names is a path; one of text is not
        let search = |name: &str, input: Value| json!({ "toolCall": { "kind": "search", "name": name, "rawInput": input } });
        assert!(!allowed(search("Glob", json!({ "pattern": format!("{out}/*") }))));
        let mut placed = search("Glob", json!({ "path": root.display().to_string(), "pattern": format!("{out}/*") }));
        placed["toolCall"]["locations"] = json!([{ "path": root.display().to_string() }]);
        assert!(!allowed(placed));
        assert!(allowed(search("Glob", json!({ "pattern": "**/*.rs" }))));
        assert!(allowed(search("Grep", json!({ "pattern": "/api/../users", "glob": "*.rs" }))));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn where_a_tool_works_does_not_say_which_file_it_is_about() {
        use plyfold_store::Access;
        let root = std::env::temp_dir().join(format!("plyfold-where-{}", std::process::id()));
        std::fs::create_dir_all(&root).unwrap();
        let roots = [root.clone()];
        let at = root.display().to_string();
        for (key, value) in [("cwd", at.as_str()), ("root", at.as_str()), ("dir", "."), ("include", "*.rs")] {
            let call = |kind: &str| json!({ "toolCall": { "kind": kind, "rawInput": { (key): value, "patch": "*** Update File: /elsewhere/a" } } });
            for kind in ["edit", "delete", "move"] {
                assert!(!workflow_allows(Access::FullAccess, &call(kind), &roots, &root), "{kind} {key}");
                assert!(!side_chat_auto_allows(&call(kind), &roots, &root), "{kind} {key}");
                assert!(!chat_auto_allows(&call(kind), &roots), "{kind} {key}");
            }
            assert!(!chat_auto_allows(&call("read"), &roots), "read {key}");
        }
        // With the file named too, both count
        let edit = |cwd: &str| json!({ "toolCall": { "kind": "edit", "rawInput": { "cwd": cwd, "file_path": root.join("a").display().to_string() } } });
        assert!(workflow_allows(Access::WorkspaceWrite, &edit(&at), &roots, &root));
        assert!(!workflow_allows(Access::WorkspaceWrite, &edit("/elsewhere"), &roots, &root));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    #[cfg(unix)]
    fn a_link_in_the_workspace_does_not_widen_it() {
        use plyfold_store::Access;
        let base = std::env::temp_dir().join(format!("plyfold-links-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (root, outside) = (base.join("work"), base.join("outside"));
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::create_dir_all(outside.join("deep")).unwrap();
        let link = |target: &Path, name: &str| std::os::unix::fs::symlink(target, root.join(name)).unwrap();
        link(&outside.join("deep"), "link");
        link(&outside.join("new.txt"), "dangling");
        link(Path::new("../outside/new.txt"), "relative");
        link(Path::new("loop"), "loop");
        link(Path::new("src"), "within");
        let roots = [root.clone()];
        let allowed = |path: &str| {
            let edit = json!({ "toolCall": { "kind": "edit", "rawInput": { "file_path": root.join(path).display().to_string() } } });
            workflow_allows(Access::WorkspaceWrite, &edit, &roots, &root.join("no-prompts"))
        };
        for path in
            ["link/new.txt", "link/a/b/new.txt", "link/../new.txt", "link/../a/new.txt", "dangling", "relative", "loop", "loop/a", "src/../../outside/a/b"]
        {
            assert!(!allowed(path), "{path}");
        }
        for path in ["src/new.rs", "a/b/new.rs", "a/../src/new.rs", "within/new.rs", "within/a/new.rs", "within/../new.rs"] {
            assert!(allowed(path), "{path}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn the_git_folder_is_not_covered_by_leave_to_edit() {
        use plyfold_store::Access;
        let root = std::env::temp_dir().join(format!("plyfold-git-edit-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(".git/hooks")).unwrap();
        let roots = [root.clone()];
        let allowed = |access: Access, path: &str| {
            let edit = json!({ "toolCall": { "kind": "edit", "rawInput": { "file_path": root.join(path).display().to_string() } } });
            workflow_allows(access, &edit, &roots, &root.join("no-prompts"))
        };
        for path in [".git", ".git/hooks/pre-commit", ".git/config", ".GIT/config", "src/../.git/config", "vendor/lib/.git/config"] {
            assert!(!allowed(Access::WorkspaceWrite, path), "{path}");
            assert!(in_git_dir(&[root.join(path)]), "{path}");
        }
        for path in [".gitignore", ".github/workflows/ci.yml", "src/git.rs"] {
            assert!(allowed(Access::WorkspaceWrite, path), "{path}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join(".git"), root.join("meta")).unwrap();
            assert!(!allowed(Access::WorkspaceWrite, "meta/hooks/pre-commit"));
        }
        assert!(allowed(Access::FullAccess, ".git/config"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_long_prompt_file_is_readable_at_every_access_level() {
        use crate::prompt_file::{MAX_INLINE_PROMPT, Place, deliverable, state_prompts};
        use plyfold_store::Access;
        let base = std::env::temp_dir().join(format!("plyfold-prompt-read-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        // A shared workspace: the person's folder, with the file under the state directory instead
        let (folder, state) = (base.join("repo"), base.join("state"));
        std::fs::create_dir_all(&folder).unwrap();
        let prompts = state_prompts(&state, "s1");
        let sent = deliverable(&Place::State(prompts.clone()), &"x".repeat(MAX_INLINE_PROMPT + 1)).unwrap();
        let file = crate::prompt_file::plain_canonical(&prompts.join("1.md")).unwrap();
        assert!(sent.contains(&file.display().to_string()), "{sent}");
        assert!(!folder.join(".plyfold").exists(), "nothing is written into the person's folder");

        let roots = [folder.clone()];
        let read = |path: &Path| json!({ "toolCall": { "title": "Read", "kind": "read", "rawInput": { "file_path": path.display().to_string() } } });
        let edit = |path: &Path| json!({ "toolCall": { "title": "Edit", "kind": "edit", "rawInput": { "file_path": path.display().to_string() } } });
        for access in [Access::ReadOnly, Access::WorkspaceWrite, Access::FullAccess] {
            assert!(workflow_allows(access, &read(&file), &roots, &prompts), "{access:?}");
            // Only reading: the file is not the session's to change
            assert!(!workflow_allows(access, &edit(&file), &roots, &prompts), "{access:?}");
            // Another session's prompts stay out of reach, short of the level that can run commands
            let other = state_prompts(&state, "s2").join("1.md");
            assert_eq!(workflow_allows(access, &read(&other), &roots, &prompts), access == Access::FullAccess, "{access:?}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_command_that_only_reads_is_told_from_others() {
        let base = std::env::temp_dir().join(format!("plyfold-command-read-{}", std::process::id()));
        std::fs::create_dir_all(base.join("work/src")).unwrap();
        std::fs::write(base.join("work/a.txt"), "x").unwrap();
        let (roots, none) = ([base.join("work")], base.join("none"));
        let shell = std::sync::Mutex::new(Vec::new());
        let reads =
            |input: Value| reads_with_a_command(&json!({ "toolCall": { "name": "Bash", "kind": "execute", "rawInput": input } }), &roots, &none, &shell);
        assert!(reads(json!({ "command": "cat a.txt | head -5", "description": "Read a file", "timeout": 1000 })));
        assert!(!reads(json!({ "command": "rm a.txt" })));
        assert!(!reads(json!({ "command": "cat a.txt", "env": { "PATH": "." } })), "what else it says is not known");
        assert!(!reads(json!({ "command": "cat a.txt", "script": "rm a.txt" })));
        assert!(!reads(json!({ "command": "cat a.txt", "cwd": "/etc" })));
        assert!(!reads(json!({})));
        #[cfg(unix)]
        {
            assert!(reads(json!({ "command": ["/bin/zsh", "-lc", "cat ../a.txt"], "workdir": base.join("work/src").display().to_string() })));
            assert!(!reads(json!({ "command": ["python3", "-c", "cat a.txt"] })));
        }
        // The shell stays where a command left it, or went back: the next one has to be fine from both
        assert!(shell.lock().unwrap().is_empty());
        assert!(reads(json!({ "command": "cd src" })));
        assert_eq!(shell.lock().unwrap().len(), 1);
        assert!(!reads(json!({ "command": "cat ../a.txt" })));
        assert!(reads(json!({ "command": "ls" })));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn session_message_tools_skip_the_agents_own_prompt() {
        let call = |name: &str| serde_json::json!({ "toolCall": { "name": name, "kind": "other" } });
        assert!(is_mailbox_message_tool(&call("mcp__plyfold-mailbox__send_message")));
        assert!(is_mailbox_message_tool(&call("mcp__plyfold-mailbox__list_sessions")));
        assert!(is_mailbox_message_tool(&call("plyfold_mailbox/send_message")));
        assert!(!is_mailbox_message_tool(&call("mcp__plyfold-mailbox__delegate")));
        assert!(!is_mailbox_message_tool(&call("mcp__plyfold-mailbox__run_workflow")));
        assert!(!is_mailbox_message_tool(&call("mcp__other__send_message")));
        let titled = serde_json::json!({ "toolCall": { "title": "mcp__plyfold-mailbox__send_message", "kind": "other" } });
        assert!(is_mailbox_message_tool(&titled));
        // What Claude Code sends: no name, a "server: tool" title
        let claude = serde_json::json!({ "toolCall": { "title": "plyfold-mailbox: send_message", "rawInput": { "session": "s2", "text": "hi" } } });
        assert!(is_mailbox_message_tool(&claude));
        let run = serde_json::json!({ "toolCall": { "name": "mcp__plyfold-mailbox__send_message", "kind": "execute" } });
        assert!(!is_mailbox_message_tool(&run));
    }

    #[test]
    fn workflow_tools_pass_at_every_access_level() {
        let call = |name: &str| serde_json::json!({ "toolCall": { "name": name, "kind": "other" } });
        for tool in ["task_start", "finish", "plan_set", "workflow_state_set"] {
            assert!(is_workflow_mailbox_tool(&call(&format!("mcp__plyfold-mailbox__{tool}"))), "{tool}");
        }
        let claude = serde_json::json!({ "toolCall": { "title": "plyfold-mailbox: task_wait", "rawInput": { "timeout_seconds": 60 } } });
        assert!(is_workflow_mailbox_tool(&claude));
        assert!(!is_workflow_mailbox_tool(&call("mcp__plyfold-mailbox__delegate")));
        assert!(!is_workflow_mailbox_tool(&call("mcp__other__task_start")));
        assert!(!is_workflow_mailbox_tool(&call("task_start")));
    }
    use serde_json::json;

    #[test]
    fn recognizes_open_artifact_mcp_tools() {
        for call in [
            json!({"toolCall": {"name": "Artifact", "kind": "other"}}),
            json!({"toolCall": {"name": "ArtifactData", "kind": "other"}}),
            json!({"toolCall": {"name": "ArtifactComments", "kind": "other"}}),
            json!({"toolCall": {"_meta": {"claudeCode": {"toolName": "mcp__open-artifact__Artifact"}}}}),
            json!({"toolCall": {"name": "open-artifact/Artifact"}}),
            json!({"toolCall": {"title": "open-artifact: Artifact"}}),
        ] {
            assert!(is_artifact_tool(&call), "expected artifact tool: {call}");
        }
        for call in [
            json!({"toolCall": {"name": "Bash", "rawInput": {"command": "echo Artifact"}}}),
            json!({"toolCall": {"name": "Artifact", "rawInput": {"command": "rm -rf /"}}}),
            json!({"toolCall": {"name": "mcp__other__Artifact"}}),
            json!({"toolCall": {"title": "Edit Artifact.tsx"}}),
        ] {
            assert!(!is_artifact_tool(&call), "must not match: {call}");
        }
    }

    #[test]
    fn command_metadata_takes_precedence_over_the_declared_kind() {
        for key in ["command", "cmd", "commandLine", "cmdline", "command_line", "argv"] {
            let call = json!({"toolCall": {"kind": "read", "rawInput": {"command": null, (key): ["pwd"]}}});
            assert_eq!(effective_kind(&call), Some("execute"));
        }
        let shell = json!({"toolCall": {"kind": "fetch", "name": "Bash"}});
        assert_eq!(effective_kind(&shell), Some("execute"));
        let read = json!({"toolCall": {"kind": "read", "rawInput": {"file_path": "notes.txt"}}});
        assert_eq!(effective_kind(&read), Some("read"));
    }
}
