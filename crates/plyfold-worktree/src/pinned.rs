//! The git directory of each worktree `verify` has checked. Git started in one is given that directory rather than left
//! to find it through the worktree's `.git`, which an agent can write at any time: what was checked is what git uses.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{LazyLock, RwLock};

use crate::{git_command, plain_canonical};

/// Worktree folders, as they were given and resolved, and their git directories
static CHECKED: LazyLock<RwLock<HashMap<PathBuf, PathBuf>>> = LazyLock::new(RwLock::default);

/// Git in the worktree `dir` uses `git_dir` (resolved) from now on
pub(crate) fn remember(dir: &Path, git_dir: &Path) {
    let git_dir = for_git(git_dir);
    let known = CHECKED.read().unwrap().get(dir) == Some(&git_dir);
    if known {
        return;
    }
    let mut checked = CHECKED.write().unwrap();
    checked.extend(plain_canonical(dir).map(|real| (real, git_dir.clone())));
    checked.insert(dir.to_path_buf(), git_dir);
}

/// The worktree is gone, and its git directory with it
pub(crate) fn forget(dir: &Path) {
    let mut checked = CHECKED.write().unwrap();
    if let Some(git_dir) = checked.remove(dir) {
        checked.retain(|_, other| *other != git_dir);
    }
}

/// git (see `git_command`), to run in `dir`
pub fn git_in(dir: &Path) -> Command {
    pin(git_command(), dir)
}

/// `program`, to run in `dir`. For those that run git themselves, such as gh
pub(crate) fn command_in(program: &str, dir: &Path) -> Command {
    pin(if program == "git" { git_command() } else { crate::command(program) }, dir)
}

/// Given through the environment, which is how git hands its directory to the programs it starts in a worktree: hooks see
/// what they always do. Git takes it away again before it looks into a submodule. The folder git runs in is the working
/// folder unless told otherwise, so only a folder further down needs that said
fn pin(mut c: Command, dir: &Path) -> Command {
    c.current_dir(dir);
    if let Some((top, git_dir)) = checked(dir) {
        c.env("GIT_DIR", git_dir);
        if let Some(top) = top {
            c.env("GIT_WORK_TREE", top);
        }
    }
    c
}

/// The git directory for `dir`, and the worktree's folder when `dir` is one inside it. None for a folder of any other
/// repository, also one inside a worktree
fn checked(dir: &Path) -> Option<(Option<PathBuf>, PathBuf)> {
    let checked = CHECKED.read().unwrap();
    if let Some(git_dir) = checked.get(dir) {
        return Some((None, git_dir.clone()));
    }
    if checked.is_empty() {
        return None;
    }
    let real = plain_canonical(dir)?;
    for folder in real.ancestors() {
        if let Some(git_dir) = checked.get(folder) {
            return Some(((folder != real).then(|| folder.to_path_buf()), git_dir.clone()));
        }
        if std::fs::symlink_metadata(folder.join(".git")).is_ok() {
            return None;
        }
    }
    None
}

/// A resolved path as git takes it: on Windows without the verbatim prefix, on a network share too
fn for_git(path: &Path) -> PathBuf {
    path.to_str().and_then(without_verbatim_prefix).map_or_else(|| path.to_path_buf(), PathBuf::from)
}

fn without_verbatim_prefix(path: &str) -> Option<String> {
    let rest = path.strip_prefix(r"\\?\")?;
    Some(rest.strip_prefix(r"UNC\").map_or_else(|| rest.to_string(), |share| format!(r"\\{share}")))
}

/// Whether `c` was given the git directory `git_dir`
#[cfg(test)]
pub(crate) fn is_given(c: &Command, git_dir: &Path) -> bool {
    c.get_envs().any(|(key, value)| key == "GIT_DIR" && value == Some(git_dir.as_os_str()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_paths_are_written_as_git_takes_them() {
        assert_eq!(without_verbatim_prefix(r"\\?\C:\code\app\.git\worktrees\s1").as_deref(), Some(r"C:\code\app\.git\worktrees\s1"));
        assert_eq!(without_verbatim_prefix(r"\\?\UNC\server\share\app\.git").as_deref(), Some(r"\\server\share\app\.git"));
        assert_eq!(without_verbatim_prefix("/code/app/.git"), None);
    }

    #[test]
    fn only_folders_of_the_worktree_get_its_git_directory() {
        let temp = tempfile::tempdir().unwrap();
        let base = plain_canonical(temp.path()).unwrap();
        let (tree, git_dir) = (base.join("tree"), base.join("repo/.git/worktrees/tree"));
        for dir in [tree.join("src"), tree.join("vendor/.git"), git_dir.clone(), base.join("other")] {
            std::fs::create_dir_all(dir).unwrap();
        }
        remember(&tree, &git_dir);
        assert!(is_given(&git_in(&tree), &git_dir));
        assert_eq!(checked(&tree.join("src")), Some((Some(tree.clone()), git_dir.clone())));
        assert!(is_given(&command_in("gh", &tree), &git_dir));
        // A repository inside the worktree has its own
        assert_eq!(checked(&tree.join("vendor")), None);
        assert_eq!(checked(&base.join("other")), None);
        forget(&tree);
        assert_eq!(checked(&tree), None);
    }
}
