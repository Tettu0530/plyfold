//! Files the person attaches to an Ultra Workflow, with its goal or when they carry it on. Plyfold keeps a copy of each
//! as it was at that moment, in a folder of the workflow's own: the work happens in other worktrees and may start much
//! later, when the original has changed, or was never committed and so is not there at all. The orchestrator gets them
//! with its prompt, and hands them to tasks by name (`files` of task_start and task_reply). A session gets its own copy
//! where a long prompt to it would go, so it can read it at any access level (see prompt_file).
//!
//! Only the person attaches files: an agent's request has no such field, or it could have Plyfold read for it what it
//! may not read itself.
use std::io::{self, Read as _};
use std::path::{Path, PathBuf};

use base64::Engine as _;
use plyfold_store::{UltraFile, UltraState};

use super::Running;
use crate::{Attachment, Engine};

/// Files in one message
const MAX_FILES: usize = 20;
const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;
const MAX_NAME: usize = 100;

/// Where a workflow's files are kept
pub(crate) fn folder(data_dir: &Path, workflow: &str) -> PathBuf {
    data_dir.join("ultra-files").join(workflow)
}

/// A name that is one plain path component on every system
fn plain_name(name: &str) -> String {
    let clean: String =
        name.chars().map(|c| if c.is_control() || matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*') { '_' } else { c }).collect();
    let clean = clean.trim().trim_end_matches('.');
    if clean.is_empty() { "file".into() } else { clean.into() }
}

/// `name`, shortened if need be and numbered when it is taken (whatever its case: not every file system tells it apart)
fn free_name(name: &str, taken: &[String]) -> String {
    let name = plain_name(name);
    let (stem, ext) = match name.rfind('.') {
        Some(at) if at > 0 && name.len() - at <= 16 => name.split_at(at),
        _ => (name.as_str(), ""),
    };
    let stem: String = stem.chars().take(MAX_NAME).collect();
    let free = |n: &String| !taken.iter().any(|t| t.to_lowercase() == n.to_lowercase());
    std::iter::once(format!("{stem}{ext}")).chain((2..).map(|n| format!("{stem}-{n}{ext}"))).find(free).unwrap_or_default()
}

fn copy_one(dir: &Path, attachment: &Attachment, taken: &[String]) -> Result<UltraFile, String> {
    let too_big = |name: &str| format!("{name} is larger than {} MB, so it cannot be attached.", MAX_FILE_BYTES / (1024 * 1024));
    let write = |name: &str, from: &mut dyn io::Read| -> io::Result<u64> {
        let mut to = std::fs::OpenOptions::new().write(true).create_new(true).open(dir.join(name))?;
        io::copy(from, &mut to)
    };
    match attachment {
        Attachment::Image { data, mime, name } => {
            let mut name = name.clone().unwrap_or_else(|| "image".into());
            if Path::new(&name).extension().is_none() {
                name = format!("{name}.{}", crate::attach::ext_of(mime));
            }
            // Reject clearly oversized base64 before allocating the decoded buffer
            if (data.len() as u64 / 4) * 3 > MAX_FILE_BYTES + 3 {
                return Err(too_big(&name));
            }
            let bytes = base64::engine::general_purpose::STANDARD.decode(data).map_err(|e| format!("A pasted image cannot be read: {e}"))?;
            if bytes.len() as u64 > MAX_FILE_BYTES {
                return Err(too_big(&name));
            }
            let name = free_name(&name, taken);
            let bytes = write(&name, &mut bytes.as_slice()).map_err(|e| format!("Cannot keep a copy of {name}: {e}"))?;
            Ok(UltraFile { name, bytes })
        }
        Attachment::File { path } => {
            let path = Path::new(path);
            let shown = path.file_name().map_or_else(|| path.display().to_string(), |n| n.to_string_lossy().into_owned());
            let cannot = |e: io::Error| format!("Cannot read {shown}: {e}");
            // Before it is opened: a pipe would wait for a writer
            let meta = std::fs::metadata(path).map_err(cannot)?;
            if !meta.is_file() {
                return Err(format!("{shown} is not a file. Attach the files themselves instead of a folder."));
            }
            if meta.len() > MAX_FILE_BYTES {
                return Err(too_big(&shown));
            }
            let file = std::fs::File::open(path).map_err(cannot)?;
            let name = free_name(&shown, taken);
            // It may grow as it is read
            let bytes = write(&name, &mut file.take(MAX_FILE_BYTES + 1)).map_err(|e| format!("Cannot keep a copy of {shown}: {e}"))?;
            if bytes > MAX_FILE_BYTES {
                let _ = std::fs::remove_file(dir.join(&name));
                return Err(too_big(&shown));
            }
            Ok(UltraFile { name, bytes })
        }
    }
}

/// Keep a copy of each attachment in `dir`, under names not in `taken`. All of them, or none. Blocking
pub(super) fn keep(dir: &Path, attachments: &[Attachment], taken: Vec<String>) -> Result<Vec<UltraFile>, String> {
    if attachments.is_empty() {
        return Ok(Vec::new());
    }
    if attachments.len() > MAX_FILES {
        return Err(format!("At most {MAX_FILES} files can be attached at once."));
    }
    crate::mailbox::private_dir(dir).map_err(|e| format!("Cannot keep the attached files: {e}"))?;
    let mut taken = taken;
    let mut kept = Vec::new();
    for attachment in attachments {
        match copy_one(dir, attachment, &taken) {
            Ok(file) => {
                taken.push(file.name.clone());
                kept.push(file);
            }
            Err(e) => {
                drop_kept(dir, &kept);
                return Err(e);
            }
        }
    }
    Ok(kept)
}

/// Take back what [`keep`] copied, when the request came to nothing
pub(super) fn drop_kept(dir: &Path, files: &[UltraFile]) {
    for file in files {
        let _ = std::fs::remove_file(dir.join(&file.name));
    }
}

/// Every file of a workflow: those of its goal, then those of each time it was carried on
pub(super) fn all_names(u: &UltraState) -> Vec<String> {
    u.files.iter().chain(u.follow_ups.iter().flat_map(|f| &f.files)).map(|f| f.name.clone()).collect()
}

/// The names a tool call gave, each once; refused when the person attached no such file
pub(super) fn checked_names(u: &UltraState, asked: Vec<String>) -> Result<Vec<String>, String> {
    let known = all_names(u);
    let mut out: Vec<String> = Vec::new();
    for name in asked {
        if !known.contains(&name) {
            let there = if known.is_empty() { "the person attached none".to_string() } else { format!("the person attached {}", known.join(", ")) };
            return Err(format!("There is no attached file \"{name}\" ({there}). Files of a task come with its branch: use from_task."));
        }
        if !out.contains(&name) {
            out.push(name);
        }
    }
    Ok(out)
}

/// What the orchestrator is told about the files that come with its prompt
pub(super) fn note(files: &[String]) -> String {
    if files.is_empty() {
        return String::new();
    }
    format!(
        "\n\nThe person attached files, which come with this message: {}. Task sessions do not see them: name the ones a task needs in files of task_start or task_reply.",
        files.join(", ")
    )
}

impl Engine {
    pub(super) fn ultra_files(&self, workflow: &str) -> PathBuf {
        folder(&self.inner.data_dir, workflow)
    }

    /// Give the session `id` its own copy of these files of the workflow; where they are now
    pub(super) async fn hand_files(&self, running: &Running, id: &str, names: &[String]) -> Result<Vec<PathBuf>, crate::CoreError> {
        if names.is_empty() {
            return Ok(Vec::new());
        }
        let from = self.ultra_files(&running.record.lock().unwrap().id);
        let place = crate::prompt_file::place_of(&self.inner.state_dir, &self.store().get_session(id)?);
        let names = names.to_vec();
        tokio::task::spawn_blocking(move || crate::prompt_file::put_files(&place, &from, &names))
            .await
            .map_err(io::Error::other)?
            .map_err(|e| crate::CoreError::Attachment(format!("Cannot hand over the attached files: {e}")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("plyfold-ultra-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn file(path: &Path) -> Attachment {
        Attachment::File { path: path.to_string_lossy().into_owned() }
    }

    #[test]
    fn names_are_plain_and_told_apart() {
        assert_eq!(plain_name("../a/b.txt"), ".._a_b.txt");
        assert_eq!(plain_name(".."), "file");
        assert_eq!(free_name("Shot.png", &["shot.png".into(), "Shot-2.png".into()]), "Shot-3.png");
        assert_eq!(free_name(".env", &[".env".into()]), ".env-2");
        assert_eq!(free_name(&format!("{}.md", "あ".repeat(300)), &[]).chars().count(), MAX_NAME + 3);
    }

    #[test]
    fn a_copy_is_kept_as_it_was() {
        let root = tmp("keep");
        let (dir, spec) = (root.join("kept"), root.join("spec.md"));
        std::fs::write(&spec, "one").unwrap();
        let image = Attachment::Image { data: "cG5n".into(), mime: "image/png".into(), name: None };
        let kept = keep(&dir, &[file(&spec), image, file(&spec)], vec!["image.png".into()]).unwrap();
        std::fs::write(&spec, "changed").unwrap();
        assert_eq!(kept.iter().map(|f| (f.name.as_str(), f.bytes)).collect::<Vec<_>>(), [("spec.md", 3), ("image-2.png", 3), ("spec-2.md", 3)]);
        assert_eq!(std::fs::read_to_string(dir.join("spec.md")).unwrap(), "one");
    }

    #[test]
    fn a_folder_or_a_missing_file_is_refused_and_nothing_stays() {
        let root = tmp("refuse");
        let (dir, spec) = (root.join("kept"), root.join("spec.md"));
        std::fs::write(&spec, "one").unwrap();
        assert!(keep(&dir, &[file(&spec), file(&root)], Vec::new()).unwrap_err().contains("not a file"));
        assert!(keep(&dir, &[file(&spec), file(&root.join("gone"))], Vec::new()).unwrap_err().contains("Cannot read gone"));
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 0);
    }
}
