//! Completion for the repository picker: returns folders that continue a partially typed path
//!
//! - `~/pro` → `~/projects` etc. (case-insensitive). `~/projects/` lists the folders inside
//! - Hidden folders appear only when the typed name starts with `.`
//! - Git repositories (with a .git) are marked and listed first

use std::path::{Path, PathBuf};

use serde::Serialize;

const LIMIT: usize = 40;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct DirCandidate {
    /// Path used for display and input (paths under home are written with ~)
    pub path: String,
    pub name: String,
    pub git: bool,
}

pub(crate) fn expand(input: &str, home: &Path) -> PathBuf {
    if home.as_os_str().is_empty() {
        return PathBuf::from(input);
    }
    if input == "~" {
        return home.to_path_buf();
    }
    let rest = input.strip_prefix("~/").or_else(|| cfg!(windows).then(|| input.strip_prefix("~\\")).flatten());
    match rest {
        Some(rest) => home.join(rest),
        None => PathBuf::from(input),
    }
}

pub(crate) fn shorten(path: &Path, home: &Path) -> String {
    if home.as_os_str().is_empty() {
        return path.to_string_lossy().into_owned();
    }
    match path.strip_prefix(home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".into(),
        Ok(rest) => format!("~/{}", rest.to_string_lossy()),
        Err(_) => path.to_string_lossy().into_owned(),
    }
}

pub fn is_git(path: &Path) -> bool {
    path.join(".git").exists()
}

pub fn complete(input: &str, home: &Path) -> Vec<DirCandidate> {
    let input = input.trim();
    if input.is_empty() {
        return Vec::new();
    }
    let full = expand(input, home);
    let (parent, stem) = if input.ends_with('/') || input.ends_with(std::path::MAIN_SEPARATOR) || input == "~" {
        (full, String::new())
    } else {
        let stem = full.file_name().map(|s| s.to_string_lossy().to_lowercase()).unwrap_or_default();
        (full.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("/")), stem)
    };
    let Ok(read) = std::fs::read_dir(&parent) else { return Vec::new() };
    let mut out: Vec<DirCandidate> = read
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') && !stem.starts_with('.') {
                return None;
            }
            if !name.to_lowercase().starts_with(&stem) {
                return None;
            }
            let path = e.path();
            // Include symlinks whose target is a folder
            if !path.is_dir() {
                return None;
            }
            Some(DirCandidate { git: is_git(&path), path: shorten(&path, home), name })
        })
        .collect();
    out.sort_by(|a, b| b.git.cmp(&a.git).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    out.truncate(LIMIT);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tree() -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "plyfold-dirs-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
            {
                // The clock is only microsecond-precise on macOS, so tests running in parallel need a counter too
                static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
                N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            }
        ));
        for p in ["projects/plyfold/.git", "projects/Pebrel", "projects/tsumiki/.git", "Pictures", ".config"] {
            std::fs::create_dir_all(d.join(p)).unwrap();
        }
        std::fs::write(d.join("projects/notes.txt"), "x").unwrap();
        d
    }

    #[test]
    fn completes_names_under_home_with_tilde() {
        let home = tree();
        let got = complete("~/p", &home);
        assert_eq!(got.iter().map(|c| c.path.as_str()).collect::<Vec<_>>(), ["~/Pictures", "~/projects"]);
    }

    #[test]
    fn lists_children_after_a_slash_with_git_first_and_no_files() {
        let home = tree();
        let got = complete("~/projects/", &home);
        assert_eq!(got.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["plyfold", "tsumiki", "Pebrel"]);
        assert!(got[0].git && !got[2].git);
    }

    #[test]
    fn hides_dot_folders_unless_asked() {
        let home = tree();
        assert!(complete("~/", &home).iter().all(|c| !c.name.starts_with('.')));
        assert_eq!(complete("~/.c", &home)[0].name, ".config");
        assert!(complete("", &home).is_empty());
    }

    #[test]
    fn empty_home_does_not_expand_or_shorten_with_tilde() {
        let empty = Path::new("");
        assert_eq!(expand("~", empty), PathBuf::from("~"));
        assert_eq!(expand("~/projects", empty), PathBuf::from("~/projects"));
        assert_eq!(shorten(Path::new("projects"), empty), "projects");
        assert!(complete("~/", empty).is_empty());
    }
}
