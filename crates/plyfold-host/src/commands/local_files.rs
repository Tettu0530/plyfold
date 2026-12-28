//! Files on this machine: images and text to show, searches and path completion

use std::path::PathBuf;

use crate::{CmdResult, Host, blocking, dirs, dispatch::Reply, err, expand_home, files};

/// An image file as a data: URL, for thumbnails and previews of attached images that were added by path
/// (dropped or picked). Only common image types, up to 20 MB
pub(crate) async fn read_image(_: &Host, path: String) -> CmdResult<String> {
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
    tokio::task::spawn_blocking(move || {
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
    /// Hash of the bytes read (see `plyfold_worktree::edit`): a save is refused when the file no longer has it
    hash: String,
}

pub(crate) async fn read_text_file(_: &Host, path: String) -> CmdResult<TextFile> {
    use std::io::Read as _;
    const LIMIT: u64 = 1024 * 1024;
    let p = std::path::PathBuf::from(expand_home(&path));
    tokio::task::spawn_blocking(move || {
        let size = std::fs::metadata(&p).map_err(err)?.len();
        let cap = usize::try_from(size.min(LIMIT)).unwrap_or(0);
        let mut bytes = Vec::with_capacity(cap);
        std::fs::File::open(&p).map_err(err)?.take(LIMIT).read_to_end(&mut bytes).map_err(err)?;
        let truncated = size > LIMIT;
        let hash = plyfold_worktree::edit::content_hash(&bytes);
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
        Ok(TextFile { text, size, truncated, hash })
    })
    .await
    .map_err(err)?
}

/// The hash of a file's contents now (None when it cannot be read): an open editor asks every second to notice outside
/// changes
pub(crate) async fn file_hash(_: &Host, path: String) -> CmdResult<Option<String>> {
    let p = std::path::PathBuf::from(expand_home(&path));
    Ok(tokio::task::spawn_blocking(move || plyfold_worktree::edit::file_hash(&p)).await.ok().flatten())
}

/// Save a text file edited in a session's file view. Only inside that session's working folder (its worktree, or its
/// repository), and only when the file still has the hash it was read with
pub(crate) async fn write_text_file(
    state: &Host,
    session_id: String,
    path: String,
    text: String,
    expected_hash: String,
) -> CmdResult<plyfold_worktree::edit::WriteOutcome> {
    let session = state.engine.store().get_session(&session_id).map_err(err)?;
    let Some(root) = session.worktree_path.or(session.repo_path).map(PathBuf::from) else {
        return Err(plyfold_i18n::tr!(
            "このセッションには作業フォルダーがないため保存できません",
            "This session has no working folder, so the file cannot be saved",
            "此会话没有工作文件夹，无法保存",
            "Esta sesión no tiene carpeta de trabajo, así que no se puede guardar",
            "Esta sessão não tem pasta de trabalho, portanto não é possível salvar",
            "Cette session n'a pas de dossier de travail, l'enregistrement est impossible",
            "이 세션에는 작업 폴더가 없어 저장할 수 없습니다",
            "У этого сеанса нет рабочей папки, поэтому сохранить нельзя"
        ));
    };
    let p = PathBuf::from(expand_home(&path));
    tokio::task::spawn_blocking(move || plyfold_worktree::edit::write_if_unchanged(&root, &p, &text, &expected_hash).map_err(err)).await.map_err(err)?
}

/// The most bytes a file viewer may read at once (PDF, media, SVG): larger files are opened in their own app
const MAX_BYTES: u64 = 256 * 1024 * 1024;

/// A file's bytes, when it is no larger than `max` (and `MAX_BYTES`)
fn read_capped(path: &std::path::Path, max: u64) -> CmdResult<Vec<u8>> {
    use std::io::Read as _;
    let max = max.min(MAX_BYTES);
    let size = std::fs::metadata(path).map_err(err)?.len();
    if size > max {
        let mb = max / (1024 * 1024);
        return Err(plyfold_i18n::tr!(
            "ファイルが大きすぎるため表示できません（上限 {} MB）",
            "This file is too large to show (limit {} MB)",
            "文件过大，无法显示（上限 {} MB）",
            "El archivo es demasiado grande para mostrarlo (límite {} MB)",
            "O arquivo é grande demais para ser exibido (limite {} MB)",
            "Le fichier est trop volumineux pour être affiché (limite {} Mo)",
            "파일이 너무 커서 표시할 수 없습니다 (최대 {0}MB)",
            "Файл слишком большой для просмотра (не более {0} МБ)",
            mb
        ));
    }
    let mut bytes = Vec::with_capacity(usize::try_from(size).unwrap_or(0));
    // The file may grow while it is read: never past the cap
    std::fs::File::open(path).map_err(err)?.take(max).read_to_end(&mut bytes).map_err(err)?;
    Ok(bytes)
}

/// A file's raw bytes for the viewers that need them (PDF, SVG, video, audio), up to `max` bytes. Sent as binary, not
/// JSON, so large files do not pass through a string
pub(crate) async fn read_file_bytes(_: &Host, path: String, max: u64) -> CmdResult<Reply> {
    let p = std::path::PathBuf::from(expand_home(&path));
    let bytes = tokio::task::spawn_blocking(move || read_capped(&p, max)).await.map_err(err)??;
    Ok(Reply::Bytes(bytes))
}

/// Content searches in flight, by the view that asked: a new search from the same view stops the one before it
static SEARCHES: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, std::sync::Arc<std::sync::atomic::AtomicBool>>>> =
    std::sync::LazyLock::new(Default::default);

/// Lines in the files under `root` that match `query` (the file explorer's "Contents" search). `id` names the view
/// searching, so its earlier search is stopped
pub(crate) async fn search_contents(
    _: &Host,
    id: String,
    root: String,
    query: String,
    regex: bool,
    case_sensitive: bool,
) -> CmdResult<plyfold_worktree::search::ContentSearch> {
    use std::sync::atomic::{AtomicBool, Ordering};
    const MAX_MATCHES: usize = 500;
    let cancel = std::sync::Arc::new(AtomicBool::new(false));
    if let Some(prev) = SEARCHES.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(id.clone(), cancel.clone()) {
        prev.store(true, Ordering::Relaxed);
    }
    let flag = cancel.clone();
    let result = tokio::task::spawn_blocking(move || {
        let opts = plyfold_worktree::search::SearchOptions { regex, case_sensitive, max_matches: MAX_MATCHES };
        plyfold_worktree::search::search_contents(std::path::Path::new(&expand_home(&root)), &query, opts, &flag).map_err(err)
    })
    .await
    .map_err(err)?;
    let mut searches = SEARCHES.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    if searches.get(&id).is_some_and(|c| std::sync::Arc::ptr_eq(c, &cancel)) {
        searches.remove(&id);
    }
    result
}

/// Files for @-mentions in the composer (files.rs). `root` is the session's worktree or repository
pub(crate) async fn search_files(state: &Host, root: Option<String>, query: String, exact: bool) -> CmdResult<Vec<files::FileHit>> {
    blocking(state, move |e| {
        let root = root.as_deref().map(expand_home).map(PathBuf::from);
        let path = PathBuf::from(expand_home(&query));
        let complete = exact || query.contains('/') || cfg!(windows) && query.contains('\\');
        if !query.is_empty() {
            let hits = files::path_candidates(root.as_deref(), &path, &query, complete, 50);
            if exact || !hits.is_empty() {
                return Ok(hits);
            }
        }
        match root {
            Some(root) if root.is_dir() => {
                e.check_repo(&root)?;
                Ok(files::INDEX.search(&root, &query, 50))
            }
            _ => Ok(Vec::new()),
        }
    })
    .await
}

/// One folder's entries for the file explorer (`rel` relative to `root`, "" for the top)
pub(crate) async fn list_dir(state: &Host, root: String, rel: String) -> CmdResult<Vec<plyfold_worktree::explore::DirEntry>> {
    blocking(state, move |e| e.list_dir(std::path::Path::new(&root), &rel)).await
}

/// What git thinks of each changed or new file in `root`, for the file explorer's marks
pub(crate) async fn file_states(state: &Host, root: String) -> CmdResult<Vec<plyfold_worktree::explore::FileState>> {
    blocking(state, move |e| e.file_states(std::path::Path::new(&root))).await
}

/// One file's change against the last commit, as a unified patch
pub(crate) async fn file_patch(state: &Host, root: String, rel: String) -> CmdResult<String> {
    blocking(state, move |e| e.file_patch(std::path::Path::new(&root), &rel)).await
}

/// Completion for the repository picker (dirs.rs)
pub(crate) async fn complete_dirs(_: &Host, input: String) -> CmdResult<Vec<dirs::DirCandidate>> {
    let found = tokio::task::spawn_blocking(move || {
        let home = std::path::PathBuf::from(std::env::var("HOME").unwrap_or_default());
        dirs::complete(&input, &home)
    })
    .await;
    Ok(found.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_bytes_only_up_to_the_cap() {
        let dir = std::env::temp_dir().join(format!("plyfold-bytes-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.bin");
        std::fs::write(&f, [1u8, 0, 2, 3]).unwrap();
        assert_eq!(read_capped(&f, 4).unwrap(), [1, 0, 2, 3]);
        assert!(read_capped(&f, 3).is_err());
        assert!(read_capped(&dir.join("missing"), 10).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
