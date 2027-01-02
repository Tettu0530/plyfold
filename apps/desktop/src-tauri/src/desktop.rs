//! Commands that need this computer's desktop: opening and revealing files, notifications, and what surrounds the page.
//! The rest are plyfold-host's

use std::path::PathBuf;
use std::sync::Mutex;

use plyfold_host::expand_home;
use tauri::{AppHandle, Emitter, State, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

#[cfg(target_os = "macos")]
use crate::menu;
use crate::{AppState, CmdResult, err, notifications, platform, window_theme};

#[tauri::command]
pub(crate) fn open_in_editor(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    let editor = state.host.settings.read().unwrap().editor.clone();
    state.host.engine.open_in_editor(&id, &editor).map_err(err)
}

/// Open a file in the system's default app for its type (an Office document, an archive)
#[tauri::command]
pub(crate) fn open_file_default(path: String) -> CmdResult<()> {
    let p = PathBuf::from(expand_home(&path));
    if !p.is_absolute() || !p.is_file() {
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
    platform::open(&p.to_string_lossy()).map_err(err)
}

/// Open one file in the editor chosen in Settings (or the system's app for it)
#[tauri::command]
pub(crate) fn open_file_in_editor(state: State<'_, AppState>, path: String) -> CmdResult<String> {
    let editor = state.host.settings.read().unwrap().editor.clone();
    let p = PathBuf::from(expand_home(&path));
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

/// Save Markdown content to a file chosen by the user in a native Save dialog.
/// Returns `true` if a file was written, or `false` if the user cancelled the dialog.
#[tauri::command]
pub(crate) async fn save_markdown_file(app: AppHandle, suggested_name: String, content: String) -> CmdResult<bool> {
    let name = sanitize_markdown_filename(&suggested_name);
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().set_file_name(&name).add_filter("Markdown", &["md"]).save_file(move |picked| {
        let _ = tx.send(picked);
    });
    let Some(picked) = rx.await.map_err(err)? else {
        return Ok(false);
    };
    let path = picked.into_path().map_err(err)?;
    tokio::fs::write(&path, content.as_bytes()).await.map_err(err)?;
    Ok(true)
}

fn sanitize_markdown_filename(raw: &str) -> String {
    let trimmed = raw.trim();
    let stem = trimmed.rsplit_once('.').filter(|(_, ext)| ext.eq_ignore_ascii_case("md")).map(|(head, _)| head).unwrap_or(trimmed);
    let mut out = String::new();
    let mut len = 0usize;
    let mut prev_dash = false;
    for ch in stem.chars() {
        let invalid = ch.is_control() || matches!(ch, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|');
        if invalid {
            if !prev_dash && !out.is_empty() {
                out.push('-');
                len += 1;
                prev_dash = true;
            }
        } else {
            out.push(ch);
            len += 1;
            prev_dash = false;
        }
        if len >= 80 {
            break;
        }
    }
    let cleaned = out.trim_matches(|c: char| c.is_whitespace() || c == '.' || c == '-');
    if cleaned.is_empty() { "session.md".to_string() } else { format!("{cleaned}.md") }
}

fn is_allowed_external_url(url: &str) -> bool {
    !url.chars().any(char::is_control) && ["http://", "https://", "mailto:"].iter().any(|p| url.get(..p.len()).is_some_and(|head| head.eq_ignore_ascii_case(p)))
}

/// Open a link from the conversation in the default browser (opening it in the WebView would navigate the app away).
/// Only http / https / mailto are allowed
#[tauri::command]
pub(crate) fn open_url(url: String) -> CmdResult<()> {
    if !is_allowed_external_url(&url) {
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
pub(crate) fn reveal_file(path: String) -> CmdResult<()> {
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

/// Open the user's plugin folder, creating it first
#[tauri::command]
pub(crate) fn open_plugins_folder(state: State<'_, AppState>) -> CmdResult<()> {
    let dir = plyfold_core::plugins::user_dir(&state.host.state_dir);
    std::fs::create_dir_all(&dir).map_err(err)?;
    platform::open(&dir.display().to_string()).map_err(err)
}

/// Packages opened from the OS that the window has not shown yet
#[tauri::command]
pub(crate) fn take_opened_packages() -> Vec<String> {
    std::mem::take(&mut *OPENED_PACKAGES.lock().unwrap_or_else(|e| e.into_inner()))
}

#[tauri::command]
pub(crate) fn notify(app: AppHandle, notice: notifications::Notice) {
    notifications::post(&app, notice);
}

/// The number of things waiting on the person (permission requests, questions, workflow requests, errors), shown on
/// the app's icon; 0 clears it
#[tauri::command]
pub(crate) fn set_attention_badge(app: AppHandle, count: u32) {
    notifications::set_badge(&app, count);
}

/// Color the window again after the plugins changed, when its theme is a plugin's
#[tauri::command]
pub(crate) async fn refresh_window_theme(state: State<'_, AppState>, window: WebviewWindow) -> CmdResult<()> {
    let theme = state.host.settings.read().unwrap().theme.clone();
    if theme.starts_with("plugin:") {
        let name = theme.clone();
        let plugin = plyfold_host::blocking(&state.host, move |e| Ok(e.plugin_theme(&name))).await?;
        window_theme::apply(&window, &theme, plugin);
    }
    Ok(())
}

/// Reveal the config file (or the data folder if it does not exist) in Finder / File Explorer
#[tauri::command]
pub(crate) fn reveal_path(state: State<'_, AppState>, which: String) -> CmdResult<()> {
    match which.as_str() {
        "config" if state.host.config_path.exists() => platform::reveal(&state.host.config_path),
        _ => platform::open(&state.host.state_dir.display().to_string()),
    }
    .map_err(err)
}

/// Switch the language of engine messages (errors, notices) to match the UI language
#[tauri::command]
pub(crate) fn set_ui_lang(app: AppHandle, lang: String) {
    plyfold_i18n::set_lang(&lang);
    // The tab menu exists on macOS only
    #[cfg(target_os = "macos")]
    if let Err(error) = menu::refresh_titles(&app) {
        eprintln!("Could not update the tab menu titles: {error}");
    }
    #[cfg(not(target_os = "macos"))]
    let _ = app;
}

/// `.plyfold-plugin` files the OS asked the app to open, until the window takes them
static OPENED_PACKAGES: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// Remember packages handed to the app (a double-click, or the launch arguments) and tell the window
pub(crate) fn opened_packages(app: &AppHandle, paths: impl IntoIterator<Item = PathBuf>) {
    let ext = plyfold_core::plugins::PACKAGE_EXT;
    let found: Vec<String> = paths.into_iter().filter(|p| p.extension().is_some_and(|e| e == ext)).map(|p| p.display().to_string()).collect();
    if found.is_empty() {
        return;
    }
    OPENED_PACKAGES.lock().unwrap_or_else(|e| e.into_inner()).extend(found);
    let _ = app.emit("plugin-package-opened", ());
}

#[cfg(test)]
mod tests {
    use super::{is_allowed_external_url, sanitize_markdown_filename};

    #[test]
    fn allows_http_https_and_mailto_case_insensitively() {
        for url in [
            "http://example.com",
            "https://example.com/path?a=1",
            "mailto:user@example.com",
            "HTTP://EXAMPLE.COM",
            "HTTPS://example.com",
            "Http://example.com",
            "Mailto:user@example.com",
        ] {
            assert!(is_allowed_external_url(url), "expected allowed: {url}");
        }
    }

    #[test]
    fn rejects_other_schemes_multibyte_prefixes_and_control_chars() {
        for url in [
            "",
            "http",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "ftp://example.com",
            "日本語://example.com",
            "https://example.com/\nfoo",
            "https://example.com/\0",
        ] {
            assert!(!is_allowed_external_url(url), "expected rejected: {url}");
        }
    }

    #[test]
    fn sanitizes_markdown_filenames_safely() {
        assert_eq!(sanitize_markdown_filename("Fix login bug"), "Fix login bug.md");
        assert_eq!(sanitize_markdown_filename("notes.md"), "notes.md");
        assert_eq!(sanitize_markdown_filename("NOTES.MD"), "NOTES.md");
        assert_eq!(sanitize_markdown_filename("日本語の会話"), "日本語の会話.md");
        assert_eq!(sanitize_markdown_filename("../../etc/passwd"), "etc-passwd.md");
        assert_eq!(sanitize_markdown_filename("a:b*c?d<e>f|g"), "a-b-c-d-e-f-g.md");
        assert_eq!(sanitize_markdown_filename("   ...---   "), "session.md");
        assert_eq!(sanitize_markdown_filename(""), "session.md");
        assert_eq!(sanitize_markdown_filename("a\nb\0c"), "a-b-c.md");
    }
}
