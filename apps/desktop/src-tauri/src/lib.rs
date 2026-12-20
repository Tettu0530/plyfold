//! The Plyfold desktop app: exposes the engine as Tauri commands and streams EngineEvents to the UI

mod browser;
mod dirs;
mod files;
#[cfg(target_os = "macos")]
mod menu;
mod notifications;
mod open_artifact;
mod platform;
mod quit;
mod registry;
mod shell;
mod shell_path;
mod single_flight;
mod tasks;
mod terminal;

pub use shell_path::adopt_login_path;

use std::path::PathBuf;
use std::sync::{Arc, LazyLock, RwLock};
use std::time::Duration;

use plyfold_core::{ApprovalMode, Category, CliSession, Engine, EngineOptions, SessionInfo, StartSession};
use plyfold_profile::edit::{self, AuthKind, ProfileForm};
use plyfold_profile::{Config, DailyLimit, KeychainStore, McpScope, MemoryStore, SecretStore, default_state_dir};
use plyfold_store::SessionRecord;
use plyfold_worktree::Diff;
use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};

/// Name of the event streamed to the UI
const ENGINE_EVENT: &str = "engine";
const KEYCHAIN_SERVICE: &str = "plyfold";

struct AppState {
    engine: Engine,
    artifact: Option<open_artifact::Runtime>,
    terminals: terminal::Terminals,
    shells: shell::Shells,
    /// Where sessions (and the task queue) are kept: see data_dir
    data_dir: PathBuf,
    config: Arc<RwLock<Config>>,
    config_path: PathBuf,
    secrets: Arc<dyn SecretStore>,
    state_dir: PathBuf,
    settings: RwLock<AppSettings>,
}

/// App settings (<state_dir>/settings.json). Profiles live in config.toml
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
struct AppSettings {
    /// "auto" / "zed" / "cursor" / "code" / "finder"
    editor: String,
    /// After merging into main, stop the agent and delete the worktree and branch
    cleanup_after_merge: bool,
    /// Treat the agent as unresponsive if nothing arrives for this long during a turn
    stall_seconds: u64,
    /// Start new sessions in a worktree
    worktree_default: bool,
    /// Send key in the composer: "enter" (Enter sends, Shift+Enter inserts a newline) / "cmd_enter" (⌘Enter sends, Enter inserts a newline)
    send_key: String,
    /// Add messages to a running turn when the agent supports it
    steer_while_working: bool,
    /// UI language: "auto" (the system language) / "ja" / "en" / "zh" / "es" / "pt" / "fr" / "ko" / "ru"
    language: String,
    /// Sidebar density: "comfortable" (two lines per session) / "compact" (one line)
    sidebar_density: String,
    /// Notify when a turn finishes in a session you are not looking at
    notify_turn_end: bool,
    /// Notify when an agent asks for permission in a session you are not looking at
    notify_permission: bool,
    /// Notify when a Superweave finishes or fails
    notify_workflow: bool,
    /// Notify when a delegated session finishes its turn
    notify_delegate: bool,
    /// Notify when a session stops at a usage limit
    notify_limit: bool,
    /// Notify when a session stalls
    notify_stalled: bool,
    /// Changed keyboard shortcuts: action → combo ("cmd+shift+k"; "" unbinds). Defaults live in the UI (lib/keymap.ts)
    keybindings: std::collections::BTreeMap<String, String>,
    /// Size of the whole UI in percent (webview zoom)
    ui_scale: u32,
    /// Show the agent's thinking expanded instead of collapsed
    thoughts_expanded: bool,
    /// Keep each turn's time and numbers (tok/s, tokens, cost, time taken) in view instead of on hover
    turn_stats_always: bool,
    /// Reopen the sessions that were in panes when the app quit
    restore_panes: bool,
    /// Profile for new sessions: "" uses the one used last
    default_profile: String,
    /// Permission mode a new coding session starts in, when the agent has it ("" = the agent's own default)
    default_mode: String,
    /// Name of the sidebar group for everyday conversations ("" = the default)
    chat_group_name: String,
    /// How sessions are ordered inside a sidebar group: "recent" (latest activity first) / "manual" (placed by hand)
    sidebar_sort: String,
    /// The sidebar groups in the order the user placed them (repository paths; groups not listed follow by recent activity)
    sidebar_group_order: Vec<String>,
    /// Maximum number of profiles whose 5-hour balance appears in the header
    quota_summary_count: u32,
    /// Which limit window the header shows: "five_hour" / "week" / "lower" (whichever has less left) / "both"
    quota_summary_window: String,
    /// How many queued tasks may run at once
    max_parallel: u32,
    /// How many verification commands may run at once across comparisons
    max_parallel_checks: u32,
    /// Send a prompt that hit a usage limit again, with the same key, when the limit lifts
    resume_after_limit: bool,
    /// Stop the agent of a session idle this many minutes to free memory (0: never); the next prompt reopens it
    suspend_after_minutes: u32,
    /// Ask before an agent sends a message to another session it chose itself (false: send at once)
    ask_session_messages: bool,
    /// Where session companion tools open: "subpanel" / "hybrid" / "legacy"
    panel_mode: String,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            editor: "auto".into(),
            cleanup_after_merge: false,
            stall_seconds: 120,
            worktree_default: true,
            send_key: "enter".into(),
            steer_while_working: true,
            language: "auto".into(),
            sidebar_density: "comfortable".into(),
            notify_turn_end: true,
            notify_permission: true,
            notify_workflow: true,
            notify_delegate: true,
            notify_limit: true,
            notify_stalled: true,
            keybindings: Default::default(),
            ui_scale: 100,
            thoughts_expanded: false,
            turn_stats_always: false,
            restore_panes: true,
            default_profile: String::new(),
            default_mode: String::new(),
            chat_group_name: String::new(),
            sidebar_sort: "recent".into(),
            sidebar_group_order: Vec::new(),
            quota_summary_count: 2,
            quota_summary_window: "lower".into(),
            max_parallel: 2,
            max_parallel_checks: 2,
            resume_after_limit: true,
            suspend_after_minutes: 15,
            ask_session_messages: true,
            panel_mode: "hybrid".into(),
        }
    }
}

/// How long a session may sit idle before its agent is stopped (None: never)
fn suspend_after(settings: &AppSettings) -> Option<Duration> {
    (settings.suspend_after_minutes > 0).then(|| Duration::from_secs(u64::from(settings.suspend_after_minutes) * 60))
}

fn load_settings(path: &std::path::Path) -> AppSettings {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

#[derive(Serialize)]
struct SettingsView {
    settings: AppSettings,
    config_path: String,
    state_dir: String,
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> SettingsView {
    SettingsView {
        settings: state.settings.read().unwrap().clone(),
        config_path: state.config_path.display().to_string(),
        state_dir: state.state_dir.display().to_string(),
    }
}

/// Switch the language of engine messages (errors, notices) to match the UI language
#[derive(Serialize)]
struct AgentLaunch {
    id: String,
    /// The command line that starts the agent's ACP server
    command: String,
}

#[derive(Serialize)]
struct AppInfo {
    version: String,
    license: String,
    repository: String,
    tauri: String,
    /// "macOS" / "Windows"
    os_name: String,
    /// The OS version, when it can be read
    os: Option<String>,
    arch: String,
    agents: Vec<AgentLaunch>,
}

/// For Settings → Info
#[tauri::command]
fn app_info(state: State<'_, AppState>) -> AppInfo {
    let (os_name, os) = platform::os_version();
    let cfg = state.config.read().unwrap();
    let agents = cfg
        .agents
        .iter()
        // The mock agent is for tests only
        .filter(|(id, _)| id.as_str() != "mock")
        .map(|(id, a)| AgentLaunch {
            id: id.clone(),
            command: std::iter::once(a.command.as_str()).chain(a.args.iter().map(String::as_str)).collect::<Vec<_>>().join(" "),
        })
        .collect();
    AppInfo {
        version: env!("CARGO_PKG_VERSION").into(),
        license: env!("CARGO_PKG_LICENSE").into(),
        repository: env!("CARGO_PKG_REPOSITORY").into(),
        tauri: tauri::VERSION.into(),
        os_name: os_name.into(),
        os,
        arch: std::env::consts::ARCH.into(),
        agents,
    }
}

#[tauri::command]
fn set_ui_lang(app: tauri::AppHandle, lang: String) {
    plyfold_i18n::set_lang(&lang);
    // The tab menu exists on macOS only
    #[cfg(target_os = "macos")]
    if let Err(error) = menu::refresh_titles(&app) {
        eprintln!("Could not update the tab menu titles: {error}");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

#[tauri::command]
fn save_settings(state: State<'_, AppState>, settings: AppSettings) -> CmdResult<()> {
    if !["auto", "zed", "cursor", "code", "finder"].contains(&settings.editor.as_str()) {
        return Err(plyfold_i18n::tr!(
            "エディタ '{}' は選べません",
            "Editor '{}' is not available",
            "无法选择编辑器 '{}'",
            "El editor '{}' no está disponible",
            "O editor '{}' não está disponível",
            "L'éditeur '{}' n'est pas disponible",
            "편집기 '{0}'이 사용할 수 없습니다",
            "Редактор '{0}' не доступен",
            settings.editor
        ));
    }
    if !(30..=3600).contains(&settings.stall_seconds) {
        return Err(plyfold_i18n::tr!(
            "無応答とみなすまでの時間は 30 秒から 1 時間までです",
            "The no-response timeout must be between 30 seconds and 1 hour",
            "判定为无响应的时间须在 30 秒到 1 小时之间",
            "El tiempo de espera sin respuesta debe estar entre 30 segundos y 1 hora",
            "O tempo limite sem resposta deve estar entre 30 segundos e 1 hora",
            "Le délai d'inactivité doit être compris entre 30 secondes et 1 heure",
            "응답 대기 제한은 30초에서 1시간 사이여야 합니다",
            "Время ожидания должно быть от 30 секунд до 1 часа"
        ));
    }
    if !(80..=150).contains(&settings.ui_scale) {
        return Err(plyfold_i18n::tr!(
            "表示の大きさは 80% から 150% までです",
            "The display size must be between 80% and 150%",
            "显示大小须在 80% 到 150% 之间",
            "El tamaño de visualización debe estar entre 80% y 150%",
            "O tamanho da exibição deve estar entre 80% e 150%",
            "La taille d'affichage doit être comprise entre 80% et 150%",
            "표시 크기는 80%에서 150% 사이여야 합니다",
            "Масштаб должен быть от 80% до 150%"
        ));
    }
    if settings.default_profile.len() > 128
        || settings.default_mode.len() > 64
        || settings.chat_group_name.chars().count() > 80
        || !(1..=8).contains(&settings.quota_summary_count)
        || !matches!(settings.quota_summary_window.as_str(), "five_hour" | "week" | "lower" | "both")
        || !(1..=8).contains(&settings.max_parallel)
        || !(1..=8).contains(&settings.max_parallel_checks)
        || settings.suspend_after_minutes > 24 * 60
    {
        return Err(plyfold_i18n::tr!(
            "設定の値が正しくありません",
            "A setting has an invalid value",
            "某项设置的值无效",
            "Una configuración tiene un valor no válido",
            "Uma configuração tem um valor inválido",
            "Un paramètre contient une valeur non valide",
            "설정 값이 올바르지 않습니다",
            "Недопустимое значение настройки"
        ));
    }
    // Shortcuts are checked fully in the UI; here only keep the file small and plain
    let plain = |s: &str, max: usize| s.len() <= max && s.chars().all(|c| c.is_ascii_graphic());
    if settings.keybindings.len() > 64 || settings.keybindings.iter().any(|(a, c)| !plain(a, 32) || !(c.is_empty() || plain(c, 48))) {
        return Err(plyfold_i18n::tr!(
            "ショートカットの設定が正しくありません",
            "The keyboard shortcut settings are not valid",
            "快捷键设置无效",
            "La configuración de atajos de teclado no es válida",
            "As configurações de atalhos de teclado não são válidas",
            "Les paramètres de raccourcis clavier ne sont pas valides",
            "키보드 단축키 설정이 유효하지 않습니다",
            "Клавишныеshortcuts не действительны"
        ));
    }
    let path = state.state_dir.join("settings.json");
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(&settings).map_err(err)?).map_err(err)?;
    std::fs::rename(tmp, path).map_err(err)?;
    state.engine.set_stall_after(Duration::from_secs(settings.stall_seconds));
    state.engine.set_resume_after_limit(settings.resume_after_limit);
    state.engine.set_suspend_after(suspend_after(&settings));
    state.engine.set_ask_session_messages(settings.ask_session_messages);
    *state.settings.write().unwrap() = settings;
    Ok(())
}

/// Reveal the config file (or the data folder if it does not exist) in Finder / File Explorer
#[tauri::command]
fn reveal_path(state: State<'_, AppState>, which: String) -> CmdResult<()> {
    match which.as_str() {
        "config" if state.config_path.exists() => platform::reveal(&state.config_path),
        _ => platform::open(&state.state_dir.display().to_string()),
    }
    .map_err(err)
}

impl AppState {
    /// Reload config.toml and apply it to both the UI and the engine
    fn reload(&self) -> CmdResult<()> {
        let mut config = Config::load(&self.config_path).map_err(err)?;
        resolve_mock_agent(&mut config);
        self.engine.set_config(config.clone());
        *self.config.write().unwrap() = config;
        Ok(())
    }
}

/// Command errors are returned as strings (shown as-is in the UI)
type CmdResult<T> = Result<T, String>;

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

#[derive(Serialize)]
struct ProfileSummary {
    name: String,
    agent: String,
    label: String,
    isolate: bool,
    /// Authenticates with a key (not an existing login)
    keyed: bool,
    /// Uses a key billed by use, so it can be another profile's fallback (not a sign-in or subscription token)
    uses_key: bool,
    /// Has a custom endpoint (base URL)
    custom_provider: bool,
    /// The agent's name, for agents added from the ACP Registry (built-in ones are named by the UI)
    agent_name: Option<String>,
    /// The agent's icon (SVG text), kept when it was added from the ACP Registry
    agent_icon: Option<String>,
    daily_limit: Option<DailyLimit>,
    /// The plugin provider behind its custom endpoint
    provider: Option<String>,
}

#[tauri::command]
fn list_profiles(state: State<'_, AppState>) -> Vec<ProfileSummary> {
    let cfg = state.config.read().unwrap();
    let mut icon_cache: std::collections::HashMap<String, Option<String>> = std::collections::HashMap::with_capacity(cfg.agents.len());
    let mut meta = |agent: &str| {
        let name = cfg.agents.get(agent).and_then(|a| a.name.clone());
        let icon = if let Some(cached) = icon_cache.get(agent) {
            cached.clone()
        } else {
            let loaded = std::fs::read_to_string(registry::icon_path(&state.state_dir, agent)).ok();
            icon_cache.insert(agent.to_string(), loaded.clone());
            loaded
        };
        (name, icon)
    };
    let mut out: Vec<ProfileSummary> = cfg
        .profiles
        .iter()
        .map(|(name, p)| {
            let (agent_name, agent_icon) = meta(&p.agent);
            ProfileSummary {
                name: name.clone(),
                agent: p.agent.clone(),
                label: p.label.clone().unwrap_or_else(|| name.clone()),
                isolate: p.isolate,
                keyed: !p.keys.is_empty(),
                uses_key: p.uses_key(),
                custom_provider: p.env.keys().any(|k| k.ends_with("BASE_URL")) || p.files.contains_key("config.toml"),
                agent_name,
                agent_icon,
                daily_limit: cfg.daily_limits.get(name).cloned(),
                provider: p.provider.clone(),
            }
        })
        .collect();
    // A bare agent name can also be chosen, as a default profile that uses the existing login
    for agent in cfg.agents.keys() {
        let (agent_name, agent_icon) = meta(agent);
        out.push(ProfileSummary {
            name: agent.clone(),
            agent: agent.clone(),
            label: "default".into(),
            isolate: false,
            keyed: false,
            uses_key: false,
            custom_provider: false,
            agent_name,
            agent_icon,
            daily_limit: cfg.daily_limits.get(agent).cloned(),
            provider: None,
        });
    }
    out
}

/// The agents in the ACP Registry, and which of them are built in or already added
#[tauri::command]
async fn registry_agents(state: State<'_, AppState>) -> CmdResult<Vec<registry::Listed>> {
    let dir = state.state_dir.clone();
    let agents = state.config.read().unwrap().agents.clone();
    tauri::async_runtime::spawn_blocking(move || registry::list(&dir, &agents)).await.map_err(err)?
}

/// Add an agent from the ACP Registry (or update it to the registry's version)
#[tauri::command]
async fn add_registry_agent(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let (dir, path) = (state.state_dir.clone(), state.config_path.clone());
    tauri::async_runtime::spawn_blocking(move || registry::add(&dir, &path, &id)).await.map_err(err)??;
    state.reload()
}

#[tauri::command]
fn remove_registry_agent(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    let (agents, used_by) = {
        let cfg = state.config.read().unwrap();
        let used_by: Vec<String> = cfg.profiles.iter().filter(|(_, p)| p.agent == id).map(|(n, _)| n.clone()).collect();
        (cfg.agents.clone(), used_by)
    };
    registry::remove(&state.state_dir, &state.config_path, &agents, &used_by, &id)?;
    state.reload()
}

/// How much of the subscription's 5-hour and weekly windows a profile has used
#[tauri::command]
async fn profile_quota(state: State<'_, AppState>, profile: String) -> CmdResult<plyfold_core::quota::QuotaReport> {
    Ok(state.engine.profile_quota(&profile).await)
}

/// The user's plugins and those of these repositories, with their state
#[tauri::command]
async fn list_plugins(state: State<'_, AppState>, repos: Vec<String>) -> CmdResult<Vec<plyfold_core::plugins::PluginInfo>> {
    blocking(&state, move |e| Ok(e.list_plugins(&repos))).await
}

/// Trust a repository plugin with this exact content
#[tauri::command]
async fn approve_plugin(state: State<'_, AppState>, repo: String, id: String, hash: String) -> CmdResult<()> {
    blocking(&state, move |e| e.approve_plugin(&repo, &id, &hash)).await
}

/// Turn a plugin's hooks on or off
#[tauri::command]
async fn set_plugin_hooks(state: State<'_, AppState>, dir: String, enabled: bool) -> CmdResult<()> {
    blocking(&state, move |e| e.set_plugin_hooks(&dir, enabled)).await
}

/// Save or remove (an empty value) one of a plugin's secrets
#[tauri::command]
async fn set_plugin_secret(state: State<'_, AppState>, dir: String, repo: Option<String>, name: String, value: String) -> CmdResult<()> {
    blocking(&state, move |e| e.set_plugin_secret(&dir, repo.as_deref(), &name, Some(value.as_str()).filter(|v| !v.trim().is_empty()))).await
}

/// Which of a plugin's secrets have a value saved
#[tauri::command]
async fn plugin_secrets_set(state: State<'_, AppState>, dir: String, names: Vec<String>) -> CmdResult<Vec<String>> {
    blocking(&state, move |e| Ok(e.plugin_secrets_set(&dir, &names))).await
}

#[derive(Serialize)]
struct PluginCommandOut {
    name: String,
    description: String,
    hint: Option<String>,
    plugin: String,
}

/// Slash commands the session's plugins add
#[tauri::command]
async fn plugin_commands(state: State<'_, AppState>, id: String) -> CmdResult<Vec<PluginCommandOut>> {
    blocking(&state, move |e| {
        Ok(e.plugin_commands(&id)?.into_iter().map(|(c, plugin)| PluginCommandOut { name: c.name, description: c.description, hint: c.hint, plugin }).collect())
    })
    .await
}

/// The prompt a plugin command sends
#[tauri::command]
async fn expand_plugin_command(state: State<'_, AppState>, id: String, name: String, args: String) -> CmdResult<String> {
    blocking(&state, move |e| e.expand_plugin_command(&id, &name, &args)).await
}

#[derive(Serialize)]
struct ProviderOut {
    #[serde(flatten)]
    provider: plyfold_core::plugins::Provider,
    /// The icon's SVG text, read from the plugin folder
    icon_svg: Option<String>,
}

/// Providers the user's plugins add
#[tauri::command]
async fn list_providers(state: State<'_, AppState>) -> CmdResult<Vec<ProviderOut>> {
    blocking(&state, move |e| {
        Ok(e.providers()
            .into_iter()
            .map(|(provider, dir)| {
                let icon_svg = provider.icon.as_ref().and_then(|rel| std::fs::read_to_string(dir.join(rel)).ok()).filter(|t| t.len() <= 64 * 1024);
                ProviderOut { provider, icon_svg }
            })
            .collect())
    })
    .await
}

/// A provider's models, with a key typed in the form or a saved profile's key
#[tauri::command]
async fn provider_models(
    state: State<'_, AppState>,
    provider: String,
    key: Option<String>,
    profile: Option<String>,
) -> CmdResult<Vec<plyfold_core::plugins::ProviderModel>> {
    state.engine.provider_models(&provider, key, profile.as_deref()).await.map_err(err)
}

/// Open the user's plugin folder, creating it first
#[tauri::command]
fn open_plugins_folder(state: State<'_, AppState>) -> CmdResult<()> {
    let dir = plyfold_core::plugins::user_dir(&state.state_dir);
    std::fs::create_dir_all(&dir).map_err(err)?;
    platform::open(&dir.display().to_string()).map_err(err)
}

/// `.plyfold-plugin` files the OS asked the app to open, until the window takes them
static OPENED_PACKAGES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// Remember packages handed to the app (a double-click, or the launch arguments) and tell the window
fn opened_packages(app: &tauri::AppHandle, paths: impl IntoIterator<Item = PathBuf>) {
    let ext = plyfold_core::plugins::PACKAGE_EXT;
    let found: Vec<String> = paths.into_iter().filter(|p| p.extension().is_some_and(|e| e == ext)).map(|p| p.display().to_string()).collect();
    if found.is_empty() {
        return;
    }
    OPENED_PACKAGES.lock().unwrap_or_else(|e| e.into_inner()).extend(found);
    let _ = app.emit("plugin-package-opened", ());
}

/// Packages opened from the OS that the window has not shown yet
#[tauri::command]
fn take_opened_packages() -> Vec<String> {
    std::mem::take(&mut *OPENED_PACKAGES.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Unpack and check a `.plyfold-plugin` file, to show what it adds before installing it
#[tauri::command]
async fn preview_plugin_package(state: State<'_, AppState>, path: String) -> CmdResult<plyfold_core::plugins::PackagePreview> {
    blocking(&state, move |e| e.preview_plugin_package(std::path::Path::new(&path))).await
}

#[tauri::command]
async fn install_plugin_package(state: State<'_, AppState>, token: String, id: String) -> CmdResult<()> {
    blocking(&state, move |e| e.install_plugin_package(&token, &id)).await
}

#[tauri::command]
fn discard_plugin_package(state: State<'_, AppState>, token: String) {
    state.engine.discard_plugin_package(&token);
}

#[tauri::command]
fn list_sessions(state: State<'_, AppState>) -> CmdResult<Vec<SessionRecord>> {
    state.engine.store().list_sessions().map_err(err)
}

#[tauri::command]
async fn usage_summary(state: State<'_, AppState>, days: Option<u32>, since: Option<i64>) -> CmdResult<Vec<plyfold_core::ProfileUsage>> {
    let since = since.unwrap_or_else(|| plyfold_store::now_ms() - i64::from(days.unwrap_or(30)) * 86_400_000);
    blocking(&state, move |engine| {
        let events = engine.store().usage_events(since)?;
        Ok(plyfold_core::usage::summarize(&events, since))
    })
    .await
}

#[tauri::command]
async fn session_history(state: State<'_, AppState>, id: String) -> CmdResult<plyfold_store::History> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.store().history(&id).map_err(err)).await.map_err(err)?
}

/// An image the user sent in a prompt, as a data: URL: block `index` of the prompt in log event `event`. A restored
/// transcript refers to images this way instead of holding them
#[tauri::command]
async fn prompt_image(state: State<'_, AppState>, event: i64, index: usize) -> CmdResult<Option<String>> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(ev) = engine.store().event(event).map_err(err)? else { return Ok(None) };
        if !matches!(ev.kind, plyfold_store::EventKind::FrameOut | plyfold_store::EventKind::ForkOut) {
            return Ok(None);
        }
        let Ok(msg) = serde_json::from_str::<serde_json::Value>(&ev.payload) else { return Ok(None) };
        let block = &msg["params"]["prompt"][index];
        if block["type"] != "image" {
            return Ok(None);
        }
        let (Some(data), mime) = (block["data"].as_str(), block["mimeType"].as_str().unwrap_or("image/png")) else { return Ok(None) };
        Ok(Some(format!("data:{mime};base64,{data}")))
    })
    .await
    .map_err(err)?
}

/// A saved transcript is tied to the app version as well as the window's own format number, so a release that
/// changes how the transcript is built never shows one built the old way
fn transcript_format(format: u32) -> String {
    format!("{}:{format}", env!("CARGO_PKG_VERSION"))
}

/// The transcript the window saved for this session, as one JSON array of its pages, when it is still current
#[tauri::command]
async fn transcript_pages(state: State<'_, AppState>, id: String, format: u32) -> CmdResult<Option<Box<serde_json::value::RawValue>>> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(pages) = engine.store().transcript_pages(&id, &transcript_format(format)).map_err(err)? else { return Ok(None) };
        // The pages are JSON already: join them as they are instead of parsing and writing them again
        let joined = format!("[{}]", pages.join(","));
        serde_json::value::RawValue::from_string(joined).map(Some).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Save the transcript the window built from the log up to event `upto`. Each page is a JSON text
#[tauri::command]
async fn save_transcript_pages(state: State<'_, AppState>, id: String, format: u32, upto: i64, pages: Vec<String>) -> CmdResult<bool> {
    if pages.iter().any(|p| serde_json::from_str::<serde::de::IgnoredAny>(p).is_err()) {
        return Err("invalid transcript page".into());
    }
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.store().save_transcript_pages(&id, &transcript_format(format), upto, &pages).map_err(err))
        .await
        .map_err(err)?
}

#[tauri::command]
async fn start_session(
    state: State<'_, AppState>,
    profile: String,
    repo: String,
    title: String,
    worktree: bool,
    created: tauri::ipc::Channel<SessionRecord>,
) -> CmdResult<SessionRecord> {
    let repo = PathBuf::from(expand_home(&repo));
    state
        .engine
        .start_session_with_created(StartSession { profile, title, repo, worktree }, |record| {
            let _ = created.send(record.clone());
        })
        .await
        .map_err(err)
}

#[tauri::command]
async fn reopen_session(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.reopen_session(&id).await.map_err(err)
}

#[tauri::command]
async fn change_folder(state: State<'_, AppState>, id: String, path: String) -> CmdResult<SessionRecord> {
    state.engine.change_folder(&id, &expand_home(&path)).await.map_err(err)
}

#[tauri::command]
async fn fork_session(state: State<'_, AppState>, id: String, new_worktree: bool) -> CmdResult<SessionRecord> {
    state.engine.fork_session(&id, new_worktree).await.map_err(err)
}

#[tauri::command]
async fn start_chat(state: State<'_, AppState>, profile: String, title: String, created: tauri::ipc::Channel<SessionRecord>) -> CmdResult<SessionRecord> {
    state
        .engine
        .start_chat_with_created(&profile, &title, |record| {
            let _ = created.send(record.clone());
        })
        .await
        .map_err(err)
}

#[tauri::command]
async fn open_side_chat(state: State<'_, AppState>, id: String) -> CmdResult<SessionRecord> {
    state.engine.open_side_chat(&id).await.map_err(err)
}

/// Sessions whose prompt waits for a usage limit to lift, and when it goes out (ms)
#[tauri::command]
fn scheduled_resumes(state: State<'_, AppState>) -> Vec<(String, i64)> {
    state.engine.scheduled_resumes()
}

#[tauri::command]
async fn resume_now(state: State<'_, AppState>, id: String) -> CmdResult<bool> {
    Ok(state.engine.resume_now(&id).await)
}

#[tauri::command]
fn cancel_resume(state: State<'_, AppState>, id: String) -> bool {
    state.engine.cancel_resume(&id)
}

/// Hand the session over to another profile in the same workspace (see Engine::hand_over)
#[tauri::command]
async fn hand_over(state: State<'_, AppState>, id: String, profile: String) -> CmdResult<SessionRecord> {
    state.engine.hand_over(&id, &profile).await.map_err(err)
}

#[tauri::command]
async fn set_reviewer(state: State<'_, AppState>, id: String, profile: Option<String>) -> CmdResult<SessionRecord> {
    state.engine.set_reviewer(&id, profile.as_deref()).await.map_err(err)
}

/// Review the session's current diff now, even if it was reviewed already (None: there is no diff)
#[tauri::command]
async fn review_now(state: State<'_, AppState>, id: String) -> CmdResult<Option<String>> {
    state.engine.review(&id, None, true).await.map_err(err)
}

#[tauri::command]
async fn close_side_chat(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.close_side_chat(&id).await.map_err(err)
}

#[tauri::command]
async fn list_cli_sessions(state: State<'_, AppState>, profile: String, repo: String) -> CmdResult<Vec<CliSession>> {
    let repo = PathBuf::from(expand_home(&repo));
    state.engine.list_cli_sessions(&profile, &repo).await.map_err(err)
}

#[tauri::command]
async fn adopt_cli_session(
    state: State<'_, AppState>,
    profile: String,
    repo: String,
    acp_session_id: String,
    title: String,
    worktree: bool,
    created: tauri::ipc::Channel<SessionRecord>,
) -> CmdResult<SessionRecord> {
    let repo = PathBuf::from(expand_home(&repo));
    state
        .engine
        .adopt_session_with_created(&profile, &repo, &acp_session_id, &title, worktree, |record| {
            let _ = created.send(record.clone());
        })
        .await
        .map_err(err)
}

/// Ask a reviewer which run of a comparison to take. `facts` pairs a session id with a line of its numbers
#[tauri::command]
async fn compare_verdict(state: State<'_, AppState>, group: String, profile: String, instruction: String, facts: Vec<(String, String)>) -> CmdResult<String> {
    let facts: std::collections::HashMap<String, String> = facts.into_iter().collect();
    state.engine.compare_verdict(&group, &profile, &instruction, &facts).await.map_err(err)
}

#[tauri::command]
async fn compare_summary(
    state: State<'_, AppState>,
    group: String,
    profile: String,
    instruction: String,
) -> CmdResult<plyfold_core::compare_summary::ComparisonSummary> {
    state.engine.compare_summary(&group, &profile, &instruction).await.map_err(err)
}

#[tauri::command]
async fn comparison_selection(state: State<'_, AppState>, id: String) -> CmdResult<plyfold_worktree::combine::Selection> {
    blocking(&state, move |engine| engine.comparison_selection(&id)).await
}

#[tauri::command]
async fn combine_comparison(
    state: State<'_, AppState>,
    base: String,
    source: String,
    source_tree: String,
    picks: Vec<plyfold_worktree::combine::Pick>,
) -> CmdResult<SessionRecord> {
    blocking(&state, move |engine| engine.combine_picks(&base, &source, &source_tree, &picks)).await
}

#[tauri::command]
async fn compare_candidates(state: State<'_, AppState>, base: String, source: String) -> CmdResult<plyfold_worktree::combine::Comparison> {
    blocking(&state, move |engine| engine.compare_candidates(&base, &source)).await
}

#[tauri::command]
async fn preview_combine(
    state: State<'_, AppState>,
    base: String,
    source: String,
    source_tree: String,
    picks: Vec<plyfold_worktree::combine::Pick>,
) -> CmdResult<Vec<plyfold_worktree::combine::Outcome>> {
    blocking(&state, move |engine| engine.preview_combine(&base, &source, &source_tree, &picks)).await
}

#[tauri::command]
async fn comparison_review(state: State<'_, AppState>, id: String, profile: String) -> CmdResult<Option<String>> {
    state.engine.comparison_review(&id, &profile).await.map_err(err)
}

#[derive(serde::Serialize)]
struct CandidateEvidence {
    revision: Option<String>,
    checks: Option<plyfold_store::CandidateChecks>,
    reviews: std::collections::HashMap<String, String>,
}

#[tauri::command]
async fn candidate_evidence(state: State<'_, AppState>, id: String) -> CmdResult<CandidateEvidence> {
    blocking(&state, move |engine| {
        let checks = engine.store().candidate_checks(&id)?;
        let reviews = engine.store().candidate_review_revisions(&id)?;
        let revision = if checks.is_some() || !reviews.is_empty() { engine.comparison_revision(&id).ok() } else { None };
        Ok(CandidateEvidence { revision, checks, reviews })
    })
    .await
}

#[tauri::command]
async fn comparison_revision(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    blocking(&state, move |engine| engine.comparison_revision(&id)).await
}

#[tauri::command]
async fn check_report(
    state: State<'_, AppState>,
    session: String,
    command: String,
    exit_code: Option<i32>,
    output: String,
) -> CmdResult<Option<plyfold_core::plugins::CheckReport>> {
    state.engine.check_report(&session, &command, exit_code, &output).await.map_err(err)
}

#[tauri::command]
fn save_candidate_checks(state: State<'_, AppState>, id: String, checks: plyfold_store::CandidateChecks) -> CmdResult<()> {
    state.engine.store().save_candidate_checks(&id, &checks).map_err(err)
}

/// Keep the record of a comparison once a run was taken (its runs' numbers are copied, so they outlive the sessions)
#[tauri::command]
fn record_comparison(state: State<'_, AppState>, record: plyfold_store::ComparisonRecord) -> CmdResult<()> {
    state.engine.store().save_comparison(&record).map_err(err)
}

#[tauri::command]
fn comparison_history(state: State<'_, AppState>, filter: plyfold_store::ComparisonFilter) -> CmdResult<plyfold_store::ComparisonHistory> {
    state.engine.store().comparison_history(&filter, 25).map_err(err)
}

#[tauri::command]
fn set_comparison_reason(state: State<'_, AppState>, run_group: String, reason: String) -> CmdResult<()> {
    state.engine.store().set_comparison_reason(&run_group, &reason).map_err(err)
}

#[tauri::command]
fn delete_comparison(state: State<'_, AppState>, run_group: String) -> CmdResult<()> {
    state.engine.store().delete_comparison(&run_group).map_err(err)
}

#[tauri::command]
async fn close_session(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.close_session(&id).await.map_err(err)
}

#[tauri::command]
async fn trash_session(state: State<'_, AppState>, id: String) -> CmdResult<SessionRecord> {
    state.engine.trash_session(&id).await.map_err(err)
}

#[tauri::command]
fn set_run_group(state: State<'_, AppState>, id: String, group: Option<String>) -> CmdResult<SessionRecord> {
    state.engine.set_run_group(&id, group.as_deref()).map_err(err)
}

#[tauri::command]
fn arrange_session(state: State<'_, AppState>, id: String, pinned: bool, sort_rank: Option<f64>) -> CmdResult<SessionRecord> {
    state.engine.arrange_session(&id, pinned, sort_rank).map_err(err)
}

#[tauri::command]
fn restore_session(state: State<'_, AppState>, id: String) -> CmdResult<SessionRecord> {
    state.engine.restore_session(&id).map_err(err)
}

#[tauri::command]
async fn empty_trash(state: State<'_, AppState>, remove_worktree: bool) -> CmdResult<Vec<String>> {
    state.engine.empty_trash(remove_worktree).await.map_err(err)
}

#[tauri::command]
async fn delete_session(state: State<'_, AppState>, id: String, remove_worktree: bool) -> CmdResult<()> {
    state.engine.delete_session(&id, remove_worktree).await.map_err(err)
}

#[tauri::command]
async fn prompt(state: State<'_, AppState>, id: String, text: String, attachments: Option<Vec<plyfold_core::Attachment>>) -> CmdResult<()> {
    state.engine.prompt_with(&id, &text, &attachments.unwrap_or_default()).await.map_err(err)
}

#[tauri::command]
async fn steer_prompt(state: State<'_, AppState>, id: String, text: String, attachments: Vec<plyfold_core::Attachment>) -> CmdResult<bool> {
    state.engine.steer(&id, &text, &attachments).await.map_err(err)
}

#[tauri::command]
fn prepare_session_message(state: State<'_, AppState>, from: String, to: String, text: String) -> CmdResult<String> {
    state.engine.prepare_session_message(&from, &to, &text).map_err(err)
}

/// Messages agents asked to send to sessions they chose, waiting for the person: (sending session, message)
#[tauri::command]
fn mail_asks(state: State<'_, AppState>) -> Vec<(String, plyfold_core::mailbox::MailAsk)> {
    state.engine.mail_asks()
}

/// Allow or decline a message an agent asked to send to a session it chose
#[tauri::command]
fn answer_mail_ask(state: State<'_, AppState>, session: String, ask: String, allow: bool) -> CmdResult<()> {
    state.engine.answer_mail_ask(&session, &ask, allow).map_err(err)
}

/// Messages from other sessions that are waiting for their recipient: (recipient session, message)
#[tauri::command]
fn waiting_mail(state: State<'_, AppState>) -> Vec<(String, plyfold_core::mailbox::PendingMail)> {
    state.engine.waiting_mail()
}

#[tauri::command]
async fn send_mail_now(state: State<'_, AppState>, session: String, mail: String) -> CmdResult<()> {
    state.engine.send_mail_now(&session, &mail).await.map_err(err)
}

#[tauri::command]
fn drop_mail(state: State<'_, AppState>, session: String, mail: String) -> CmdResult<()> {
    state.engine.drop_mail(&session, &mail).map_err(err)
}

#[tauri::command]
async fn cancel(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.cancel(&id).await.map_err(err)
}

#[tauri::command]
fn workflows(state: State<'_, AppState>, session: String) -> CmdResult<Vec<plyfold_store::WorkflowRecord>> {
    state.engine.workflows(&session).map_err(err)
}

#[tauri::command]
fn workflow_script(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    state.engine.workflow(&id).map(|w| w.script).map_err(err)
}

/// Reads session events: off the main thread
#[tauri::command]
async fn workflow_activity(state: State<'_, AppState>, id: String) -> CmdResult<std::collections::HashMap<String, plyfold_store::ToolActivity>> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.workflow_activity(&id).map_err(err)).await.map_err(err)?
}

#[tauri::command]
fn notify(app: tauri::AppHandle, notice: notifications::Notice) {
    notifications::post(&app, notice);
}

#[tauri::command]
async fn approve_workflow(state: State<'_, AppState>, id: String, access: Option<plyfold_store::Access>) -> CmdResult<()> {
    state.engine.approve_workflow(&id, access).map_err(err)
}

#[tauri::command]
async fn deny_workflow(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.deny_workflow(&id).await.map_err(err)
}

#[tauri::command]
async fn answer_workflow(state: State<'_, AppState>, id: String, answer: serde_json::Value) -> CmdResult<()> {
    // It saves the workflow: not on the main thread
    blocking(&state, move |e| e.answer_workflow(&id, answer)).await
}

#[tauri::command]
async fn stop_workflow(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.stop_workflow(&id).await.map_err(err)
}

#[tauri::command]
async fn cancel_subagent(state: State<'_, AppState>, id: String, subagent_id: String) -> CmdResult<()> {
    state.engine.cancel_subagent(&id, &subagent_id).await.map_err(err)
}

#[tauri::command]
async fn answer_form(state: State<'_, AppState>, id: String, form_id: String, answer: plyfold_core::FormAnswer) -> CmdResult<()> {
    state.engine.answer_form(&id, &form_id, answer).await.map_err(err)
}

#[tauri::command]
async fn respond_permission(state: State<'_, AppState>, id: String, permission_id: String, option_id: Option<String>) -> CmdResult<()> {
    state.engine.respond_permission(&id, &permission_id, option_id.as_deref()).await.map_err(err)
}

#[tauri::command]
async fn set_by_category(state: State<'_, AppState>, id: String, category: Category, value: String) -> CmdResult<()> {
    state.engine.set_by_category(&id, category, &value).await.map_err(err)
}

#[tauri::command]
fn get_approval_mode(state: State<'_, AppState>, id: String) -> ApprovalMode {
    state.engine.approval_mode(&id)
}

#[tauri::command]
async fn set_approval_mode(state: State<'_, AppState>, id: String, mode: ApprovalMode) -> CmdResult<()> {
    state.engine.set_approval_mode(&id, mode).await.map_err(err)
}

#[tauri::command]
fn session_info(state: State<'_, AppState>, id: String) -> Option<SessionInfo> {
    state.engine.session_info(&id)
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum DiffScope {
    Working,
    Session,
    Branch { target: String },
    Turn { before: String, after: String },
}

static DIFFS: LazyLock<single_flight::SingleFlight<Diff>> = LazyLock::new(single_flight::SingleFlight::new);
static DIFF_STATS: LazyLock<single_flight::SingleFlight<plyfold_worktree::DiffStats>> = LazyLock::new(single_flight::SingleFlight::new);
static DIFF_SNAPSHOTS: LazyLock<single_flight::SingleFlight<(String, Diff)>> = LazyLock::new(single_flight::SingleFlight::new);

#[tauri::command]
async fn session_diff(
    state: State<'_, AppState>,
    id: String,
    scope: Option<DiffScope>,
    options: Option<plyfold_worktree::DiffOptions>,
    generation: Option<String>,
) -> CmdResult<Diff> {
    let options = options.unwrap_or_default();
    let generation = generation.unwrap_or_default();
    let view = match scope {
        Some(DiffScope::Branch { target }) => plyfold_core::DiffView::Branch(target),
        Some(DiffScope::Working) => plyfold_core::DiffView::Working,
        Some(DiffScope::Session) => plyfold_core::DiffView::Session,
        Some(DiffScope::Turn { before, after }) => plyfold_core::DiffView::Turn { before, after },
        None => plyfold_core::DiffView::All,
    };
    let key = format!("{id}\0{view:?}\0{}\0{generation}", options.ignore_whitespace);
    DIFFS.run(key, || blocking(&state, move |e| e.view_diff(&id, view, options))).await
}

#[tauri::command]
async fn session_diff_stats(state: State<'_, AppState>, id: String, working_only: bool, generation: Option<String>) -> CmdResult<plyfold_worktree::DiffStats> {
    let generation = generation.unwrap_or_default();
    DIFF_STATS.run(format!("{id}\0{working_only}\0{generation}"), || blocking(&state, move |e| e.diff_stats(&id, working_only))).await
}

#[tauri::command]
async fn candidate_diff_snapshot(state: State<'_, AppState>, id: String, generation: Option<String>) -> CmdResult<(String, Diff)> {
    DIFF_SNAPSHOTS.run(format!("{id}\0{}", generation.unwrap_or_default()), || blocking(&state, move |e| e.candidate_diff_snapshot(&id))).await
}

#[tauri::command]
async fn diff_branches(state: State<'_, AppState>, id: String) -> CmdResult<(Option<String>, Vec<plyfold_worktree::history::Branch>)> {
    blocking(&state, move |e| e.diff_branches(&id)).await
}

/// Completion for the repository picker (dirs.rs)
/// An image file as a data: URL, for thumbnails and previews of attached images that were added by path
/// (dropped or picked). Only common image types, up to 20 MB
#[tauri::command]
async fn read_image(path: String) -> CmdResult<String> {
    use base64::Engine as _;
    let p = std::path::PathBuf::from(expand_home(&path));
    let ext = p.extension().and_then(|e| e.to_str()).map(str::to_ascii_lowercase).unwrap_or_default();
    if !matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp") {
        return Err(plyfold_i18n::tr!(
            "画像ではありません",
            "Not an image",
            "不是图片",
            "No es una imagen",
            "Não é uma imagem",
            "Ce n'est pas une image",
            "이미지 파일이 아닙니다",
            "Это не изображение"
        ));
    }
    // The name alone says nothing (a link named .png may point at any file): the bytes must be an image, and the
    // type shown is theirs. Base64-encode on the blocking pool as well for large images.
    tauri::async_runtime::spawn_blocking(move || {
        let Some((bytes, mime)) = plyfold_core::attach::read_image_file(&p, 20 * 1024 * 1024).map_err(err)? else {
            return Err(plyfold_i18n::tr!(
                "画像として読めません（画像でないか、20 MB を超えています）",
                "Cannot be read as an image (not an image, or over 20 MB)",
                "无法作为图片读取（不是图片，或超过 20 MB）",
                "No se puede leer como imagen (no es una imagen o supera los 20 MB)",
                "Não é possível ler como imagem (não é uma imagem ou excede 20 MB)",
                "Impossible de lire comme image (ce n'est pas une image ou la taille dépasse 20 MB)", "이미지로 읽을 수 없습니다. (이미지가 아니거나, 크기가 20MB를 초과하는 경우입니다.)", "Необходимо читать данный текст, а не представлять его в виде изображения (если изображение не является изображением, или размер файла превышает 20 МБ)."
            ));
        };
        Ok(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
    })
    .await
    .map_err(err)?
}

/// A text file's contents for the touched-files pane: the first MiB, or nothing for a binary file
#[derive(serde::Serialize)]
struct TextFile {
    /// None for a binary file (a NUL byte, or not UTF-8)
    text: Option<String>,
    size: u64,
    /// Only the first MiB was read
    truncated: bool,
}

#[tauri::command]
async fn read_text_file(path: String) -> CmdResult<TextFile> {
    use std::io::Read as _;
    const LIMIT: u64 = 1024 * 1024;
    let p = std::path::PathBuf::from(expand_home(&path));
    tauri::async_runtime::spawn_blocking(move || {
        let size = std::fs::metadata(&p).map_err(err)?.len();
        let cap = usize::try_from(size.min(LIMIT)).unwrap_or(0);
        let mut bytes = Vec::with_capacity(cap);
        std::fs::File::open(&p).map_err(err)?.take(LIMIT).read_to_end(&mut bytes).map_err(err)?;
        let truncated = size > LIMIT;
        // A cut may split a multi-byte character at the end
        let text = if bytes.contains(&0) {
            None
        } else {
            match String::from_utf8(bytes) {
                Ok(t) => Some(t),
                Err(e) if truncated && e.utf8_error().error_len().is_none() => {
                    let valid = e.utf8_error().valid_up_to();
                    let mut b = e.into_bytes();
                    b.truncate(valid);
                    String::from_utf8(b).ok()
                }
                Err(_) => None,
            }
        };
        Ok(TextFile { text, size, truncated })
    })
    .await
    .map_err(err)?
}

/// A repository Plyfold knows, with its settings (Settings → Repositories)
#[derive(serde::Serialize)]
struct RepoEntry {
    path: String,
    settings: plyfold_core::repos::RepoSettings,
}

/// Whether a folder is inside a git repository (a folder that is not one has no worktree, Git view, review or comparison)
#[tauri::command]
async fn folder_is_git(path: String) -> bool {
    // `~/…` as the folder picker lists it
    let path = std::path::PathBuf::from(expand_home(&path));
    tauri::async_runtime::spawn_blocking(move || plyfold_worktree::repo_root(&path).is_ok()).await.unwrap_or(false)
}

/// Make a folder that is not yet a repository one (`git init` and an empty first commit)
#[tauri::command]
async fn init_git(path: String) -> CmdResult<()> {
    let path = std::path::PathBuf::from(expand_home(&path));
    tauri::async_runtime::spawn_blocking(move || plyfold_worktree::init(&path)).await.map_err(|e| e.to_string())?.map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_repos(state: State<'_, AppState>) -> CmdResult<Vec<RepoEntry>> {
    blocking(&state, |e| {
        let repos = e.known_repos()?;
        Ok(repos.into_iter().map(|path| RepoEntry { settings: e.repo_settings(&path), path }).collect())
    })
    .await
}

#[tauri::command]
fn list_tasks(state: State<'_, AppState>) -> Vec<tasks::Task> {
    tasks::load(&state.data_dir)
}

#[tauri::command]
fn save_tasks(state: State<'_, AppState>, tasks: Vec<tasks::Task>) -> CmdResult<()> {
    tasks::save(&state.data_dir, &tasks)
}

/// Rename a repository's group in the sidebar ("" goes back to the folder's name)
#[tauri::command]
fn rename_repo(state: State<'_, AppState>, path: String, name: String) -> CmdResult<()> {
    let name = name.trim();
    if name.chars().count() > 80 {
        return Err(plyfold_i18n::tr!(
            "名前が長すぎます（80 文字まで）",
            "The name is too long (80 characters max)",
            "名称太长（最多 80 个字符）",
            "El nombre es demasiado largo (máximo 80 caracteres)",
            "O nome é muito longo (máximo de 80 caracteres)",
            "Le nom est trop long (80 caractères maximum)",
            "이름은 80자까지 입력할 수 있습니다",
            "Имя не может быть длиннее 80 символов"
        ));
    }
    let mut settings = state.engine.repo_settings(&path);
    settings.name = name.to_string();
    state.engine.set_repo_settings(&path, settings).map_err(err)
}

#[tauri::command]
fn save_repo_settings(state: State<'_, AppState>, path: String, settings: plyfold_core::repos::RepoSettings) -> CmdResult<()> {
    state.engine.set_repo_settings(&path, settings).map_err(err)
}

/// Open one file in the editor chosen in Settings (or the system's app for it)
#[tauri::command]
fn open_file_in_editor(state: State<'_, AppState>, path: String) -> CmdResult<String> {
    let editor = state.settings.read().unwrap().editor.clone();
    let p = std::path::PathBuf::from(expand_home(&path));
    if !p.exists() {
        return Err(plyfold_i18n::tr!(
            "ファイルが見つかりません",
            "File not found",
            "找不到文件",
            "Archivo no encontrado",
            "Arquivo não encontrado",
            "Fichier introuvable",
            "파일을 찾을 수 없습니다",
            "Файл не найден"
        ));
    }
    plyfold_worktree::ops::open_path_in_editor(&p, &editor).map_err(err)
}

/// Files for @-mentions in the composer (files.rs). `root` is the session's worktree or repository
#[tauri::command]
async fn search_files(root: Option<String>, query: String, exact: bool) -> Vec<files::FileHit> {
    static INDEX: std::sync::LazyLock<files::FileIndex> = std::sync::LazyLock::new(files::FileIndex::default);
    tauri::async_runtime::spawn_blocking(move || {
        let root = root.as_deref().map(expand_home).map(PathBuf::from);
        let path = PathBuf::from(expand_home(&query));
        let complete = exact || query.contains('/') || cfg!(windows) && query.contains('\\');
        if !query.is_empty() {
            let hits = files::path_candidates(root.as_deref(), &path, &query, complete, 50);
            if exact || !hits.is_empty() {
                return hits;
            }
        }
        match root {
            Some(root) if root.is_dir() => INDEX.search(&root, &query, 50),
            _ => Vec::new(),
        }
    })
    .await
    .unwrap_or_default()
}

/// The folders git tracks directly inside `rel` (relative to `root`, "" for the top), for the touched-files tree.
/// Ignored folders (node_modules, target…) never show; a folder that is not a repository lists nothing
#[tauri::command]
async fn tracked_dirs(root: String, rel: String) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || {
        let rel = rel.trim_matches('/').to_string();
        if rel.split('/').any(|part| part == "..") {
            return Vec::new();
        }
        let mut cmd = plyfold_worktree::git_command();
        cmd.arg("-C").arg(&root).args(["ls-tree", "-d", "--name-only", "-z", "HEAD"]);
        if !rel.is_empty() {
            cmd.arg("--").arg(format!("{rel}/"));
        }
        let Ok(out) = cmd.output() else { return Vec::new() };
        if !out.status.success() {
            return Vec::new();
        }
        String::from_utf8_lossy(&out.stdout).split('\0').filter(|p| !p.is_empty()).filter_map(|p| p.rsplit('/').next().map(str::to_string)).collect()
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
async fn complete_dirs(input: String) -> Vec<dirs::DirCandidate> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default());
        dirs::complete(&input, &home)
    })
    .await
    .unwrap_or_default()
}

fn expand_home(p: &str) -> String {
    match p.strip_prefix("~/") {
        Some(rest) => std::env::var("HOME").or_else(|_| std::env::var("USERPROFILE")).map_or_else(|_| p.to_owned(), |home| format!("{home}/{rest}")),
        None => p.to_string(),
    }
}

/// During development, use the mock agent in the workspace's target directory. A release build never swaps in a
/// program found next to it or named by an environment variable
fn resolve_mock_agent(config: &mut Config) {
    if !cfg!(debug_assertions) {
        return;
    }
    let Some(mock) = config.agents.get_mut("mock") else { return };
    if mock.command != "plyfold-mock-agent" {
        return;
    }
    let candidates = [
        std::env::var("PLYFOLD_MOCK_AGENT").ok().map(PathBuf::from),
        std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.join("plyfold-mock-agent"))),
    ];
    if let Some(found) = candidates.into_iter().flatten().find(|p| p.exists()) {
        mock.command = found.display().to_string();
    }
}

#[derive(Serialize)]
struct ProfileDetail {
    form: ProfileForm,
    supported: Vec<AuthKind>,
    /// Environment variable that carries the key
    key_var: Option<String>,
    /// Keychain account name
    key_account: Option<String>,
    key_set: bool,
    /// Last 4 characters of the saved key (to tell keys apart; the full key never reaches the UI)
    key_tail: Option<String>,
    /// Other profiles that use the same key
    shared_with: Vec<String>,
    /// Environment variable overridden to give the profile its own config directory
    config_dir_env: Option<String>,
}

#[tauri::command]
async fn profile_detail(state: State<'_, AppState>, name: String) -> CmdResult<ProfileDetail> {
    let (supported, mut form, mcp_defs, account, shared_with, config_dir_env) = {
        let cfg = state.config.read().unwrap();
        let def = cfg.profiles.get(&name).ok_or_else(|| {
            plyfold_i18n::tr!(
                "プロファイル '{name}' はありません",
                "Profile '{name}' not found",
                "配置 '{name}' 不存在",
                "No se encontró el perfil '{name}'",
                "Perfil '{name}' não encontrado",
                "Profil '{name}' introuvable",
                "프로필 ‘{name}’을 찾을 수 없습니다",
                "Профиль «{name}» не найден"
            )
        })?;
        let form = edit::describe(&name, def);
        let mcp_defs = def.mcp.clone();
        let account = edit::key_account(&name, def);
        let shared_with = match &account {
            Some((_, a)) => {
                cfg.profiles.iter().filter(|(n, d)| **n != name && edit::key_account(n, d).is_some_and(|(_, b)| &b == a)).map(|(n, _)| n.clone()).collect()
            }
            None => Vec::new(),
        };
        let supported = edit::supported_auth(&def.agent);
        let config_dir_env = cfg.agents.get(&def.agent).and_then(|a| a.config_dir_env.clone());
        (supported, form, mcp_defs, account, shared_with, config_dir_env)
    };
    let secrets = state.secrets.clone();
    let account_lookup = account.as_ref().map(|(_, a)| a.clone());
    let scope = McpScope::Profile(name);
    let (value, hydrated_mcp) = tauri::async_runtime::spawn_blocking(move || {
        let value = account_lookup.and_then(|a| secrets.get(&a).ok());
        let mcp = mcp_defs.iter().map(|s| edit::mcp_form_with_secrets(s, &scope, secrets.as_ref())).collect();
        (value, mcp)
    })
    .await
    .map_err(err)?;
    form.mcp = hydrated_mcp;
    Ok(ProfileDetail {
        supported,
        key_var: account.as_ref().map(|(v, _)| v.clone()),
        key_account: account.as_ref().map(|(_, a)| a.clone()),
        key_set: value.is_some(),
        key_tail: value.map(|v| v.chars().rev().take(4).collect::<Vec<_>>().into_iter().rev().collect()),
        shared_with,
        config_dir_env,
        form,
    })
}

/// Save. If the name differs from `original`, rename the profile (and move its keychain entry)
#[tauri::command]
async fn save_profile(state: State<'_, AppState>, form: ProfileForm, original: Option<String>) -> CmdResult<()> {
    let (def, old_account, old_mcp) = {
        let cfg = state.config.read().unwrap();
        let renaming = original.as_deref().is_some_and(|o| o != form.name);
        if original.is_none() || renaming {
            edit::validate_name(&form.name, &cfg).map_err(err)?;
            if cfg.profiles.contains_key(&form.name) {
                return Err(plyfold_i18n::tr!(
                    "'{}' という名前のプロファイルはもうあります",
                    "A profile named '{}' already exists",
                    "名为 '{}' 的配置已存在",
                    "Ya existe un perfil llamado '{}'",
                    "Já existe um perfil chamado '{}'",
                    "Un profil nommé '{}' existe déjà",
                    "‘{0}’이라는 프로필이 이미 존재합니다",
                    "Профиль с названием '{0}' уже существует",
                    form.name
                ));
            }
        }
        if !cfg.agents.contains_key(&form.agent) {
            return Err(plyfold_i18n::tr!(
                "エージェント '{}' はありません",
                "Agent '{}' not found",
                "代理 '{}' 不存在",
                "No se encontró el agente '{}'",
                "Agente '{}' não encontrado",
                "Agent '{}' introuvable",
                "에이전트 ‘{}’을 찾을 수 없습니다",
                "Агент «{}» не найден",
                form.agent
            ));
        }
        let existing = original.as_ref().and_then(|o| cfg.profiles.get(o));
        let def = edit::to_def(&form, existing).map_err(err)?;
        // A fallback is another profile of the same agent with a key billed by use; moving between subscriptions when
        // one hits its limit is the kind of use providers' terms forbid
        if let Some(to) = &def.fallback
            && !cfg.profiles.get(to).is_some_and(|p| p.agent == def.agent && p.uses_key())
        {
            return Err(plyfold_i18n::tr!(
                "切り替え先には、同じエージェントで API キーかカスタムプロバイダーを使うプロファイルだけを選べます（CLI のログインのまま使うプロファイルは選べません）",
                "The fallback must be a profile of the same agent that uses an API key or a custom provider (not one that uses the CLI's own sign-in)",
                "切换目标只能是同一代理中使用 API 密钥或自定义提供商的配置（不能选择沿用 CLI 登录的配置）",
                "El perfil alternativo debe pertenecer al mismo agente y usar una clave API o un proveedor personalizado (no uno que use el inicio de sesión propio del CLI)",
                "O perfil alternativo deve ser do mesmo agente e usar uma chave API ou um provedor personalizado (não um que use o login próprio do CLI)",
                "Le profil de secours doit appartenir au même agent et utiliser une clé API ou un fournisseur personnalisé (et non la connexion propre au CLI)",
                "백그라운드는 API 키를 사용하거나 커스텀 프로바이더를 사용하는 동일한 에이전트의 프로필여야 합니다. (CLI 자체의 로그인 방식을 사용하는 것은 아닙니다.)",
                "В качестве альтернативы должно использоваться профиль того же агента, который работает с API-ключом или пользовательским провайдером (а не с встроенным в CLI способом входа)."
            ));
        }
        let old_account = original.as_ref().zip(existing).and_then(|(o, d)| edit::key_account(o, d));
        let old_mcp = existing.map(|d| d.mcp.clone()).unwrap_or_default();
        (def, old_account, old_mcp)
    };
    let secrets = state.secrets.clone();
    let config_path = state.config_path.clone();
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<()> {
        let old_scope = McpScope::Profile(original.clone().unwrap_or_else(|| form.name.clone()));
        let new_scope = McpScope::Profile(form.name.clone());
        edit::sync_mcp_secrets(&old_scope, &new_scope, &old_mcp, &form.mcp, secrets.as_ref()).map_err(err)?;
        // On rename, move this profile's own key to the account under the new name
        if let (Some(orig), Some((_, old))) = (original.as_ref(), old_account.as_ref())
            && orig != &form.name
            && let Some((_, new)) = edit::key_account(&form.name, &def)
            && new != *old
            && let Ok(v) = secrets.get(old)
        {
            secrets.set(&new, &v).map_err(err)?;
            let _ = secrets.delete(old);
        }
        edit::save_profile(&config_path, &form.name, &def, original.as_deref()).map_err(err)
    })
    .await
    .map_err(err)??;
    state.reload()
}

#[tauri::command]
fn save_daily_limit(state: State<'_, AppState>, name: String, limit: DailyLimit) -> CmdResult<()> {
    let cfg = state.config.read().unwrap();
    if !cfg.agents.contains_key(&name) && !cfg.profiles.contains_key(&name) {
        return Err(plyfold_i18n::tr!(
            "プロファイル '{name}' はありません",
            "Profile '{name}' not found",
            "配置 '{name}' 不存在",
            "No se encontró el perfil '{name}'",
            "Perfil '{name}' não encontrado",
            "Profil '{name}' introuvable",
            "프로필 ‘{name}’을 찾을 수 없습니다",
            "Профиль «{name}» не найден"
        ));
    }
    drop(cfg);
    edit::set_daily_limit(&state.config_path, &name, &limit).map_err(err)?;
    state.reload()
}

/// MCP servers passed to every profile, as forms for the settings screen
#[tauri::command]
async fn shared_mcp(state: State<'_, AppState>) -> CmdResult<Vec<edit::McpForm>> {
    let defs = state.config.read().unwrap().mcp.clone();
    let secrets = state.secrets.clone();
    tauri::async_runtime::spawn_blocking(move || defs.iter().map(|s| edit::mcp_form_with_secrets(s, &McpScope::Shared, secrets.as_ref())).collect())
        .await
        .map_err(err)
}

#[tauri::command]
async fn save_shared_mcp(state: State<'_, AppState>, servers: Vec<edit::McpForm>) -> CmdResult<()> {
    let new_servers = edit::mcp_servers(&servers).map_err(err)?;
    let old_servers = state.config.read().unwrap().mcp.clone();
    let secrets = state.secrets.clone();
    let config_path = state.config_path.clone();
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<()> {
        edit::sync_mcp_secrets(&McpScope::Shared, &McpScope::Shared, &old_servers, &servers, secrets.as_ref()).map_err(err)?;
        edit::set_shared_mcp(&config_path, &new_servers).map_err(err)
    })
    .await
    .map_err(err)??;
    state.reload()
}

/// Save a key to the keychain (the value is never logged or returned to the UI)
#[tauri::command]
async fn set_profile_key(state: State<'_, AppState>, name: String, value: String) -> CmdResult<()> {
    let value = value.trim().to_string();
    if value.is_empty() {
        return Err(plyfold_i18n::tr!(
            "キーが空です",
            "The key is empty",
            "密钥为空",
            "La clave está vacía",
            "A chave está vazia",
            "La clé est vide",
            "키가 비어 있습니다",
            "Ключ пуст"
        ));
    }
    let account = {
        let cfg = state.config.read().unwrap();
        let def = cfg.profiles.get(&name).ok_or_else(|| {
            plyfold_i18n::tr!(
                "プロファイル '{name}' はありません",
                "Profile '{name}' not found",
                "配置 '{name}' 不存在",
                "No se encontró el perfil '{name}'",
                "Perfil '{name}' não encontrado",
                "Profil '{name}' introuvable",
                "프로필 ‘{name}’을 찾을 수 없습니다",
                "Профиль «{name}» не найден"
            )
        })?;
        let (_, account) = edit::key_account(&name, def).ok_or_else(|| {
            plyfold_i18n::tr!(
                "このプロファイルはキーを使いません",
                "This profile does not use a key",
                "此配置不使用密钥",
                "Este perfil no usa una clave",
                "Este perfil não usa uma chave",
                "Ce profil n'utilise pas de clé",
                "이 프로필은 키를 사용하지 않습니다",
                "Этот профиль не использует ключ"
            )
        })?;
        account
    };
    let secrets = state.secrets.clone();
    tauri::async_runtime::spawn_blocking(move || secrets.set(&account, &value).map_err(err)).await.map_err(err)?
}

/// Delete. Also removes this profile's own key and MCP secrets from the keychain (shared keys are kept)
#[tauri::command]
async fn delete_profile(state: State<'_, AppState>, name: String) -> CmdResult<()> {
    let (own, old_mcp) = {
        let cfg = state.config.read().unwrap();
        let def = cfg.profiles.get(&name).ok_or_else(|| {
            plyfold_i18n::tr!(
                "プロファイル '{name}' はありません",
                "Profile '{name}' not found",
                "配置 '{name}' 不存在",
                "No se encontró el perfil '{name}'",
                "Perfil '{name}' não encontrado",
                "Profil '{name}' introuvable",
                "프로필 ‘{name}’을 찾을 수 없습니다",
                "Профиль «{name}» не найден"
            )
        })?;
        (edit::key_account(&name, def).filter(|(var, a)| *a == format!("{name}/{var}")), def.mcp.clone())
    };
    let secrets = state.secrets.clone();
    let config_path = state.config_path.clone();
    tauri::async_runtime::spawn_blocking(move || -> CmdResult<()> {
        edit::remove_profile(&config_path, &name).map_err(err)?;
        if let Some((_, a)) = own {
            let _ = secrets.delete(&a);
        }
        edit::delete_mcp_secrets(&McpScope::Profile(name), &old_mcp, secrets.as_ref());
        Ok(())
    })
    .await
    .map_err(err)??;
    state.reload()
}

#[tauri::command]
async fn worktree_status(state: State<'_, AppState>, id: String) -> CmdResult<plyfold_worktree::WtStatus> {
    blocking(&state, move |e| e.worktree_status(&id)).await
}

#[tauri::command]
async fn commit_session(state: State<'_, AppState>, id: String, message: String, paths: Option<Vec<String>>) -> CmdResult<String> {
    blocking(&state, move |e| e.commit_paths(&id, &message, paths.as_deref())).await
}

#[derive(Serialize)]
struct MergeResult {
    target: String,
    /// The worktree was cleaned up according to the settings
    cleaned: bool,
    history_error: Option<String>,
    cleanup_error: Option<String>,
}

#[tauri::command]
async fn merge_session(state: State<'_, AppState>, id: String, comparison: Option<plyfold_store::ComparisonRecord>) -> CmdResult<MergeResult> {
    if let Some(record) = &comparison {
        let session = state.engine.store().get_session(&id).map_err(err)?;
        if record.taken_session.as_deref() != Some(id.as_str()) || session.run_group.as_deref() != Some(record.run_group.as_str()) {
            return Err(plyfold_i18n::tr!(
                "採用するセッションが比較の記録と一致しません",
                "The selected session does not match the comparison record",
                "所选会话与比较记录不匹配",
                "La sesión seleccionada no coincide con el registro de comparación",
                "A sessão selecionada não corresponde ao registro de comparação",
                "La session sélectionnée ne correspond pas à l'enregistrement de comparaison",
                "선택된 세션이 비교 기록과 일치하지 않습니다",
                "Выбранный сеанс не соответствует записям для сравнения"
            ));
        }
    }
    // Plugins' before_merge hooks may stop it
    let target = state.engine.merge_checked(&id).await.map_err(err)?;
    // Snapshot supplied by Compare before committing or cleaning up the candidate's worktree.
    let history_error = comparison.as_ref().and_then(|record| state.engine.store().save_comparison(record).err()).map(err);
    if let Some(record) = &comparison {
        state.engine.compare_ended(record);
    }
    let cleanup = state.settings.read().unwrap().cleanup_after_merge;
    let mut cleanup_error = None;
    let cleaned = if cleanup {
        match state.engine.cleanup_worktree(&id).await {
            Ok(cleaned) => cleaned,
            Err(e) => {
                let message = plyfold_i18n::tr!(
                    "{target} にはマージしましたが、後片付けに失敗しました: {e}",
                    "Merged into {target}, but cleanup failed: {e}",
                    "已合并到 {target}，但清理失败：{e}",
                    "Se fusionó en {target}, pero falló la limpieza: {e}",
                    "Mesclado em {target}, mas a limpeza falhou: {e}",
                    "Fusionné dans {target}, mais le nettoyage a échoué : {e}",
                    "{target}과 병합되었지만, 정리 작업이 실패했습니다: {e}",
                    "Слияние прошла успешно в {target}, но процедура очистки не удалась: {e}"
                );
                if comparison.is_none() {
                    return Err(message);
                }
                cleanup_error = Some(message);
                false
            }
        }
    } else {
        false
    };
    Ok(MergeResult { target, cleaned, history_error, cleanup_error })
}

/// Run synchronous Git, network, and storage work on the blocking pool.
async fn blocking<T: Send + 'static>(
    state: &AppState,
    f: impl FnOnce(&plyfold_core::Engine) -> Result<T, plyfold_core::CoreError> + Send + 'static,
) -> CmdResult<T> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || f(&engine)).await.map_err(err)?.map_err(err)
}

#[tauri::command]
async fn git_info(state: State<'_, AppState>, id: String, original: Option<bool>) -> CmdResult<plyfold_worktree::remote::GitInfo> {
    blocking(&state, move |e| if original == Some(true) { e.git_original_info(&id) } else { e.git_info(&id) }).await
}

#[tauri::command]
async fn git_history(state: State<'_, AppState>, id: String) -> CmdResult<plyfold_worktree::history::History> {
    blocking(&state, move |e| e.git_history(&id)).await
}

#[tauri::command]
async fn git_checkout(state: State<'_, AppState>, id: String, target: plyfold_worktree::history::Checkout) -> CmdResult<()> {
    blocking(&state, move |e| e.git_checkout(&id, target)).await
}

#[tauri::command]
async fn git_fetch(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    blocking(&state, move |e| e.git_fetch(&id)).await
}

#[tauri::command]
async fn git_push(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    blocking(&state, move |e| e.git_push(&id)).await
}

#[tauri::command]
async fn git_pull(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    blocking(&state, move |e| e.git_pull(&id)).await
}

#[tauri::command]
async fn pull_request(state: State<'_, AppState>, id: String) -> CmdResult<Option<plyfold_worktree::remote::PullRequest>> {
    blocking(&state, move |e| e.pull_request(&id)).await
}

#[tauri::command]
async fn create_pr(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    // Plugins' pr_create hooks may set the title and body
    state.engine.create_pr_checked(&id).await.map_err(err)
}

/// What plugins' branch_status hooks say about the session's branch
#[tauri::command]
async fn branch_status(state: State<'_, AppState>, id: String, fresh: bool) -> CmdResult<Vec<plyfold_core::hooks::BranchStatus>> {
    Ok(state.engine.branch_status(&id, fresh).await)
}

/// Ask a plugin's source for its items, to start a session from one (schema 5)
#[tauri::command]
async fn source_items(
    state: State<'_, AppState>,
    dir: String,
    repo: Option<String>,
    source: String,
    query: String,
) -> CmdResult<Vec<plyfold_core::plugins::SourceItem>> {
    state.engine.source_items(&dir, repo.as_deref(), &source, &query).await.map_err(err)
}

/// Open a link from the conversation in the default browser (opening it in the WebView would navigate the app away).
/// Only http / https / mailto are allowed
#[tauri::command]
fn open_url(url: String) -> CmdResult<()> {
    let ok = ["http://", "https://", "mailto:"].iter().any(|p| url.starts_with(p));
    if !ok || url.chars().any(char::is_control) {
        return Err(plyfold_i18n::tr!(
            "このリンクは開けません",
            "This link cannot be opened",
            "无法打开此链接",
            "No se puede abrir este enlace",
            "Não é possível abrir este link",
            "Impossible d'ouvrir ce lien",
            "이 링크는 열리지 않습니다",
            "Этот ссылок нельзя открыть"
        ));
    }
    platform::open(&url).map_err(err)?;
    Ok(())
}

/// Reveal a file the agent touched in Finder (only if it exists)
#[tauri::command]
fn reveal_file(path: String) -> CmdResult<()> {
    let p = std::path::Path::new(&path);
    if !p.is_absolute() || !p.exists() {
        return Err(plyfold_i18n::tr!(
            "ファイルが見つかりません",
            "File not found",
            "找不到文件",
            "Archivo no encontrado",
            "Arquivo não encontrado",
            "Fichier introuvable",
            "파일을 찾을 수 없습니다",
            "Файл не найден"
        ));
    }
    platform::reveal(p).map_err(err)
}

#[tauri::command]
fn open_in_editor(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    let editor = state.settings.read().unwrap().editor.clone();
    state.engine.open_in_editor(&id, &editor).map_err(err)
}

#[tauri::command]
async fn discard_session_changes(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    blocking(&state, move |e| e.discard(&id)).await
}

/// Rename a session
#[tauri::command]
fn rename_session(state: State<'_, AppState>, id: String, title: String) -> CmdResult<()> {
    let title = title.trim();
    if title.is_empty() {
        return Err(plyfold_i18n::tr!(
            "名前が空です",
            "The name is empty",
            "名称为空",
            "El nombre está vacío",
            "O nome está vazio",
            "Le nom est vide",
            "이름이 비어 있습니다",
            "Имя не указано"
        ));
    }
    state.engine.store().rename_by_user(&id, title).map_err(err)?;
    if let Some(runtime) = &state.artifact {
        runtime.sync_session_renamed(&id, title);
    }
    Ok(())
}

/// What a profile's agent offers now (models, efforts, modes, commands), without starting a session the user sees
#[tauri::command]
async fn profile_options(state: State<'_, AppState>, name: String) -> CmdResult<SessionInfo> {
    state.engine.profile_options(&name).await.map_err(err)
}

#[tauri::command]
async fn check_profile(state: State<'_, AppState>, name: String) -> CmdResult<plyfold_core::check::CheckResult> {
    Ok(state.engine.check_profile(&name).await)
}

/// Where sessions are kept. A development build (npm run tauri dev) uses its own folder inside the state directory,
/// so running it beside the installed app never mixes their sessions; profiles and settings stay shared.
/// PLYFOLD_DATA_DIR overrides both
fn data_dir(state_dir: &std::path::Path) -> PathBuf {
    if let Some(d) = std::env::var_os("PLYFOLD_DATA_DIR").filter(|d| !d.is_empty()) {
        return PathBuf::from(d);
    }
    if cfg!(debug_assertions) { state_dir.join("dev") } else { state_dir.to_path_buf() }
}

/// Extract a coalescable streaming text chunk (`agent_message_chunk` / `agent_thought_chunk`),
/// returning `(session_id, optional_subagent_id, kind, text)`.
fn extract_text_chunk(event: &plyfold_core::EngineEvent) -> Option<(&str, Option<&str>, &'static str, &str)> {
    let (session_id, subagent_id, update) = match event {
        plyfold_core::EngineEvent::Update { session_id, update } => (session_id.as_str(), None, update),
        plyfold_core::EngineEvent::SubagentUpdate { session_id, subagent_id, update } => (session_id.as_str(), Some(subagent_id.as_str()), update),
        _ => return None,
    };
    let kind = match update.get("sessionUpdate").and_then(|v| v.as_str())? {
        "agent_message_chunk" => "agent_message_chunk",
        "agent_thought_chunk" => "agent_thought_chunk",
        _ => return None,
    };
    let content = update.get("content")?;
    if content.get("type").and_then(|v| v.as_str()) != Some("text") {
        return None;
    }
    let text = content.get("text").and_then(|v| v.as_str())?;
    Some((session_id, subagent_id, kind, text))
}

fn event_session_id(event: &plyfold_core::EngineEvent) -> &str {
    use plyfold_core::EngineEvent as E;
    match event {
        E::SessionCreated { session } | E::WorkspaceChanged { session } => &session.id,
        E::Workflow { workflow } => &workflow.session_id,
        E::Status { session_id, .. }
        | E::Update { session_id, .. }
        | E::SubagentUpdated { session_id, .. }
        | E::SubagentUpdate { session_id, .. }
        | E::PermissionRequested { session_id, .. }
        | E::PermissionResolved { session_id, .. }
        | E::FormRequested { session_id, .. }
        | E::FormResolved { session_id, .. }
        | E::TurnEnded { session_id, .. }
        | E::Notice { session_id, .. }
        | E::Info { session_id, .. }
        | E::LiveTurn { session_id, .. }
        | E::Renamed { session_id, .. }
        | E::ResumeScheduled { session_id, .. }
        | E::MailWaiting { session_id, .. }
        | E::MailResolved { session_id, .. }
        | E::MailAsk { session_id, .. }
        | E::MailAskResolved { session_id, .. }
        | E::PluginNotify { session_id, .. }
        | E::ApprovalMode { session_id, .. } => session_id,
    }
}

type PendingChunk = (String, Option<String>, &'static str, String);

fn emit_coalesced_chunk(handle: &tauri::AppHandle, session_id: String, subagent_id: Option<String>, kind: &'static str, text: String) {
    let update = serde_json::json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } });
    let event = match subagent_id {
        Some(subagent_id) => plyfold_core::EngineEvent::SubagentUpdate { session_id, subagent_id, update },
        None => plyfold_core::EngineEvent::Update { session_id, update },
    };
    let _ = handle.emit_to("main", ENGINE_EVENT, &event);
}

fn flush_stream_chunks(handle: &tauri::AppHandle, pending: &mut Vec<PendingChunk>, session_id: &str, subagent_id: Option<&str>) {
    let mut i = 0;
    while i < pending.len() {
        if pending[i].0 == session_id && pending[i].1.as_deref() == subagent_id {
            let (sid, sub, kind, text) = pending.remove(i);
            emit_coalesced_chunk(handle, sid, sub, kind, text);
        } else {
            i += 1;
        }
    }
}

fn flush_session_chunks(handle: &tauri::AppHandle, pending: &mut Vec<PendingChunk>, session_id: &str) {
    let mut i = 0;
    while i < pending.len() {
        if pending[i].0 == session_id {
            let (sid, sub, kind, text) = pending.remove(i);
            emit_coalesced_chunk(handle, sid, sub, kind, text);
        } else {
            i += 1;
        }
    }
}

fn flush_all_chunks(handle: &tauri::AppHandle, pending: &mut Vec<PendingChunk>) {
    for (sid, sub, kind, text) in pending.drain(..) {
        emit_coalesced_chunk(handle, sid, sub, kind, text);
    }
}

pub fn run() {
    // The manual test launcher supplies a separate state directory and uses only mock profiles.
    let test_dir = if cfg!(debug_assertions) { std::env::var_os("PLYFOLD_TEST_STATE_DIR").filter(|dir| !dir.is_empty()).map(PathBuf::from) } else { None };
    let mut context = tauri::generate_context!();
    if test_dir.is_some() {
        for window in &mut context.config_mut().app.windows {
            window.title = "Plyfold — Test".into();
            window.incognito = true;
        }
    }
    let builder = tauri::Builder::default();
    #[cfg(target_os = "macos")]
    let builder = builder.menu(menu::with_tab_shortcuts).on_menu_event(menu::handle_tab_shortcut);
    // Windows and Linux start a second process to open a file; hand its package to the running window instead. Not in
    // debug builds or the test launcher, which run beside the installed app
    #[cfg(not(target_os = "macos"))]
    let builder = if cfg!(debug_assertions) || test_dir.is_some() {
        builder
    } else {
        builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            opened_packages(app, argv.into_iter().skip(1).map(PathBuf::from));
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
        }))
    };
    builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .setup(move |app| {
            #[cfg(target_os = "macos")]
            quit::hook_terminate(app.handle());
            notifications::setup(app.handle());
            let secrets: Arc<dyn SecretStore> =
                if test_dir.is_some() { Arc::new(MemoryStore::default()) } else { Arc::new(KeychainStore::new(KEYCHAIN_SERVICE)) };
            let state_dir = test_dir.unwrap_or_else(default_state_dir);
            let config_path = state_dir.join("config.toml");
            let data_dir = data_dir(&state_dir);
            let mut config = Config::load(&config_path)?;
            resolve_mock_agent(&mut config);
            let settings = load_settings(&state_dir.join("settings.json"));
            let shared_config = Arc::new(RwLock::new(config.clone()));
            let engine = Engine::open(EngineOptions {
                state_dir: state_dir.clone(),
                data_dir: Some(data_dir.clone()),
                config: config.clone(),
                secrets: secrets.clone(),
                stall_after: Duration::from_secs(settings.stall_seconds),
            })?;
            engine.set_provisioner(Arc::new(registry::Provisioner {
                state_dir: state_dir.clone(),
                config_path: config_path.clone(),
                shared: shared_config.clone(),
            }));
            engine.set_resume_after_limit(settings.resume_after_limit);
            engine.set_suspend_after(suspend_after(&settings));
            engine.set_ask_session_messages(settings.ask_session_messages);
            tauri::async_runtime::spawn(engine.clone().suspend_idle_sessions());
            engine.enable_forms();
            engine.enable_background_tasks();
            engine.enable_subagents();
            if let Err(error) = std::env::current_exe().and_then(|exe| tauri::async_runtime::block_on(engine.enable_session_mailbox(exe))) {
                eprintln!("Session mailbox could not start: {error}");
            }
            let artifact = open_artifact::Runtime::find(app, &data_dir);
            if let Some(runtime) = &artifact {
                engine.enable_artifact_mcp(runtime.mcp());
                runtime.start_bridge(engine.clone(), app.handle().clone());
            }

            // Forward engine events to the main UI webview (never child browser webviews) and keep Open Artifact's
            // session registry in sync. Coalesce high-frequency streaming text chunks over a ~16ms frame window.
            let mut rx = engine.subscribe();
            let handle = app.handle().clone();
            let artifact_events = artifact.clone();
            let engine_events = engine.clone();
            tauri::async_runtime::spawn(async move {
                const COALESCE_WINDOW: Duration = Duration::from_millis(16);
                const MAX_COALESCED_BYTES: usize = 64 * 1024;
                let mut pending: Vec<PendingChunk> = Vec::new();
                let mut flush_deadline: Option<tokio::time::Instant> = None;
                loop {
                    let received = if let Some(deadline) = flush_deadline {
                        match tokio::time::timeout_at(deadline, rx.recv()).await {
                            Ok(res) => res,
                            Err(_) => {
                                flush_all_chunks(&handle, &mut pending);
                                flush_deadline = None;
                                continue;
                            }
                        }
                    } else {
                        rx.recv().await
                    };
                    match received {
                        Ok(event) => {
                            if let Some(runtime) = &artifact_events {
                                runtime.on_engine_event(&event, &engine_events);
                            }
                            if let Some((sid, sub_id, kind, text)) = extract_text_chunk(&event) {
                                if let Some(entry) = pending.iter_mut().find(|(s, sub, _, _)| s == sid && sub.as_deref() == sub_id) {
                                    if entry.2 == kind {
                                        entry.3.push_str(text);
                                        if entry.3.len() >= MAX_COALESCED_BYTES {
                                            let sid_owned = sid.to_string();
                                            let sub_owned = sub_id.map(str::to_string);
                                            flush_stream_chunks(&handle, &mut pending, &sid_owned, sub_owned.as_deref());
                                            if pending.is_empty() {
                                                flush_deadline = None;
                                            }
                                        }
                                        continue;
                                    }
                                    // Kind switched within the same stream (e.g., thought -> agent): preserve order
                                    let sid_owned = sid.to_string();
                                    let sub_owned = sub_id.map(str::to_string);
                                    flush_stream_chunks(&handle, &mut pending, &sid_owned, sub_owned.as_deref());
                                }
                                pending.push((sid.to_string(), sub_id.map(str::to_string), kind, text.to_string()));
                                if flush_deadline.is_none() {
                                    flush_deadline = Some(tokio::time::Instant::now() + COALESCE_WINDOW);
                                }
                            } else {
                                if !pending.is_empty() {
                                    if let plyfold_core::EngineEvent::SubagentUpdate { session_id, subagent_id, .. } = &event {
                                        flush_stream_chunks(&handle, &mut pending, session_id, Some(subagent_id.as_str()));
                                    } else {
                                        flush_session_chunks(&handle, &mut pending, event_session_id(&event));
                                    }
                                    if pending.is_empty() {
                                        flush_deadline = None;
                                    }
                                }
                                let _ = handle.emit_to("main", ENGINE_EVENT, &event);
                            }
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(_) => {
                            flush_all_chunks(&handle, &mut pending);
                            break;
                        }
                    }
                }
            });

            app.manage(AppState {
                engine,
                artifact,
                terminals: terminal::Terminals::default(),
                shells: shell::Shells::default(),
                data_dir,
                config: shared_config,
                config_path,
                secrets,
                state_dir,
                settings: RwLock::new(settings),
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            quit::quit_answered,
            quit::quit_now,
            notify,
            browser::browser_open,
            browser::browser_bounds,
            browser::browser_show,
            browser::browser_navigate,
            browser::browser_reload,
            browser::browser_history,
            browser::browser_close,
            open_artifact::open_artifact_view,
            open_artifact::open_artifact_library,
            terminal::start_terminal,
            terminal::write_terminal,
            terminal::resize_terminal,
            terminal::stop_terminal,
            shell::start_shell,
            shell::stop_shell,
            list_profiles,
            profile_quota,
            list_plugins,
            approve_plugin,
            set_plugin_hooks,
            set_plugin_secret,
            plugin_secrets_set,
            plugin_commands,
            expand_plugin_command,
            open_plugins_folder,
            take_opened_packages,
            preview_plugin_package,
            install_plugin_package,
            discard_plugin_package,
            list_providers,
            provider_models,
            list_sessions,
            session_history,
            transcript_pages,
            prompt_image,
            save_transcript_pages,
            usage_summary,
            complete_dirs,
            tracked_dirs,
            search_files,
            read_image,
            read_text_file,
            trash_session,
            restore_session,
            set_run_group,
            arrange_session,
            empty_trash,
            list_repos,
            folder_is_git,
            init_git,
            list_tasks,
            scheduled_resumes,
            resume_now,
            cancel_resume,
            set_reviewer,
            review_now,
            hand_over,
            shared_mcp,
            save_shared_mcp,
            save_tasks,
            rename_repo,
            save_repo_settings,
            open_file_in_editor,
            open_url,
            reveal_file,
            start_session,
            reopen_session,
            change_folder,
            fork_session,
            start_chat,
            open_side_chat,
            close_side_chat,
            list_cli_sessions,
            compare_verdict,
            compare_summary,
            comparison_selection,
            combine_comparison,
            compare_candidates,
            preview_combine,
            comparison_review,
            candidate_evidence,
            comparison_revision,
            save_candidate_checks,
            check_report,
            record_comparison,
            comparison_history,
            set_comparison_reason,
            delete_comparison,
            registry_agents,
            add_registry_agent,
            remove_registry_agent,
            adopt_cli_session,
            close_session,
            delete_session,
            prompt,
            steer_prompt,
            prepare_session_message,
            waiting_mail,
            mail_asks,
            answer_mail_ask,
            send_mail_now,
            drop_mail,
            cancel,
            cancel_subagent,
            workflows,
            workflow_script,
            workflow_activity,
            approve_workflow,
            deny_workflow,
            answer_workflow,
            stop_workflow,
            answer_form,
            respond_permission,
            set_by_category,
            get_approval_mode,
            set_approval_mode,
            session_info,
            session_diff,
            session_diff_stats,
            candidate_diff_snapshot,
            diff_branches,
            profile_detail,
            save_profile,
            save_daily_limit,
            set_profile_key,
            delete_profile,
            check_profile,
            profile_options,
            rename_session,
            worktree_status,
            commit_session,
            merge_session,
            discard_session_changes,
            create_pr,
            branch_status,
            source_items,
            git_info,
            git_history,
            git_checkout,
            git_fetch,
            git_push,
            git_pull,
            pull_request,
            open_in_editor,
            get_settings,
            save_settings,
            app_info,
            reveal_path,
            set_ui_lang,
        ])
        .build(context)
        .expect("failed to start Plyfold")
        .run(|app, event| match event {
            // Quitting (Cmd+Q, the menu, or closing the window): ask the window first, which confirms when sessions
            // are still working. Plyfold's own exit (code set) goes through
            tauri::RunEvent::ExitRequested { api, code: None, .. } => {
                if quit::ask(app) {
                    api.prevent_exit();
                }
            }
            tauri::RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { api, .. }, .. } if label == "main" => {
                if quit::ask(app) {
                    api.prevent_close();
                }
            }
            // Launched to open a package (Windows and Linux pass it as an argument)
            tauri::RunEvent::Ready => opened_packages(app, std::env::args_os().skip(1).map(PathBuf::from)),
            // A package double-clicked in Finder, whether or not the app was running
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Opened { urls } => opened_packages(app, urls.into_iter().filter_map(|u| u.to_file_path().ok())),
            _ => {}
        });
}
