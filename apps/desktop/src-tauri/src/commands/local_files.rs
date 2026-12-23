//! Files on this machine: images and text to show, path completion, and opening files and links outside the app

use std::path::PathBuf;

use tauri::State;

use crate::{AppState, CmdResult, dirs, err, expand_home, files, platform};

/// An image file as a data: URL, for thumbnails and previews of attached images that were added by path
/// (dropped or picked). Only common image types, up to 20 MB
#[tauri::command]
pub(crate) async fn read_image(path: String) -> CmdResult<String> {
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
pub(crate) struct TextFile {
    /// None for a binary file (a NUL byte, or not UTF-8)
    text: Option<String>,
    size: u64,
    /// Only the first MiB was read
    truncated: bool,
}

#[tauri::command]
pub(crate) async fn read_text_file(path: String) -> CmdResult<TextFile> {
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

/// Open one file in the editor chosen in Settings (or the system's app for it)
#[tauri::command]
pub(crate) fn open_file_in_editor(state: State<'_, AppState>, path: String) -> CmdResult<String> {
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
pub(crate) async fn search_files(root: Option<String>, query: String, exact: bool) -> Vec<files::FileHit> {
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

/// One folder's entries for the file explorer (`rel` relative to `root`, "" for the top)
#[tauri::command]
pub(crate) async fn list_dir(root: String, rel: String) -> CmdResult<Vec<plyfold_worktree::explore::DirEntry>> {
    tauri::async_runtime::spawn_blocking(move || plyfold_worktree::explore::list_dir(std::path::Path::new(&root), &rel).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// What git thinks of each changed or new file in `root`, for the file explorer's marks
#[tauri::command]
pub(crate) async fn file_states(root: String) -> Vec<plyfold_worktree::explore::FileState> {
    tauri::async_runtime::spawn_blocking(move || plyfold_worktree::explore::file_states(std::path::Path::new(&root))).await.unwrap_or_default()
}

/// One file's change against the last commit, as a unified patch
#[tauri::command]
pub(crate) async fn file_patch(root: String, rel: String) -> CmdResult<String> {
    tauri::async_runtime::spawn_blocking(move || plyfold_worktree::explore::file_patch(std::path::Path::new(&root), &rel).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

/// Completion for the repository picker (dirs.rs)
#[tauri::command]
pub(crate) async fn complete_dirs(input: String) -> Vec<dirs::DirCandidate> {
    tauri::async_runtime::spawn_blocking(move || {
        let home = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default());
        dirs::complete(&input, &home)
    })
    .await
    .unwrap_or_default()
}

/// Open a link from the conversation in the default browser (opening it in the WebView would navigate the app away).
/// Only http / https / mailto are allowed
#[tauri::command]
pub(crate) fn open_url(url: String) -> CmdResult<()> {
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
