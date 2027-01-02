//! The engine's side of plugins: finding them for a session, approving and installing them, their commands and check
//! reports, and the providers they declare (models, and the usage windows a profile shows)

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use plyfold_store::SessionRecord;

use crate::{CoreError, Engine, plugins, quota};

/// Plugins found for a set of repositories, and when
pub(crate) type FoundPlugins = (std::time::Instant, Arc<Vec<plugins::PluginInfo>>);

/// How long plugins found stay current, and how many sets of repositories are kept
const PLUGIN_CACHE_FOR: Duration = Duration::from_secs(3);
const PLUGIN_CACHE_KEYS: usize = 64;
/// How long a turn Plyfold runs for itself may take
const QUIET_TURN_WAIT: Duration = Duration::from_secs(30);

impl Engine {
    pub(crate) fn plugin_approvals_path(&self) -> PathBuf {
        self.inner.state_dir.join("plugin-approvals.json")
    }

    /// The user's plugins and those of these repositories, each with its state (see plugins::discover)
    pub fn list_plugins(&self, repos: &[String]) -> Vec<plugins::PluginInfo> {
        let found = plugins::discover(&self.inner.state_dir, repos, &plugins::Approvals::load(&self.plugin_approvals_path()));
        let mut cache = self.inner.plugin_cache.lock().unwrap();
        if cache.len() >= PLUGIN_CACHE_KEYS {
            cache.clear();
        }
        cache.insert(repos.to_vec(), (std::time::Instant::now(), Arc::new(found.clone())));
        found
    }

    /// The same, found again only after PLUGIN_CACHE_FOR or a change Plyfold made (install, approval, hooks on or
    /// off): discovering reads every plugin's files and hashes them. Reads files, so call it off the async workers
    pub(crate) fn cached_plugins(&self, repos: &[String]) -> Arc<Vec<plugins::PluginInfo>> {
        if let Some((at, found)) = self.inner.plugin_cache.lock().unwrap().get(repos)
            && at.elapsed() < PLUGIN_CACHE_FOR
        {
            return found.clone();
        }
        Arc::new(self.list_plugins(repos))
    }

    /// Plugins changed: find them again next time
    pub(crate) fn forget_plugins(&self) {
        self.inner.plugin_cache.lock().unwrap().clear();
    }

    /// Read a finished check's outcome with the first plugin report that reads its command, if any. The transform
    /// sees the command, its exit code, the end of its output and the report's files in the session's folder
    pub async fn check_report(&self, session: &str, command: &str, exit_code: Option<i32>, output: &str) -> Result<Option<plugins::CheckReport>, CoreError> {
        let record = self.inner.store.get_session(session)?;
        let Some(folder) = record.worktree_path.clone().or_else(|| record.repo_path.clone()) else { return Ok(None) };
        let repos: Vec<String> = record.repo_path.iter().cloned().collect();
        let engine = self.clone();
        let command_owned = command.to_string();
        let found = tokio::task::spawn_blocking(move || {
            let (dir, spec) = plugins::report_for(&engine.cached_plugins(&repos), &command_owned)?;
            let files = plugins::report_files(Path::new(&folder), &spec.files);
            Some((dir, spec, files))
        })
        .await
        .map_err(|e| CoreError::Plugin(e.to_string()))?;
        let Some((dir, spec, files)) = found else { return Ok(None) };
        let input = serde_json::json!({ "command": command, "exit_code": exit_code, "output": output, "files": files });
        let out = plugins::run_transform(&dir, &spec.transform, input).await.map_err(CoreError::Plugin)?;
        plugins::report_from_transform(&spec.name, &out).map(Some).map_err(CoreError::Plugin)
    }

    /// The plugin that reads this session's agent's context breakdown, if one is loaded
    async fn context_reader(&self, session: &str) -> Result<Option<(PathBuf, plugins::ContextSpec)>, CoreError> {
        let record = self.inner.store.get_session(session)?;
        let agent = self.inner.agent_of(&record.profile);
        let repos: Vec<String> = record.repo_path.iter().cloned().collect();
        let engine = self.clone();
        tokio::task::spawn_blocking(move || plugins::context_for(&engine.cached_plugins(&repos), &agent)).await.map_err(|e| CoreError::Plugin(e.to_string()))
    }

    /// Whether a plugin can read this session's context breakdown
    pub async fn has_context_breakdown(&self, session: &str) -> Result<bool, CoreError> {
        Ok(self.context_reader(session).await?.is_some())
    }

    /// What fills the session's context window. The plugin's command goes to the agent in a turn kept out of the
    /// transcript and the usage numbers, and its transform reads the answer. None when no plugin reads this agent
    pub async fn context_breakdown(&self, session: &str) -> Result<Option<plugins::ContextBreakdown>, CoreError> {
        let Some((dir, spec)) = self.context_reader(session).await? else { return Ok(None) };
        let answer = self.ask_quietly(session, spec.command.trim()).await?;
        let input = serde_json::json!({ "command": spec.command.trim(), "output": answer });
        let out = plugins::run_transform(&dir, &spec.transform, input).await.map_err(CoreError::Plugin)?;
        plugins::context_from_transform(&out).map(Some).map_err(CoreError::Plugin)
    }

    /// Send `text` to the agent and return its answer, without showing the turn. Refused while a turn runs
    async fn ask_quietly(&self, session: &str, text: &str) -> Result<String, CoreError> {
        self.quiet_answer(session, text, QUIET_TURN_WAIT)
            .await?
            .ok_or_else(|| CoreError::Plugin(format!("the agent did not answer {text} within {} seconds", QUIET_TURN_WAIT.as_secs())))
    }

    /// Send `text` to the agent in a turn kept out of the transcript and the usage numbers, and return its answer.
    /// None when it did not answer within `wait` (the turn is then cancelled). Refused while a turn runs
    pub(crate) async fn quiet_answer(&self, session: &str, text: &str, wait: Duration) -> Result<Option<String>, CoreError> {
        let blocks =
            crate::attach::prompt_blocks(text, &[], false, &self.inner.data_dir.join("attachments")).map_err(|e| CoreError::Attachment(e.to_string()))?;
        let starting = self.reserve_turn_start(session)?;
        if !self.is_running(session) {
            self.reopen_session(session).await?;
        }
        let live = self.inner.live(session)?;
        if live.in_turn.swap(true, std::sync::atomic::Ordering::SeqCst) {
            return Err(CoreError::Busy(session.into()));
        }
        crate::turn::copy_prompted(&self.inner, session, &live);
        live.running_tools.lock().unwrap().clear();
        *live.quiet.lock().unwrap() = Some(String::new());
        let result = tokio::time::timeout(wait, live.client.prompt_blocks(&live.sid(), blocks)).await;
        if let Ok(Ok(turn)) = &result {
            live.wait_processed(turn.barrier).await;
        }
        let answer = live.quiet.lock().unwrap().take().unwrap_or_default();
        live.in_turn.store(false, std::sync::atomic::Ordering::SeqCst);
        live.stalled.store(false, std::sync::atomic::Ordering::SeqCst);
        live.watchdog_changed.notify_one();
        drop(starting);
        match result {
            Ok(Ok(_)) => Ok(Some(answer)),
            Ok(Err(e)) => Err(e.into()),
            Err(_) => {
                let _ = live.client.cancel(&live.sid()).await;
                Ok(None)
            }
        }
    }

    /// Trust a repository plugin with exactly this content. Any later change to its files asks again
    pub fn approve_plugin(&self, repo: &str, id: &str, hash: &str) -> Result<(), CoreError> {
        let path = self.plugin_approvals_path();
        let mut approvals = plugins::Approvals::load(&path);
        // Only the newest approval per plugin is kept
        approvals.approved.retain(|(r, i, _)| !(r == repo && i == id));
        approvals.approved.insert((repo.to_string(), id.to_string(), hash.to_string()));
        approvals.save(&path)?;
        self.forget_plugins();
        Ok(())
    }

    /// Unpack and check a `.plyfold-plugin` file without installing it. The returned token installs or discards it
    pub fn preview_plugin_package(&self, path: &Path) -> Result<plugins::PackagePreview, CoreError> {
        let mut bytes = [0u8; 12];
        getrandom::fill(&mut bytes).map_err(|e| CoreError::Plugin(e.to_string()))?;
        let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let (_, plugin) = plugins::stage_package(&self.inner.state_dir, path, &token).map_err(CoreError::Plugin)?;
        let installed =
            self.list_plugins(&[]).into_iter().find(|p| p.scope == plugins::Scope::User && p.id == plugin.id).map(|p| p.version.unwrap_or_default());
        Ok(plugins::PackagePreview { token, plugin, installed })
    }

    /// Install a package previewed with this token, replacing an installed plugin with the same id
    pub fn install_plugin_package(&self, token: &str, id: &str) -> Result<(), CoreError> {
        if !plugins::valid_name(token) || !plugins::valid_name(id) {
            return Err(CoreError::Plugin("invalid package".into()));
        }
        let staged = self.inner.state_dir.join("plugin-staging").join(token).join("ready").join(id);
        if !staged.is_dir() {
            return Err(CoreError::Plugin("this package is no longer staged; open it again".into()));
        }
        plugins::install_staged(&self.inner.state_dir, &staged).map_err(CoreError::Plugin)?;
        self.forget_plugins();
        Ok(())
    }

    /// Drop a previewed package that will not be installed
    pub fn discard_plugin_package(&self, token: &str) {
        plugins::discard_staged(&self.inner.state_dir, token);
    }

    /// Delete one of the user's plugins and the secrets saved for it. A repository's plugin is not touched: its files
    /// belong to the repository
    pub fn remove_plugin(&self, dir: &str) -> Result<(), CoreError> {
        let plugin = self
            .list_plugins(&[])
            .into_iter()
            .find(|p| p.scope == plugins::Scope::User && p.dir == dir)
            .ok_or_else(|| CoreError::Plugin(format!("not one of your plugins: {dir}")))?;
        let names: Vec<String> = plugin.secrets.iter().map(|s| s.name.clone()).collect();
        for name in self.plugin_secrets_set(dir, &names) {
            self.set_plugin_secret(dir, None, &name, None)?;
        }
        let path = Path::new(dir);
        self.set_plugin_hooks(dir, true)?;
        // A plugin linked from elsewhere (its author's checkout) loses the link only
        if path.is_symlink() { std::fs::remove_file(path).or_else(|_| std::fs::remove_dir(path)) } else { std::fs::remove_dir_all(path) }?;
        self.forget_plugins();
        Ok(())
    }

    /// Plugins a session can use: the user's, and its repository's once approved
    pub(crate) fn session_plugins(&self, rec: &SessionRecord) -> Vec<plugins::PluginInfo> {
        let repos: Vec<String> = rec.repo_path.iter().cloned().collect();
        self.cached_plugins(&repos)
            .iter()
            .filter(|p| p.state == plugins::PluginState::Loaded && (p.scope == plugins::Scope::User || p.repo == rec.repo_path))
            .cloned()
            .collect()
    }

    /// Slash commands the session's plugins add, with the plugin's name. The first plugin to declare a name keeps it
    pub fn plugin_commands(&self, id: &str) -> Result<Vec<(plugins::PluginCommand, String)>, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for p in self.session_plugins(&rec) {
            for c in p.commands {
                if seen.insert(c.name.clone()) {
                    out.push((c, p.name.clone()));
                }
            }
        }
        Ok(out)
    }

    /// The prompt a plugin command sends, its template filled in from the session
    pub fn expand_plugin_command(&self, id: &str, command: &str, args: &str) -> Result<String, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        let plugin = self
            .session_plugins(&rec)
            .into_iter()
            .find(|p| p.commands.iter().any(|c| c.name == command))
            .ok_or_else(|| CoreError::Plugin(format!("/{command} is not a command of a loaded plugin")))?;
        let template = plugins::command_template(&plugin, command).map_err(CoreError::Plugin)?;
        let cwd = rec.worktree_path.clone().or(rec.repo_path.clone()).unwrap_or_else(|| self.inner.chat_dir(id).display().to_string());
        let branch = rec.branch.clone().or_else(|| plyfold_worktree::current_branch(Path::new(&cwd))).unwrap_or_default();
        Ok(plugins::expand(&template, &plugins::TemplateValues { args: args.trim(), cwd: &cwd, branch: &branch, profile: &rec.profile }))
    }

    /// Providers the user's own plugins declare (a repository's plugins cannot add one), with their plugin folder
    pub fn providers(&self) -> Vec<(plugins::Provider, PathBuf)> {
        self.cached_plugins(&[])
            .iter()
            .filter(|p| p.state == plugins::PluginState::Loaded && p.scope == plugins::Scope::User)
            .flat_map(|p| {
                let dir = PathBuf::from(&p.dir);
                p.providers.iter().cloned().map(move |pr| (pr, dir.clone()))
            })
            .collect()
    }

    /// A theme of a user plugin, as the settings name it: `plugin:<plugin>/<theme>`. A repository's plugin cannot
    /// change how the whole app looks
    pub fn plugin_theme(&self, setting: &str) -> Option<crate::themes::Theme> {
        let (plugin, theme) = setting.strip_prefix("plugin:")?.split_once('/')?;
        self.cached_plugins(&[])
            .iter()
            .find(|p| p.state == plugins::PluginState::Loaded && p.scope == plugins::Scope::User && p.id == plugin)
            .and_then(|p| p.themes.iter().find(|t| t.id == theme).cloned())
    }

    /// A provider and the folder of the plugin that declares it
    fn provider_in(&self, id: &str) -> Result<(plugins::Provider, PathBuf), CoreError> {
        self.providers().into_iter().find(|(p, _)| p.id == id).ok_or_else(|| CoreError::Plugin(format!("No loaded plugin provides \"{id}\"")))
    }

    /// The key a profile connects with, read from the keychain or the environment
    fn profile_key(&self, profile: &str) -> Option<String> {
        let account = {
            let config = self.inner.config.read().unwrap();
            let def = config.profiles.get(profile)?;
            let form = plyfold_profile::edit::describe(profile, def);
            let var = plyfold_profile::edit::key_var(&def.agent, form.auth)?;
            let source = def.keys.get(var)?;
            if let Some(other) = source.strip_prefix("env:") {
                return std::env::var(other).ok().filter(|k| !k.is_empty());
            }
            plyfold_profile::edit::key_account(profile, def)?.1
        };
        // The keychain can wait on the OS (an unlock prompt), so the config lock is released first
        self.inner.secrets.get(&account).ok().filter(|k| !k.is_empty())
    }

    /// `profile_key` on the blocking pool, since the keychain call blocks
    async fn profile_key_off_thread(&self, profile: &str) -> Option<String> {
        let engine = self.clone();
        let profile = profile.to_string();
        tokio::task::spawn_blocking(move || engine.profile_key(&profile)).await.ok().flatten()
    }

    /// A provider's models, read with a key typed in the form or else with a saved profile's key
    pub async fn provider_models(&self, provider: &str, key: Option<String>, profile: Option<&str>) -> Result<Vec<plugins::ProviderModel>, CoreError> {
        let (p, dir) = self.provider_in(provider)?;
        let spec = p.models.ok_or_else(|| CoreError::Plugin(format!("{} lists no models", p.name)))?;
        let key = match (key.filter(|k| !k.trim().is_empty()), profile) {
            (Some(key), _) => Some(key),
            (None, Some(profile)) => self.profile_key_off_thread(profile).await,
            (None, None) => None,
        };
        let key = key.ok_or_else(|| CoreError::Plugin("Enter the key first".into()))?;
        let v = plugins::fetch_json(&spec.url, key.trim()).await.map_err(CoreError::Plugin)?;
        match &spec.transform {
            Some(t) => plugins::run_transform(&dir, t, v).await.and_then(|out| plugins::models_from_transform(&out)).map_err(CoreError::Plugin),
            None => Ok(plugins::read_models(&spec, &v)),
        }
    }

    /// The models a custom endpoint lists itself, without starting a CLI. A saved profile's key goes only to the
    /// address saved with it: for another one the key is typed again
    pub async fn endpoint_models(
        &self,
        agent: &str,
        base_url: &str,
        key: Option<String>,
        profile: Option<&str>,
    ) -> Result<Vec<plugins::ProviderModel>, CoreError> {
        let key = match (key.filter(|k| !k.trim().is_empty()), profile) {
            (Some(key), _) => Some(key),
            (None, Some(profile)) => {
                let saved = {
                    let config = self.inner.config.read().unwrap();
                    config.profiles.get(profile).and_then(|def| plyfold_profile::edit::describe(profile, def).base_url)
                };
                if saved.as_deref().map(str::trim) == Some(base_url.trim()) { self.profile_key_off_thread(profile).await } else { None }
            }
            (None, None) => None,
        };
        let key = key.ok_or_else(|| {
            CoreError::Plugin(plyfold_i18n::tr!(
                "先にキーを入力してください",
                "Enter the key first",
                "请先输入密钥",
                "Introduce primero la clave",
                "Insira a chave primeiro",
                "Saisissez d'abord la clé",
                "먼저 키를 입력하세요",
                "Сначала введите ключ"
            ))
        })?;
        plugins::endpoint_models(agent, base_url, &key).await.map_err(CoreError::Plugin)
    }

    /// The models a saved profile with a custom endpoint can use: from its plugin provider if that lists them, else from
    /// the endpoint
    pub async fn profile_models(&self, profile: &str) -> Result<Vec<plugins::ProviderModel>, CoreError> {
        let form = {
            let config = self.inner.config.read().unwrap();
            config.profiles.get(profile).map(|def| plyfold_profile::edit::describe(profile, def))
        };
        let form = form.ok_or_else(|| CoreError::Plugin(format!("{profile}: no such profile")))?;
        if let Some(provider) = &form.provider
            && let Ok(models) = self.provider_models(provider, None, Some(profile)).await
            && !models.is_empty()
        {
            return Ok(models);
        }
        self.endpoint_models(&form.agent, form.base_url.as_deref().unwrap_or_default(), None, Some(profile)).await
    }

    /// A provider's usage windows for a profile that uses it
    async fn provider_quota(&self, provider: &str, profile: &str) -> quota::QuotaReport {
        let Ok((p, dir)) = self.provider_in(provider) else { return quota::QuotaReport::only(quota::QuotaStatus::Unavailable) };
        let Some(spec) = p.usage else { return quota::QuotaReport::only(quota::QuotaStatus::Unsupported) };
        let Some(key) = self.profile_key_off_thread(profile).await else { return quota::QuotaReport::only(quota::QuotaStatus::SignedOut) };
        let failed = |e: String| quota::QuotaReport { error: Some(e.chars().take(300).collect()), ..quota::QuotaReport::only(quota::QuotaStatus::Unavailable) };
        let v = match plugins::fetch_json(&spec.url, &key).await {
            Ok(v) => v,
            Err(e) => return failed(e.to_string()),
        };
        match &spec.transform {
            Some(t) => match plugins::run_transform(&dir, t, v).await.and_then(|out| plugins::usage_from_transform(&out)) {
                Ok(report) => report,
                Err(e) => {
                    tracing::warn!("provider {provider}: {e}");
                    failed(e)
                }
            },
            None => plugins::read_usage(&spec, &v),
        }
    }

    /// The subscription's limit windows for a profile, read from its CLI
    pub async fn profile_quota(&self, profile: &str) -> quota::QuotaReport {
        // A plugin provider reports its own windows
        let provider = self.inner.config.read().unwrap().profiles.get(profile).and_then(|p| p.provider.clone());
        if let Some(provider) = provider {
            return self.provider_quota(&provider, profile).await;
        }
        let (agent, home, custom_auth) = {
            let config = self.inner.config.read().unwrap();
            let def = config.profiles.get(profile);
            let agent = def.map(|p| p.agent.clone()).unwrap_or_else(|| profile.to_string());
            let custom_auth = def.is_some_and(|p| {
                !p.keys.is_empty() || config.agents.get(&agent).is_some_and(|a| a.key_envs.iter().any(|key| p.env.contains_key(key) || a.env.contains_key(key)))
            });
            (agent, config.data_dir_of(profile, &self.inner.state_dir), custom_auth)
        };
        if custom_auth {
            return quota::QuotaReport::only(quota::QuotaStatus::Unsupported);
        }
        match agent.as_str() {
            "codex" => quota::read_codex("codex", home.as_deref()).await,
            "claude" => quota::read_claude("claude", home.as_deref()).await,
            "opencode" => quota::read_opencode("opencode", home.as_deref()).await,
            // Standalone agy can use the machine's sign-in even with GEMINI_HOME set.
            "antigravity-acp" if home.is_none() && std::env::var_os("GEMINI_API_KEY").is_none_or(|key| key.is_empty()) => quota::read_antigravity("agy").await,
            _ => quota::QuotaReport::only(quota::QuotaStatus::Unsupported),
        }
    }
}
