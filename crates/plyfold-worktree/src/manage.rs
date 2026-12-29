//! Making and removing worktrees, and the branches they leave

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::{Worktree, WorktreeError, current_branch, git, head, repo_root};

const ADD_TRIES: u64 = 6;

/// `git worktree add` reads the repository's other worktrees first, and fails on one that another git process is
/// writing (or removing) at that moment. Sessions started together, as workflows do, meet this
fn reads_half_written_worktree(e: &WorktreeError) -> bool {
    // The file's name stays the same in every locale
    matches!(e, WorktreeError::Git { stderr, .. } if stderr.contains("commondir"))
}

/// Manages where worktrees are placed
pub struct Worktrees {
    root: PathBuf,
}

impl Worktrees {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    /// A worktree on the branch `plyfold/<session_id>`. Without `base` (a commit or ref), branches off the current HEAD.
    /// New sessions use [`Worktrees::create_session`], which picks a start branch and a readable branch name
    pub fn create(&self, repo: &Path, session_id: &str, base: Option<&str>) -> Result<Worktree, WorktreeError> {
        let repo = repo_root(repo)?;
        self.add(&repo, session_id, base, format!("plyfold/{session_id}"), None)
    }

    /// `git worktree add -b branch` in the repository root `repo`, from `base` (HEAD without one)
    pub(super) fn add(
        &self,
        repo: &Path,
        session_id: &str,
        base: Option<&str>,
        branch: String,
        base_branch: Option<String>,
    ) -> Result<Worktree, WorktreeError> {
        let repo = repo.to_path_buf();
        let base_expr = format!("{}^{{commit}}", base.unwrap_or("HEAD"));
        let base = git(&repo, &["rev-parse", "--verify", &base_expr])
            .map_err(|e| if base.is_none() && head(&repo).is_none() { WorktreeError::NoCommits } else { e })?
            .trim()
            .to_string();
        let name = repo.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| "repo".into());
        let path = self.root.join(format!("{name}-{}", short_hash(&repo.display().to_string()))).join(session_id);
        std::fs::create_dir_all(path.parent().unwrap())?;
        // From the commit, not the ref: a branch started from a remote-tracking ref would track it
        let target = path.display().to_string();
        let new_branch = !branch_exists(&repo, &branch);
        let mut args = vec!["worktree", "add", "-q", "-b", &branch, &target, &base];
        let mut tries = 0;
        while let Err(e) = git(&repo, &args) {
            tries += 1;
            if tries == ADD_TRIES || !reads_half_written_worktree(&e) || !new_branch || path.exists() {
                return Err(e);
            }
            std::thread::sleep(std::time::Duration::from_millis(50 * tries));
            // git may have made the branch, at `base`, before it stopped: check that one out
            if branch_exists(&repo, &branch) {
                args = vec!["worktree", "add", "-q", &target, &branch];
            }
        }
        Ok(Worktree { repo, path, branch, base, base_branch })
    }

    /// Removes the worktree. With `delete_branch`, also deletes the branch, but only once its commits are safe elsewhere
    /// (`git branch -d`): a branch with commits that neither the original checkout's branch nor its upstream has is kept,
    /// and returned so the person can be told. Use [`Worktrees::remove_forced`] for Plyfold's own temporary branches
    pub fn remove(&self, wt: &Worktree, delete_branch: bool) -> Result<Option<KeptBranch>, WorktreeError> {
        self.remove_worktree(wt, if delete_branch { BranchRemoval::IfMerged } else { BranchRemoval::Keep })
    }

    /// Removes the worktree and its branch, whatever the branch holds (`git branch -D`). Only for branches Plyfold made
    /// for itself, such as the temporary worktree of a combination that failed
    pub fn remove_forced(&self, wt: &Worktree) -> Result<(), WorktreeError> {
        self.remove_worktree(wt, BranchRemoval::Force).map(|_| ())
    }

    fn remove_worktree(&self, wt: &Worktree, branch: BranchRemoval) -> Result<Option<KeptBranch>, WorktreeError> {
        let repo_alive = wt.repo.is_dir() && git(&wt.repo, &["rev-parse", "--git-dir"]).is_ok();
        if !repo_alive {
            // The repository was moved or deleted, so git cannot be asked: only the worktree's own folder is left.
            // Only a folder under Plyfold's worktree root is removed, never the repository's path
            if wt.path != wt.repo && wt.path.starts_with(&self.root) && wt.path.exists() {
                std::fs::remove_dir_all(&wt.path)?;
            }
            return Ok(None);
        }
        if wt.path.exists() {
            self.remove_folder(wt)?;
        } else {
            // The folder is already gone: drop git's record of it
            let _ = git(&wt.repo, &["worktree", "prune"]);
        }
        crate::pinned::forget(&wt.path);
        // A branch that is already gone needs no deleting
        if branch == BranchRemoval::Keep || !branch_exists(&wt.repo, &wt.branch) {
            return Ok(None);
        }
        if branch == BranchRemoval::Force {
            git(&wt.repo, &["branch", "-D", &wt.branch])?;
            return Ok(None);
        }
        match git(&wt.repo, &["branch", "-d", &wt.branch]) {
            Ok(_) => Ok(None),
            // git refuses to delete a branch whose commits are not merged (its message depends on the locale, so the
            // branch is checked instead): keep it and say so
            Err(e) => match unmerged(&wt.repo, &wt.branch) {
                Some(kept) if branch_exists(&wt.repo, &wt.branch) && kept.commits > 0 => Ok(Some(kept)),
                _ => Err(e),
            },
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BranchRemoval {
    Keep,
    IfMerged,
    Force,
}

/// A session branch left in place because it holds commits found nowhere else
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KeptBranch {
    pub branch: String,
    /// Commits on the branch that `against` lacks
    pub commits: u32,
    /// What it was compared with: the branch's upstream when it has one, otherwise the branch checked out in the
    /// original repository (or "HEAD" when that is detached), as `git branch -d` does
    pub against: String,
}

pub(super) fn branch_exists(repo: &Path, branch: &str) -> bool {
    git(repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).is_ok()
}

/// The commits on `branch` that `git branch -d` would not find merged: those missing from its upstream when it has one,
/// otherwise from the original repository's HEAD. None when the branch is gone or there is nothing to compare with
fn unmerged(repo: &Path, branch: &str) -> Option<KeptBranch> {
    if !branch_exists(repo, branch) {
        return None;
    }
    let upstream = git(repo, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", &format!("{branch}@{{upstream}}")])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let (reference, against) = match upstream {
        Some(up) => (up.clone(), up),
        None => ("HEAD".to_string(), current_branch(repo).unwrap_or_else(|| "HEAD".into())),
    };
    let commits = git(repo, &["rev-list", "--count", &format!("{reference}..refs/heads/{branch}")]).ok()?.trim().parse().ok()?;
    Some(KeptBranch { branch: branch.to_string(), commits, against })
}

/// How many commits the worktree's branch holds that deleting it with "delete worktree and branch" would keep it for
/// (see [`Worktrees::remove`]). None when the repository or branch is gone, or the count cannot be made
pub fn unmerged_commits(wt: &Worktree) -> Option<KeptBranch> {
    if wt.branch.is_empty() || !wt.repo.is_dir() {
        return None;
    }
    unmerged(&wt.repo, &wt.branch)
}

/// How many files in the worktree have changes that are not committed (untracked ones too), which go when it is removed.
/// 0 when its folder is gone
pub fn uncommitted_files(wt: &Worktree) -> Result<usize, WorktreeError> {
    if !wt.path.exists() {
        return Ok(0);
    }
    crate::verify(wt)?;
    Ok(git(&wt.path, &["status", "--porcelain", "--untracked-files=all"])?.lines().filter(|l| !l.is_empty()).count())
}

/// The bytes the files under `dir` take, when they can be counted cheaply: None once more than `limit` entries have
/// been walked (a worktree with `node_modules` or `target`), or when `dir` cannot be read. Symbolic links are not
/// followed
pub fn disk_size(dir: &Path, limit: usize) -> Option<u64> {
    let mut total = 0u64;
    let mut seen = 0usize;
    let mut stack = vec![dir.to_path_buf()];
    while let Some(next) = stack.pop() {
        for entry in std::fs::read_dir(&next).ok()? {
            let Ok(entry) = entry else { continue };
            seen += 1;
            if seen > limit {
                return None;
            }
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                stack.push(entry.path());
            } else if kind.is_file() {
                total += entry.metadata().map(|m| m.len()).unwrap_or(0);
            }
        }
    }
    Some(total)
}

impl Worktrees {
    /// `git worktree remove`, waiting out a folder that is still in use. On Windows a folder cannot be deleted while a
    /// process has it open or as its working directory, and an agent's process tree (MCP servers, a shell) can take a
    /// moment to exit after the session is closed, so the removal fails with "Permission denied" partway through. It is
    /// tried again for a few seconds, finishing a half-removed folder by hand; elsewhere it is tried once
    fn remove_folder(&self, wt: &Worktree) -> Result<(), WorktreeError> {
        let path = wt.path.display().to_string();
        let attempts = if cfg!(windows) { REMOVE_ATTEMPTS } else { 1 };
        let mut last = None;
        for attempt in 0..attempts {
            if attempt > 0 {
                std::thread::sleep(REMOVE_RETRY_DELAY);
                if !wt.path.exists() {
                    let _ = git(&wt.repo, &["worktree", "prune"]);
                    return Ok(());
                }
            }
            match git(&wt.repo, &["worktree", "remove", "--force", &path]) {
                Ok(_) => return Ok(()),
                // A round that deleted the folder's .git but not the rest (or anything else that removed it) leaves a
                // folder git no longer calls a worktree: finish it by hand, only under Plyfold's own worktree root
                Err(e) if not_a_worktree(&e) && wt.path != wt.repo && wt.path.starts_with(&self.root) => {
                    if std::fs::remove_dir_all(&wt.path).is_ok() || !wt.path.exists() {
                        let _ = git(&wt.repo, &["worktree", "prune"]);
                        return Ok(());
                    }
                    last = Some(e);
                }
                Err(e) if attempts > 1 && folder_in_use(&e) => {
                    // git may have deleted part of it (and its .git file with it), so the next round may need to finish
                    // by hand; only ever a folder under Plyfold's own worktree root
                    if wt.path != wt.repo && wt.path.starts_with(&self.root) {
                        let _ = std::fs::remove_dir_all(&wt.path);
                    }
                    last = Some(e);
                }
                Err(e) => return Err(e),
            }
        }
        if !wt.path.exists() {
            let _ = git(&wt.repo, &["worktree", "prune"]);
            return Ok(());
        }
        Err(last.unwrap_or(WorktreeError::Op(path)))
    }
}

const REMOVE_ATTEMPTS: u32 = 20;
const REMOVE_RETRY_DELAY: std::time::Duration = std::time::Duration::from_millis(250);

/// git will not remove the folder as a worktree: its .git is gone, or git does not match the path to its record (on
/// Windows a temp path may come in its short 8.3 form)
fn not_a_worktree(e: &WorktreeError) -> bool {
    matches!(e, WorktreeError::Git { stderr, .. } if stderr.contains("is not a working tree") || stderr.contains("validation failed, cannot remove working tree"))
}

/// The removal failed because something still has a file or the folder open (Windows)
fn folder_in_use(e: &WorktreeError) -> bool {
    match e {
        WorktreeError::Git { stderr, .. } => {
            let s = stderr.to_ascii_lowercase();
            s.contains("permission denied")
                || s.contains("access is denied")
                || s.contains("being used by another process")
                || s.contains("directory not empty")
        }
        _ => false,
    }
}

fn short_hash(s: &str) -> String {
    // FNV-1a (it only needs to be stable)
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for b in s.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x0100_0000_01b3);
    }
    format!("{:08x}", h as u32)
}
