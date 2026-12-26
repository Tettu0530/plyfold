//! Reading a plugin's folder: files that stay inside it, and the hash an approval is for

use std::path::{Component, Path};

use sha2::{Digest, Sha256};

use super::{MAX_BYTES, MAX_FILES};

/// A file named by a relative path that stays inside the plugin folder (no `..`, absolute paths or symlinks out)
pub(super) fn read_inside(dir: &Path, rel: &str, max: u64) -> Result<String, String> {
    let path = Path::new(rel);
    if rel.is_empty() || path.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(format!("{rel}: use a relative path inside the plugin folder"));
    }
    let root = dir.canonicalize().map_err(|e| e.to_string())?;
    let full = dir.join(path).canonicalize().map_err(|_| format!("{rel} is missing"))?;
    if !full.starts_with(&root) {
        return Err(format!("{rel} leaves the plugin folder"));
    }
    let meta = std::fs::metadata(&full).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > max {
        return Err(format!("{rel} is not a file of at most {} KB", max / 1024));
    }
    std::fs::read_to_string(&full).map_err(|_| format!("{rel} is not UTF-8 text"))
}

/// SHA-256 over every file's relative path and content, in path order, then where every link leads
pub(super) fn folder_hash(dir: &Path) -> Result<String, String> {
    let (mut files, mut links) = (Vec::new(), Vec::new());
    collect(dir, dir, &mut files, &mut links)?;
    files.sort();
    links.sort();
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    for rel in &files {
        let bytes = std::fs::read(dir.join(rel)).map_err(|e| e.to_string())?;
        total += bytes.len() as u64;
        if total > MAX_BYTES {
            return Err("the plugin folder holds more than 4 MB".into());
        }
        hasher.update(rel.as_bytes());
        hasher.update([0]);
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(&bytes);
    }
    for (rel, target) in &links {
        for part in [rel, target] {
            hasher.update(part.as_bytes());
            hasher.update([0]);
        }
        // No file has this length, so a link never counts the same as a file
        hasher.update(u64::MAX.to_le_bytes());
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn collect(root: &Path, dir: &Path, out: &mut Vec<String>, links: &mut Vec<(String, String)>) -> Result<(), String> {
    let named = |rel: &Path| rel.to_string_lossy().replace('\\', "/");
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_symlink() {
            // Counted by its target only when it stays inside; a link out is refused
            let target = path.canonicalize().map_err(|e| e.to_string())?;
            let Ok(target) = target.strip_prefix(root.canonicalize().map_err(|e| e.to_string())?) else {
                return Err(format!("{} links outside the plugin folder", path.display()));
            };
            links.push((named(path.strip_prefix(root).map_err(|e| e.to_string())?), named(target)));
            continue;
        }
        if kind.is_dir() {
            collect(root, &path, out, links)?;
        } else if kind.is_file() {
            let rel = path.strip_prefix(root).map_err(|e| e.to_string())?;
            out.push(named(rel));
            if out.len() > MAX_FILES {
                return Err("the plugin folder holds more than 200 files".into());
            }
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::plugins::tests::{notes, plugin, tmp};

    #[test]
    fn where_a_link_leads_is_part_of_what_was_approved() {
        let root = tmp("links");
        let dir = plugin(&root, "notes", notes("notes"), &[("prompts/a.md", "a"), ("prompts/b.md", "b")]);
        let plain = folder_hash(&dir).unwrap();
        let link = dir.join("prompts/notes.md");
        std::os::unix::fs::symlink("a.md", &link).unwrap();
        let approved = folder_hash(&dir).unwrap();
        assert_ne!(approved, plain);
        assert_eq!(approved, folder_hash(&dir).unwrap());
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink("b.md", &link).unwrap();
        assert_ne!(approved, folder_hash(&dir).unwrap());
        std::fs::remove_dir_all(&root).unwrap();
    }
}
