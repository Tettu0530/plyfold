//! Settings → General and Info: the app settings file and what the app reports about itself

use std::time::Duration;

use plyfold_core::plugins::valid_name;
use serde::{Deserialize, Serialize};

use crate::{CmdResult, Host, err, platform};

/// App settings (<state_dir>/settings.json). Profiles live in config.toml
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct AppSettings {
    /// "auto" / "zed" / "cursor" / "code" / "finder"
    pub editor: String,
    /// After merging into main, stop the agent and delete the worktree and branch
    pub(crate) cleanup_after_merge: bool,
    /// Treat the agent as unresponsive if nothing arrives for this long during a turn. 0: never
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
    /// Notify when the checks of a session's pull request end, or it gets a review
    pub(crate) notify_pr: bool,
    /// Changed keyboard shortcuts: action → combo ("cmd+shift+k"; "" unbinds). Defaults live in the UI (lib/keymap.ts)
    pub(crate) keybindings: std::collections::BTreeMap<String, String>,
    /// Color theme: "system" (Light or Dark, as the OS is set), one of THEMES, or a plugin's
    /// (`plugin:<plugin>/<theme>`)
    pub theme: String,
    /// Size of the whole UI in percent (webview zoom)
    pub(crate) ui_scale: u32,
    /// Show the agent's thinking expanded instead of collapsed
    pub(crate) thoughts_expanded: bool,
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
    /// The sidebar groups the user put out of sight (the same names as in the order)
    pub(crate) sidebar_hidden_groups: Vec<String>,
    /// Which limit window that balance shows: "five_hour" / "week" / "lower" (whichever has less left) / "both"
    pub(crate) quota_summary_window: String,
    /// How many queued tasks, and how many verification commands of comparisons, may run at once
    pub(crate) max_parallel: u32,
    /// Send a prompt that hit a usage limit again, with the same key, when the limit lifts
    pub(crate) resume_after_limit: bool,
    /// Claude Code hands work to Plyfold sessions (delegate) instead of its own subagents, so the turn stays free
    pub(crate) subagents_via_plyfold: bool,
    /// Stop the agent of a session idle this many minutes to free memory (0: never); the next prompt reopens it
    pub(crate) suspend_after_minutes: u32,
    /// The longest time Claude Code may give one command, in hours
    pub(crate) command_hours: u32,
    /// How a Markdown file opens in the file view: "preview" / "edit" (rich editor) / "source" (plain text)
    pub(crate) markdown_mode: String,
    /// Plyfold Remote: let paired phones view the sessions
    pub(crate) remote: bool,
    /// The folder repositories are cloned into from a GitHub link, by owner ("" = ~/Plyfold)
    pub(crate) clone_dir: String,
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
            notify_pr: true,
            keybindings: Default::default(),
            theme: "dark".into(),
            ui_scale: 100,
            thoughts_expanded: false,
            default_profile: String::new(),
            default_mode: String::new(),
            chat_group_name: String::new(),
            sidebar_sort: "recent".into(),
            sidebar_hide_suspended: false,
            sidebar_group_order: Vec::new(),
            sidebar_hidden_groups: Vec::new(),
            quota_summary_window: "lower".into(),
            max_parallel: 2,
            resume_after_limit: true,
            subagents_via_plyfold: true,
            suspend_after_minutes: 15,
            command_hours: 24,
            markdown_mode: "preview".into(),
            remote: false,
            clone_dir: String::new(),
        }
    }
}

/// The app's own themes (apps/desktop/src/themes.css)
pub const THEMES: [&str; 11] = ["dark", "black", "midnight", "espresso", "neon", "retro", "lagoon", "light", "paper", "bubblegum", "citrus"];
/// Light or Dark, as the OS is set
pub const SYSTEM_THEME: &str = "system";

/// A theme of this app, or the name of a plugin's (`plugin:<plugin>/<theme>`), which may have been removed since
fn is_theme(name: &str) -> bool {
    let plugin = name.strip_prefix("plugin:").and_then(|n| n.split_once('/'));
    name == SYSTEM_THEME || THEMES.contains(&name) || plugin.is_some_and(|(p, t)| valid_name(p) && valid_name(t))
}

/// The longest no-response timeout the settings screen offers (9999 minutes)
const MAX_STALL_SECONDS: u64 = 9999 * 60;

/// How long a session may sit idle before its agent is stopped (None: never)
pub(crate) fn suspend_after(settings: &AppSettings) -> Option<Duration> {
    (settings.suspend_after_minutes > 0).then(|| Duration::from_secs(u64::from(settings.suspend_after_minutes) * 60))
}

/// Claude Code stops a command after two hours at most by itself (ten minutes outside the background)
const OWN_COMMAND_HOURS: u32 = 2;

/// The longest time a command may be given (None: leave it to Claude Code)
pub(crate) fn command_limit(settings: &AppSettings) -> Option<Duration> {
    (settings.command_hours > OWN_COMMAND_HOURS).then(|| Duration::from_secs(u64::from(settings.command_hours) * 3600))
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

pub(crate) fn get_settings(state: &Host) -> CmdResult<SettingsView> {
    Ok(SettingsView {
        settings: state.settings.read().unwrap().clone(),
        config_path: state.config_path.display().to_string(),
        state_dir: state.state_dir.display().to_string(),
    })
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
}

/// For Settings → Info
pub(crate) fn app_info(state: &Host) -> CmdResult<AppInfo> {
    let (os_name, os) = platform::os_version();
    Ok(AppInfo {
        version: env!("CARGO_PKG_VERSION").into(),
        license: env!("CARGO_PKG_LICENSE").into(),
        repository: env!("CARGO_PKG_REPOSITORY").into(),
        tauri: state.tauri.into(),
        os_name: os_name.into(),
        os,
        arch: std::env::consts::ARCH.into(),
    })
}

/// Empty, or a full path: a relative one would depend on where the app was started
fn valid_clone_dir(dir: &str) -> bool {
    dir.is_empty() || (dir.len() <= 1024 && (dir.starts_with("~/") || std::path::Path::new(dir).is_absolute()))
}

pub(crate) fn save_settings(state: &Host, settings: AppSettings) -> CmdResult<()> {
    if !["auto", "zed", "cursor", "code", "finder"].contains(&settings.editor.as_str()) {
        return Err(plyfold_i18n::tr!(
            "エディター '{}' は選択できません",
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
    if settings.stall_seconds != 0 && !(30..=MAX_STALL_SECONDS).contains(&settings.stall_seconds) {
        return Err(plyfold_i18n::tr!(
            "無応答と判定するまでの時間は、30 秒から 9999 分の範囲で指定してください。0 を指定すると無制限になります",
            "The no-response timeout must be between 30 seconds and 9999 minutes, or 0 for no limit",
            "判定为无响应的时间须在 30 秒到 9999 分钟之间，0 表示不限制",
            "El tiempo de espera sin respuesta debe estar entre 30 segundos y 9999 minutos, o ser 0 para no tener límite",
            "O tempo limite sem resposta deve estar entre 30 segundos e 9999 minutos, ou ser 0 para não ter limite",
            "Le délai d'inactivité doit être compris entre 30 secondes et 9999 minutes, ou être 0 pour aucune limite",
            "응답 대기 제한은 30초에서 9999분 사이여야 하며, 0이면 제한이 없습니다",
            "Время ожидания должно быть от 30 секунд до 9999 минут, 0 — без ограничения"
        ));
    }
    if !(80..=150).contains(&settings.ui_scale) {
        return Err(plyfold_i18n::tr!(
            "表示倍率は 80% から 150% の範囲で指定してください",
            "The display size must be between 80% and 150%",
            "显示大小须在 80% 到 150% 之间",
            "El tamaño de visualización debe estar entre 80% y 150%",
            "O tamanho da exibição deve estar entre 80% e 150%",
            "La taille d'affichage doit être comprise entre 80% et 150%",
            "표시 크기는 80%에서 150% 사이여야 합니다",
            "Масштаб должен быть от 80% до 150%"
        ));
    }
    if !is_theme(&settings.theme)
        || settings.default_profile.len() > 128
        || settings.default_mode.len() > 64
        || settings.chat_group_name.chars().count() > 80
        || !matches!(settings.quota_summary_window.as_str(), "five_hour" | "week" | "lower" | "both")
        || !(1..=99).contains(&settings.max_parallel)
        || settings.suspend_after_minutes > 24 * 60
        || !(OWN_COMMAND_HOURS..=24 * 7).contains(&settings.command_hours)
        || !valid_clone_dir(&settings.clone_dir)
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
    state.engine.set_command_limit(command_limit(&settings));
    state.remote.set_enabled(settings.remote);
    let theme = settings.theme.clone();
    let before = std::mem::replace(&mut *state.settings.write().unwrap(), settings).theme;
    if before != theme {
        state.window.theme_changed(&theme, state.engine.plugin_theme(&theme));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commands_may_run_for_a_day_unless_set_to_claude_codes_own_limit() {
        let mut settings = AppSettings::default();
        assert_eq!(command_limit(&settings), Some(Duration::from_secs(24 * 3600)));
        settings.command_hours = 2;
        assert_eq!(command_limit(&settings), None);
    }

    #[test]
    fn a_theme_is_the_apps_own_or_named_after_a_plugin() {
        assert!(is_theme("system") && is_theme("paper") && !is_theme("solar"));
        assert!(is_theme("plugin:colors/dusk") && !is_theme("plugin:colors") && !is_theme("plugin:../x/dusk"));
    }
}
