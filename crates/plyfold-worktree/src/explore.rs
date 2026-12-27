//! A working folder as a file explorer reads it: one folder's entries at a time, what git thinks of each file, and one
//! file's change against the last commit.

use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use std::process::Stdio;

use serde::Serialize;

use crate::{WorktreeError, git, git_command};

/// Entries shown in one folder at most (a generated folder can hold far more)
const MAX_ENTRIES: usize = 5000;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DirEntry {
    pub name: String,
    pub dir: bool,
    /// Ignored by git (node_modules, target…): shown, but dimmed
    pub ignored: bool,
}

/// What git thinks of one file against the last commit
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct FileState {
    /// Relative to the folder, with `/`
    pub path: String,
    /// `modified`, `added` (staged new file), `untracked`, `deleted`, `renamed` or `conflict`
    pub state: &'static str,
}

/// A relative path that stays inside the folder
fn safe_rel(rel: &str) -> Option<String> {
    let rel = rel.trim_matches('/');
    let bad = rel.split('/').any(|p| p == ".." || p == ".") || Path::new(rel).is_absolute() || rel.contains('\\');
    (!bad).then(|| rel.to_string())
}

/// The entries of the folder `rel` (relative to `root`, "" for the top): folders first, then files, by name. The `.git`
/// folder is left out; in a repository, ignored entries are marked
pub fn list_dir(root: &Path, rel: &str) -> Result<Vec<DirEntry>, WorktreeError> {
    let rel = safe_rel(rel).ok_or_else(|| WorktreeError::Op(format!("invalid path: {rel}")))?;
    let dir = if rel.is_empty() { root.to_path_buf() } else { root.join(&rel) };
    let mut out: Vec<DirEntry> = std::fs::read_dir(&dir)?
        .filter_map(Result::ok)
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            // A symlink to a folder is listed as a file: following it could leave the folder or loop
            let dir = e.file_type().ok()?.is_dir();
            (name != ".git").then_some(DirEntry { name, dir, ignored: false })
        })
        .take(MAX_ENTRIES)
        .collect();
    let ignored = ignored_names(root, &rel, &out);
    for e in &mut out {
        e.ignored = ignored.contains(&e.name);
    }
    out.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(out)
}

/// The names in `rel` that git ignores (none outside a repository)
fn ignored_names(root: &Path, rel: &str, entries: &[DirEntry]) -> HashSet<String> {
    if entries.is_empty() {
        return HashSet::new();
    }
    let path_of = |e: &DirEntry| {
        let p = if rel.is_empty() { e.name.clone() } else { format!("{rel}/{}", e.name) };
        if e.dir { format!("{p}/") } else { p }
    };
    let Ok(mut child) =
        git_command().current_dir(root).args(["check-ignore", "-z", "--stdin"]).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()
    else {
        return HashSet::new();
    };
    if let Some(mut stdin) = child.stdin.take() {
        let input: Vec<u8> = entries.iter().flat_map(|e| path_of(e).into_bytes().into_iter().chain([0])).collect();
        let _ = stdin.write_all(&input);
    }
    let Ok(out) = child.wait_with_output() else { return HashSet::new() };
    // Exit 1 means nothing is ignored; 128 means not a repository
    String::from_utf8_lossy(&out.stdout)
        .split('\0')
        .filter(|p| !p.is_empty())
        .filter_map(|p| p.trim_end_matches('/').rsplit('/').next().map(str::to_string))
        .collect()
}

/// Every file that differs from the last commit, or is new (empty outside a repository)
pub fn file_states(root: &Path) -> Vec<FileState> {
    let Ok(out) = git(root, &["status", "--porcelain=v1", "-z", "--untracked-files=all"]) else { return Vec::new() };
    let mut states = Vec::new();
    let mut fields = out.split('\0').filter(|f| !f.is_empty());
    while let Some(field) = fields.next() {
        let (Some(code), Some(path)) = (field.get(..2), field.get(3..)) else { continue };
        let (x, y) = (code.as_bytes()[0], code.as_bytes()[1]);
        let state = match (x, y) {
            (b'?', b'?') => "untracked",
            (b'U', _) | (_, b'U') | (b'A', b'A') | (b'D', b'D') => "conflict",
            (b'R', _) | (b'C', _) => {
                // The old name follows as its own field
                fields.next();
                "renamed"
            }
            (b'D', _) | (_, b'D') => "deleted",
            (b'A', _) => "added",
            (b'!', _) => continue,
            _ => "modified",
        };
        states.push(FileState { path: path.to_string(), state });
    }
    states
}

/// The change of one file against the last commit, as a unified patch ("" when it has none). A new file is shown
/// whole, as added
pub fn file_patch(root: &Path, rel: &str) -> Result<String, WorktreeError> {
    let rel = safe_rel(rel).ok_or_else(|| WorktreeError::Op(format!("invalid path: {rel}")))?;
    let tracked = git(root, &["ls-files", "--error-unmatch", "--", &rel]).is_ok() || has_head_file(root, &rel);
    if tracked {
        let head = git(root, &["rev-parse", "--verify", "-q", "HEAD"]).is_ok();
        // Before the first commit there is nothing to compare with but the index
        let args: Vec<&str> = if head {
            vec!["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "HEAD", "--", &rel]
        } else {
            vec!["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--submodule=short", "--cached", "--", &rel]
        };
        return git(root, &args);
    }
    // `git diff --no-index` exits 1 when the files differ, which is the whole point here
    let out = git_command().current_dir(root).args(["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-index", "--", "/dev/null", &rel]).output()?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// A file the last commit has (a deleted one is no longer in the index either)
fn has_head_file(root: &Path, rel: &str) -> bool {
    git(root, &["cat-file", "-e", &format!("HEAD:{rel}")]).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("plyfold-explore-{}-{}", std::process::id(), next_number()));
        std::fs::create_dir_all(dir.join("src")).unwrap();
        let run = |args: &[&str]| assert!(git_command().current_dir(&dir).args(args).output().unwrap().status.success(), "{args:?}");
        run(&["init", "-q"]);
        run(&["config", "user.email", "t@example.com"]);
        run(&["config", "user.name", "t"]);
        std::fs::write(dir.join("src/a.rs"), "one\n").unwrap();
        std::fs::write(dir.join("gone.txt"), "x\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "target/\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "first"]);
        dir
    }

    /// A number no other test of this run gets (the clock is too coarse: two tests starting together read the same time)
    fn next_number() -> u32 {
        static NEXT: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
        NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    }

    #[test]
    fn a_folder_lists_its_entries_with_ignored_ones_marked() {
        let dir = repo();
        std::fs::create_dir_all(dir.join("target/debug")).unwrap();
        let top = list_dir(&dir, "").unwrap();
        let names: Vec<_> = top.iter().map(|e| (e.name.as_str(), e.dir, e.ignored)).collect();
        assert_eq!(names, [("src", true, false), ("target", true, true), (".gitignore", false, false), ("gone.txt", false, false)]);
        assert_eq!(list_dir(&dir, "src").unwrap()[0].name, "a.rs");
        assert!(list_dir(&dir, "../").is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn changes_are_read_against_the_last_commit() {
        let dir = repo();
        std::fs::write(dir.join("src/a.rs"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("src/new.rs"), "fresh\n").unwrap();
        std::fs::remove_file(dir.join("gone.txt")).unwrap();
        let mut states = file_states(&dir);
        states.sort_by(|a, b| a.path.cmp(&b.path));
        let got: Vec<_> = states.iter().map(|s| (s.path.as_str(), s.state)).collect();
        assert_eq!(got, [("gone.txt", "deleted"), ("src/a.rs", "modified"), ("src/new.rs", "untracked")]);

        assert!(file_patch(&dir, "src/a.rs").unwrap().contains("+two"));
        assert!(file_patch(&dir, "src/new.rs").unwrap().contains("+fresh"));
        assert!(file_patch(&dir, "gone.txt").unwrap().contains("-x"));
        assert_eq!(file_patch(&dir, ".gitignore").unwrap(), "");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
