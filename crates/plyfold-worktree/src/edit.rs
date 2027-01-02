//! Saving a text file edited in the app: only inside the session's working folder, and only when the file on disk is
//! still the one the editor read (its hash), so an agent's edit in between is never overwritten.

use std::io::Write as _;
use std::path::{Path, PathBuf};

use serde::Serialize;
use sha2::{Digest as _, Sha256};

use crate::WorktreeError;

/// The hash the editor and the disk are compared by (SHA-256, hex)
pub fn content_hash(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// The hash of a file's contents now, or None when it cannot be read (gone, a folder)
pub fn file_hash(path: &Path) -> Option<String> {
    std::fs::read(path).ok().map(|b| content_hash(&b))
}

/// What a save did
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WriteOutcome {
    /// Written; the new contents have this hash
    Written { hash: String },
    /// Not written: the file on disk is no longer the one read (its hash now, None when it is gone)
    Changed { hash: Option<String> },
}

fn outside(path: &Path) -> WorktreeError {
    WorktreeError::Op(plyfold_i18n::tr!(
        "{} は作業ディレクトリの外にあるため保存できません",
        "{} is outside the working folder, so it cannot be saved",
        "{} 位于工作文件夹之外，无法保存",
        "{} está fuera de la carpeta de trabajo, así que no se puede guardar",
        "{} está fora da pasta de trabalho, portanto não pode ser salvo",
        "{} se trouve hors du dossier de travail et ne peut pas être enregistré",
        "{0}은(는) 작업 폴더 밖에 있어 저장할 수 없습니다",
        "{0} находится вне рабочей папки, поэтому его нельзя сохранить",
        path.display()
    ))
}

/// `path` resolved (symlinks followed) when it is an existing file inside `root`
pub fn inside(root: &Path, path: &Path) -> Result<PathBuf, WorktreeError> {
    if !path.is_absolute() {
        return Err(outside(path));
    }
    let root = root.canonicalize()?;
    let real = path.canonicalize()?;
    if !real.starts_with(&root) || !real.is_file() {
        return Err(outside(path));
    }
    Ok(real)
}

/// Write `text` to `path` (inside `root`) when its contents still hash to `expected`. Written through a temporary file
/// beside it and renamed into place, so a reader never sees half a file; the file keeps its permissions
pub fn write_if_unchanged(root: &Path, path: &Path, text: &str, expected: &str) -> Result<WriteOutcome, WorktreeError> {
    let real = inside(root, path)?;
    let now = file_hash(&real);
    if now.as_deref() != Some(expected) {
        return Ok(WriteOutcome::Changed { hash: now });
    }
    let dir = real.parent().ok_or_else(|| outside(path))?;
    let mut tmp = tempfile::Builder::new().prefix(".plyfold-save-").tempfile_in(dir)?;
    tmp.write_all(text.as_bytes())?;
    tmp.as_file().sync_all()?;
    if let Ok(meta) = std::fs::metadata(&real) {
        let _ = std::fs::set_permissions(tmp.path(), meta.permissions());
    }
    tmp.persist(&real).map_err(|e| WorktreeError::Io(e.error))?;
    Ok(WriteOutcome::Written { hash: content_hash(text.as_bytes()) })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    #[test]
    fn writes_only_when_the_file_is_still_the_one_read() {
        let dir = folder();
        let f = dir.path().join("a.md");
        std::fs::write(&f, "one\n").unwrap();
        let read = content_hash(b"one\n");
        assert_eq!(file_hash(&f).as_deref(), Some(read.as_str()));

        let out = write_if_unchanged(dir.path(), &f, "two\n", &read).unwrap();
        assert_eq!(out, WriteOutcome::Written { hash: content_hash(b"two\n") });
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "two\n");

        // Changed on disk since it was read (by an agent): left alone
        std::fs::write(&f, "agent\n").unwrap();
        let out = write_if_unchanged(dir.path(), &f, "mine\n", &read).unwrap();
        assert_eq!(out, WriteOutcome::Changed { hash: Some(content_hash(b"agent\n")) });
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "agent\n");
        // No temporary file is left behind
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn refuses_paths_outside_the_folder() {
        let dir = folder();
        let other = folder();
        let out = other.path().join("b.md");
        std::fs::write(&out, "x").unwrap();
        let h = content_hash(b"x");
        assert!(write_if_unchanged(dir.path(), &out, "y", &h).is_err());
        // Through `..`
        let sneaky = dir.path().join("..").join(other.path().file_name().unwrap()).join("b.md");
        assert!(write_if_unchanged(dir.path(), &sneaky, "y", &h).is_err());
        // A relative path
        assert!(write_if_unchanged(dir.path(), Path::new("b.md"), "y", &h).is_err());
        assert_eq!(std::fs::read_to_string(&out).unwrap(), "x");
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_link_that_leads_outside() {
        let dir = folder();
        let other = folder();
        let target = other.path().join("t.md");
        std::fs::write(&target, "x").unwrap();
        let link = dir.path().join("link.md");
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(write_if_unchanged(dir.path(), &link, "y", &content_hash(b"x")).is_err());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "x");
    }

    #[test]
    fn a_missing_file_is_reported_as_changed_or_an_error() {
        let dir = folder();
        assert!(write_if_unchanged(dir.path(), &dir.path().join("gone.md"), "y", "h").is_err());
        assert_eq!(file_hash(&dir.path().join("gone.md")), None);
    }
}
