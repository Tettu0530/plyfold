//! Settings → General and Info: the app settings file and what the app reports about itself

use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::State;

#[cfg(target_os = "macos")]
use crate::menu;
use crate::{AppState, CmdResult, err, platform, window_theme};

/// App settings (<state_dir>/settings.json). Profiles live in config.toml
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct AppSettings {
    /// "auto" / "zed" / "cursor" / "code" / "finder"
    pub(crate) editor: String,
    /// After merging into main, stop the agent and delete the worktree and branch
    pub(crate) cleanup_after_merge: bool,
    /// Treat the agent as unresponsive if nothing arrives for this long during a turn
    pub(crate) stall_seconds: u64,
    /// Start new sessions in a worktree
    pub(crate) worktree_default: bool,
    /// Send key in the composer: "enter" (Enter sends, Shift+Enter inserts a newline) / "cmd_enter" (⌘Enter sends, Enter inserts a newline)
    pub(crate) send_key: String,
    /// Add messages to a running turn when the agent supports it
    pub(crate) steer_while_working: bool,
    /// UI language: "auto" (the system language) / "ja" / "en" / "zh" / "es" / "pt" / "fr" / "ko" / "ru"
    pub(crate) language: String,
    /// Sidebar density: "comfortable" (two lines per session) / "compact" (one line)
    pub(crate) sidebar_density: String,
    /// Notify when a turn finishes in a session you are not looking at
    pub(crate) notify_turn_end: bool,
    /// Notify when an agent asks for permission in a session you are not looking at
    pub(crate) notify_permission: bool,
    /// Notify when a workflow finishes or fails
    pub(crate) notify_workflow: bool,
    /// Notify when a delegated session finishes its turn
    pub(crate) notify_delegate: bool,
    /// Notify when a session stops at a usage limit
    pub(crate) notify_limit: bool,
    /// Notify when a session stalls
    pub(crate) notify_stalled: bool,
    /// Changed keyboard shortcuts: action → combo ("cmd+shift+k"; "" unbinds). Defaults live in the UI (lib/keymap.ts)
    pub(crate) keybindings: std::collections::BTreeMap<String, String>,
    /// Color theme: "system" (Light or Dark, as the OS is set), one of window_theme.rs, or a plugin's
    /// (`plugin:<plugin>/<theme>`)
    pub(crate) theme: String,
    /// Size of the whole UI in percent (webview zoom)
    pub(crate) ui_scale: u32,
    /// Show the agent's thinking expanded instead of collapsed
    pub(crate) thoughts_expanded: bool,
    /// Reopen the sessions that were in panes when the app quit
    pub(crate) restore_panes: bool,
    /// Profile for new sessions: "" uses the one used last
    pub(crate) default_profile: String,
    /// Permission mode a new coding session starts in, when the agent has it ("" = the agent's own default)
    pub(crate) default_mode: String,
    /// Name of the sidebar group for everyday conversations ("" = the default)
    pub(crate) chat_group_name: String,
    /// How sessions are ordered inside a sidebar group: "recent" (latest activity first) / "manual" (placed by hand)
    pub(crate) sidebar_sort: String,
    /// Leave suspended sessions out of the sidebar (pinned ones and those open in a pane stay)
    pub(crate) sidebar_hide_suspended: bool,
    /// The sidebar groups in the order the user placed them (repository paths; groups not listed follow by recent activity)
    pub(crate) sidebar_group_order: Vec<String>,
    /// Show the bar along the bottom of the window (usage limits, inbox, notifications); off puts them in the title bar
    pub(crate) status_bar: bool,
    /// Maximum number of profiles whose balance appears in the status bar (or the title bar)
    pub(crate) quota_summary_count: u32,
    /// Which limit window that balance shows: "five_hour" / "week" / "lower" (whichever has less left) / "both"
    pub(crate) quota_summary_window: String,
    /// How many queued tasks may run at once
    pub(crate) max_parallel: u32,
    /// How many verification commands may run at once across comparisons
    pub(crate) max_parallel_checks: u32,
    /// Send a prompt that hit a usage limit again, with the same key, when the limit lifts
    pub(crate) resume_after_limit: bool,
    /// Claude Code hands work to Plyfold sessions (delegate) instead of its own subagents, so the turn stays free
    pub(crate) subagents_via_plyfold: bool,
    /// Stop the agent of a session idle this many minutes to free memory (0: never); the next prompt reopens it
    pub(crate) suspend_after_minutes: u32,
    /// Where session companion tools open: "subpanel" / "hybrid" / "legacy"
    pub(crate) panel_mode: String,
    /// How a Markdown file opens in the file view: "preview" / "edit" (rich editor) / "source" (plain text)
    pub(crate) markdown_mode: String,
    /// Plyfold Remote: let paired phones view the sessions
    pub(crate) remote: bool,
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
            theme: "dark".into(),
            ui_scale: 100,
            thoughts_expanded: false,
            restore_panes: true,
            default_profile: String::new(),
            default_mode: String::new(),
            chat_group_name: String::new(),
            sidebar_sort: "recent".into(),
            sidebar_hide_suspended: false,
            sidebar_group_order: Vec::new(),
            status_bar: true,
            quota_summary_count: 2,
            quota_summary_window: "lower".into(),
            max_parallel: 2,
            max_parallel_checks: 2,
            resume_after_limit: true,
            subagents_via_plyfold: true,
            suspend_after_minutes: 15,
            panel_mode: "hybrid".into(),
            markdown_mode: "preview".into(),
            remote: false,
        }
    }
}

/// How long a session may sit idle before its agent is stopped (None: never)
pub(crate) fn suspend_after(settings: &AppSettings) -> Option<Duration> {
    (settings.suspend_after_minutes > 0).then(|| Duration::from_secs(u64::from(settings.suspend_after_minutes) * 60))
}

pub(crate) fn load_settings(path: &std::path::Path) -> AppSettings {
    std::fs::read_to_string(path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

#[derive(Serialize)]
pub(crate) struct SettingsView {
    settings: AppSettings,
    config_path: String,
    state_dir: String,
}

#[tauri::command]
pub(crate) fn get_settings(state: State<'_, AppState>) -> SettingsView {
    SettingsView {
        settings: state.settings.read().unwrap().clone(),
        config_path: state.config_path.display().to_string(),
        state_dir: state.state_dir.display().to_string(),
    }
}

#[derive(Serialize)]
pub(crate) struct AgentLaunch {
    id: String,
    /// The command line that starts the agent's ACP server
    command: String,
}

#[derive(Serialize)]
pub(crate) struct AppInfo {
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
pub(crate) fn app_info(state: State<'_, AppState>) -> AppInfo {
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

/// Switch the language of engine messages (errors, notices) to match the UI language
#[tauri::command]
pub(crate) fn set_ui_lang(app: tauri::AppHandle, lang: String) {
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
pub(crate) fn save_settings(window: tauri::WebviewWindow, state: State<'_, AppState>, settings: AppSettings) -> CmdResult<()> {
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
    if !window_theme::is_known(&settings.theme)
        || settings.default_profile.len() > 128
        || settings.default_mode.len() > 64
        || settings.chat_group_name.chars().count() > 80
        || !(1..=8).contains(&settings.quota_summary_count)
        || !matches!(settings.quota_summary_window.as_str(), "five_hour" | "week" | "lower" | "both")
        || !(1..=99).contains(&settings.max_parallel)
        || !(1..=99).contains(&settings.max_parallel_checks)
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
    state.engine.set_subagents_via_plyfold(settings.subagents_via_plyfold);
    state.engine.set_suspend_after(suspend_after(&settings));
    state.remote.set_enabled(settings.remote);
    let theme = settings.theme.clone();
    let before = std::mem::replace(&mut *state.settings.write().unwrap(), settings).theme;
    if before != theme {
        window_theme::apply(&window, &theme, state.engine.plugin_theme(&theme));
    }
    Ok(())
}

/// Color the window again after the plugins changed, when its theme is a plugin's
#[tauri::command]
pub(crate) async fn refresh_window_theme(state: State<'_, AppState>, window: tauri::WebviewWindow) -> CmdResult<()> {
    let theme = state.settings.read().unwrap().theme.clone();
    if theme.starts_with("plugin:") {
        let name = theme.clone();
        let plugin = crate::blocking(&state, move |e| Ok(e.plugin_theme(&name))).await?;
        window_theme::apply(&window, &theme, plugin);
    }
    Ok(())
}

/// Reveal the config file (or the data folder if it does not exist) in Finder / File Explorer
#[tauri::command]
pub(crate) fn reveal_path(state: State<'_, AppState>, which: String) -> CmdResult<()> {
    match which.as_str() {
        "config" if state.config_path.exists() => platform::reveal(&state.config_path),
        _ => platform::open(&state.state_dir.display().to_string()),
    }
    .map_err(err)
}
