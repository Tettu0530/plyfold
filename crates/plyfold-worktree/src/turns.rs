//! What one turn of a session changed: the session's folder before and after the turn, as git trees. The trees are
//! kept reachable from a ref per session (`refs/plyfold/turns/<session>`), so git gc does not collect them while the
//! session exists.

use std::path::Path;

use crate::{Diff, DiffOptions, Worktree, WorktreeError, combine, diff_from, git, verify};

const REF_PREFIX: &str = "refs/plyfold/turns/";

fn ref_name(session: &str) -> Result<String, WorktreeError> {
    if session.is_empty() || !session.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        return Err(WorktreeError::Op(format!("invalid session id: {session}")));
    }
    Ok(format!("{REF_PREFIX}{session}"))
}

fn object_id(id: &str) -> Result<&str, WorktreeError> {
    if (id.len() == 40 || id.len() == 64) && id.chars().all(|c| c.is_ascii_hexdigit()) {
        Ok(id)
    } else {
        Err(WorktreeError::Op(format!("not a git object id: {id}")))
    }
}

/// The folder as it is now, untracked files included (ignored ones are not), as a git tree. The folder, its index
/// and its branch are left as they are
pub fn tree(dir: &Path) -> Result<String, WorktreeError> {
    combine::folder_tree(dir)
}

/// Keep trees from being collected: each becomes a commit on the session's ref, on top of the ones kept before
pub fn keep(dir: &Path, session: &str, trees: &[&str]) -> Result<(), WorktreeError> {
    let name = ref_name(session)?;
    let mut parent = git(dir, &["rev-parse", "-q", "--verify", &name]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    for tree in trees {
        let tree = object_id(tree)?;
        let mut args = vec!["-c", "user.name=Plyfold", "-c", "user.email=plyfold@localhost", "commit-tree", tree, "-m", "Plyfold turn"];
        if let Some(p) = parent.as_deref() {
            args.extend(["-p", p]);
        }
        let commit = git(dir, &args)?.trim().to_string();
        git(dir, &["update-ref", &name, &commit])?;
        parent = Some(commit);
    }
    Ok(())
}

/// Let the session's kept trees go (when the session is deleted)
pub fn forget(dir: &Path, session: &str) {
    if let Ok(name) = ref_name(session) {
        let _ = git(dir, &["update-ref", "-d", &name]);
    }
}

/// Make the worktree's files match a tree kept for a turn (rewinding to it). Untracked files that are not in the tree
/// are removed and ignored ones are left alone; the branch and its commits stay, so the difference shows as
/// uncommitted changes. Meant for a fresh worktree: anything uncommitted in it is lost
pub fn restore(wt: &Worktree, tree: &str) -> Result<(), WorktreeError> {
    let tree = object_id(tree)?;
    verify(wt)?;
    let dir = &wt.path;
    if git(dir, &["cat-file", "-t", tree])?.trim() != "tree" {
        return Err(WorktreeError::Op(format!("not a tree: {tree}")));
    }
    git(dir, &["clean", "-fdq"])?;
    git(dir, &["read-tree", "--reset", "-u", tree])?;
    // Back to the branch's index: what the tree adds over the branch shows as untracked or modified, as it was
    git(dir, &["reset", "-q"])?;
    Ok(())
}

/// What changed between two trees of the same repository. With `include_patch` false, only the counts
pub fn changes(dir: &Path, before: &str, after: &str, include_patch: bool, options: DiffOptions) -> Result<Diff, WorktreeError> {
    diff_from(dir, object_id(before)?, Some(object_id(after)?), include_patch, options)
}
