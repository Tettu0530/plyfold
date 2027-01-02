//! Where a new session's worktree starts, and what its branch is called
//!
//! - A session starts from a branch picked for it. By default that is the remote's default branch (origin/HEAD, after
//!   a quick fetch), so the work begins from what others see rather than from whatever the repository folder happens
//!   to have checked out. Without a remote it is the branch checked out in the repository
//! - Its branch is named after what the session is about: `plyfold/<slug>-<short id>`, or `plyfold/<id>` when the
//!   title has nothing to make a slug of
//! - The branch can be renamed while it exists only on this machine

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::{Worktree, WorktreeError, git};

/// How long the fetch before a session starts may take. Offline (or a remote that wants a password) must not hold the
/// session up: it then starts from what is known locally
const FETCH_LIMIT: Duration = Duration::from_secs(8);
/// Longest slug in a branch name
const SLUG_MAX: usize = 30;
/// Characters of the session id kept in a branch name, to tell apart sessions with the same title
const SHORT_ID: usize = 6;

/// What a session's worktree starts from, and what its branch is named after
#[derive(Debug, Clone, Default)]
pub struct SessionStart {
    /// The branch to start from: a local one ("main") or a remote one ("origin/main"). None: the default
    /// (see [`default_base`])
    pub base: Option<String>,
    /// The text the branch is named after: the session's title or its first prompt
    pub name_from: String,
}

/// The branches a new session can start from
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct StartBranches {
    /// The branch picked unless another one is (see [`default_base`])
    pub default: Option<String>,
    /// The branch checked out in the repository folder
    pub current: Option<String>,
    /// Local branches, by name
    pub local: Vec<String>,
    /// Remote-tracking branches ("origin/main"), by name
    pub remote: Vec<String>,
    /// Whether the remote was fetched just now (false without a remote, or when it could not be reached)
    pub fetched: bool,
}

fn ref_exists(repo: &Path, full: &str) -> bool {
    git(repo, &["rev-parse", "--verify", "--quiet", &format!("{full}^{{commit}}")]).is_ok()
}

/// The remote a session's base comes from: origin when there is one, else the only remote
pub fn main_remote(repo: &Path) -> Option<String> {
    let list = git(repo, &["remote"]).ok()?;
    let remotes: Vec<&str> = list.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    if remotes.contains(&"origin") {
        return Some("origin".into());
    }
    (remotes.len() == 1).then(|| remotes[0].to_string())
}

/// Fetch the main remote, giving up quickly. False when there is no remote or it could not be reached in time
pub fn fetch_quietly(repo: &Path) -> bool {
    let Some(remote) = main_remote(repo) else { return false };
    crate::remote::fetch_within(repo, &remote, FETCH_LIMIT).is_ok()
}

/// A fetch tried this long ago is not tried again before a session starts
const FETCH_REUSE: Duration = Duration::from_secs(30);

/// When a repository was last fetched before a session started, and whether the remote was reached
type LastFetch = Mutex<Option<(Instant, bool)>>;

/// Fetch before a session starts, once per repository within [`FETCH_REUSE`]. Sessions started together (a comparison)
/// wait for the one fetch, so they all start from the same commit. Whether the remote was reached the last time
fn fetch_for_start(root: &Path) -> bool {
    static LAST: LazyLock<Mutex<HashMap<PathBuf, Arc<LastFetch>>>> = LazyLock::new(Default::default);
    let slot = LAST.lock().unwrap().entry(root.to_path_buf()).or_default().clone();
    let mut last = slot.lock().unwrap();
    if let Some((at, reached)) = *last
        && at.elapsed() < FETCH_REUSE
    {
        return reached;
    }
    let reached = fetch_quietly(root);
    *last = Some((Instant::now(), reached));
    reached
}

/// The branch a new session starts from when none is picked: the `start_branch` of the repository's `.plyfold.yaml`
/// when it names a branch that exists, else the remote's default branch ("origin/main"), else the branch checked out
/// in the repository. None for a detached HEAD in a repository without a remote
pub fn default_base(repo: &Path) -> Option<String> {
    if let Some(declared) = crate::config::start_branch(repo)
        && resolve_branch(repo, &declared).is_some()
    {
        return Some(declared);
    }
    if let Some(remote) = main_remote(repo) {
        let head = git(repo, &["symbolic-ref", "--quiet", "--short", &format!("refs/remotes/{remote}/HEAD")])
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty() && ref_exists(repo, &format!("refs/remotes/{s}")));
        if head.is_some() {
            return head;
        }
        // origin/HEAD is set by clone (or `git remote set-head`); a remote added by hand has none, so try the usual names
        for name in ["main", "master"] {
            let candidate = format!("{remote}/{name}");
            if ref_exists(repo, &format!("refs/remotes/{candidate}")) {
                return Some(candidate);
            }
        }
    }
    crate::current_branch(repo).filter(|b| ref_exists(repo, &format!("refs/heads/{b}")))
}

/// The branches a new session can start from, with the default. With `fetch`, the remote is fetched first (quickly,
/// and only when there is one)
pub fn start_branches(repo: &Path, fetch: bool) -> Result<StartBranches, WorktreeError> {
    let root = crate::repo_root(repo)?;
    let fetched = fetch && fetch_for_start(&root);
    let (remote, local): (Vec<_>, Vec<_>) = crate::history::branches(&root)?.into_iter().partition(|b| b.remote);
    Ok(StartBranches {
        default: default_base(&root),
        current: crate::current_branch(&root),
        local: local.into_iter().map(|b| b.name).collect(),
        remote: remote.into_iter().map(|b| b.name).collect(),
        fetched,
    })
}

/// The remote a remote-tracking branch's name begins with ("origin/main" → "origin")
fn remote_of(repo: &Path, name: &str) -> Option<String> {
    let remotes = git(repo, &["remote"]).unwrap_or_default();
    remotes.lines().map(str::trim).find(|r| !r.is_empty() && name.strip_prefix(r).is_some_and(|rest| rest.starts_with('/'))).map(str::to_string)
}

/// The full ref of a branch to start from: a local branch first, then a remote-tracking one. None when there is neither.
/// A name under a remote's, and a pull request's, is the remote's: a local "origin/main" does not take its place
fn resolve_branch(repo: &Path, name: &str) -> Option<String> {
    let mut places = ["refs/heads/", "refs/remotes/"];
    if remote_of(repo, name).is_some() || crate::github::is_pull(repo, name) {
        places.reverse();
    }
    places.iter().map(|prefix| format!("{prefix}{name}")).find(|full| ref_exists(repo, full))
}

/// What to give git for a branch's name, so it reads the same one as [`resolve_branch`]
pub(crate) fn rev(repo: &Path, name: &str) -> String {
    resolve_branch(repo, name).unwrap_or_else(|| name.to_string())
}

/// The local branch a session's work is merged into: its base, without the remote's name for a remote-tracking
/// branch ("origin/main" → "main"). Work on a pull request from a fork goes to the default branch
pub fn merge_target(repo: &Path, base: &str) -> String {
    let full = resolve_branch(repo, base);
    if crate::github::is_pull(repo, base)
        && !full.as_ref().is_some_and(|f| f.starts_with("refs/heads/"))
        && let Some(default) = default_base(repo).filter(|d| d != base)
    {
        return merge_target(repo, &default);
    }
    if !full.is_some_and(|f| f.starts_with("refs/remotes/")) {
        return base.to_string();
    }
    remote_of(repo, base).map_or(base, |r| &base[r.len() + 1..]).to_string()
}

/// A branch-name slug from a title or prompt: ASCII letters and digits, lowercase, words joined by hyphens, at most
/// about 30 characters (cut at a word). None when nothing usable remains (a title in Japanese, say)
pub fn slug(text: &str) -> Option<String> {
    let mut out = String::new();
    for word in text.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()) {
        let word = word.to_ascii_lowercase();
        if out.is_empty() {
            out = word.chars().take(SLUG_MAX).collect();
        } else if out.len() + 1 + word.len() <= SLUG_MAX {
            out.push('-');
            out.push_str(&word);
        } else {
            break;
        }
    }
    (!out.is_empty()).then_some(out)
}

/// The branch name for a new session: `plyfold/<slug>-<short id>`, or `plyfold/<id>` without a slug
pub fn branch_name(name_from: &str, session_id: &str) -> String {
    match slug(name_from) {
        Some(slug) => {
            let short: String = session_id.chars().rev().take(SHORT_ID).collect::<Vec<_>>().into_iter().rev().collect();
            format!("plyfold/{slug}-{short}")
        }
        None => format!("plyfold/{session_id}"),
    }
}

fn op(message: String) -> WorktreeError {
    WorktreeError::Op(message)
}

impl crate::Worktrees {
    /// A new session's worktree: fetches the remote (best effort), starts from the picked branch or the default one,
    /// and names the branch after `start.name_from`
    pub fn create_session(&self, repo: &Path, session_id: &str, start: &SessionStart) -> Result<Worktree, WorktreeError> {
        let root = crate::repo_root(repo)?;
        if crate::head(&root).is_none() {
            return Err(WorktreeError::NoCommits);
        }
        let picked = start.base.as_deref().map(str::trim).filter(|b| !b.is_empty());
        // A local branch picked by hand needs nothing from the remote
        if !picked.is_some_and(|b| ref_exists(&root, &format!("refs/heads/{b}"))) {
            fetch_for_start(&root);
        }
        let base = picked.map(str::to_string).or_else(|| default_base(&root));
        let start_ref = match base.as_deref() {
            Some(b) => Some(resolve_branch(&root, b).ok_or_else(|| {
                op(plyfold_i18n::tr!(
                    "開始ブランチ {b} が見つかりません。別のブランチを選択してください",
                    "The start branch {b} was not found. Pick another branch",
                    "找不到起始分支 {b}。请选择其他分支",
                    "No se encontró la rama de inicio {b}. Elige otra rama",
                    "A branch inicial {b} não foi encontrada. Escolha outra branch",
                    "La branche de départ {b} est introuvable. Choisissez une autre branche",
                    "시작 브랜치 {b}를 찾을 수 없습니다. 다른 브랜치를 선택하세요",
                    "Начальная ветка {b} не найдена. Выберите другую ветку"
                ))
            })?),
            None => None,
        };
        self.add(&root, session_id, start_ref.as_deref(), free_branch_name(&root, &start.name_from, session_id), base)
    }

    /// A session's worktree from `commit`, without asking the remote for anything. `base_branch` is the branch its work
    /// is merged into (see [`Worktree::base_branch`])
    pub fn create_at(&self, repo: &Path, session_id: &str, commit: &str, name_from: &str, base_branch: Option<String>) -> Result<Worktree, WorktreeError> {
        let root = crate::repo_root(repo)?;
        self.add(&root, session_id, Some(commit), free_branch_name(&root, name_from, session_id), base_branch)
    }
}

/// The readable branch name, or the one by id when a branch has it already
fn free_branch_name(root: &Path, name_from: &str, session_id: &str) -> String {
    let branch = branch_name(name_from, session_id);
    if crate::branch_exists(root, &branch) { format!("plyfold/{session_id}") } else { branch }
}

/// Whether `commit` is part of the branch `name`
pub fn holds(repo: &Path, name: &str, commit: &str) -> bool {
    resolve_branch(repo, name).is_some_and(|full| crate::ops::is_ancestor(repo, commit, &full))
}

/// Whether the branch has left this machine: it has an upstream, or a remote has a branch of that name
pub fn is_published(repo: &Path, branch: &str) -> bool {
    if git(repo, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", &format!("{branch}@{{upstream}}")]).is_ok() {
        return true;
    }
    let remotes = git(repo, &["remote"]).unwrap_or_default();
    remotes.lines().map(str::trim).filter(|r| !r.is_empty()).any(|r| ref_exists(repo, &format!("refs/remotes/{r}/{branch}")))
}

/// Rename the session's branch (`git branch -m`) while it exists only on this machine. Returns the new name
pub fn rename_branch(wt: &Worktree, new_name: &str) -> Result<String, WorktreeError> {
    crate::verify(wt)?;
    crate::ops::require_session_branch(wt)?;
    let name = new_name.trim();
    if name == wt.branch {
        return Ok(name.to_string());
    }
    let valid = !name.is_empty() && !name.starts_with('-') && git(&wt.path, &["check-ref-format", "--branch", name]).is_ok_and(|s| s.trim() == name);
    if !valid {
        return Err(op(plyfold_i18n::tr!(
            "{name} はブランチ名に使用できません",
            "{name} cannot be used as a branch name",
            "{name} 不能用作分支名",
            "{name} no se puede usar como nombre de rama",
            "{name} não pode ser usado como nome de branch",
            "{name} ne peut pas servir de nom de branche",
            "{name}은(는) 브랜치 이름으로 쓸 수 없습니다",
            "{name} нельзя использовать как имя ветки"
        )));
    }
    if is_published(&wt.repo, &wt.branch) {
        return Err(op(plyfold_i18n::tr!(
            "push 済みのブランチは名前を変更できません",
            "A branch that has been pushed cannot be renamed",
            "已推送的分支不能重命名",
            "No se puede cambiar el nombre de una rama que ya se envió con push",
            "Não é possível renomear uma branch que já foi enviada por push",
            "Une branche déjà poussée ne peut pas être renommée",
            "push한 브랜치는 이름을 바꿀 수 없습니다",
            "Ветку, которая уже отправлена, нельзя переименовать"
        )));
    }
    if crate::branch_exists(&wt.repo, name) {
        return Err(op(plyfold_i18n::tr!(
            "ブランチ {name} はすでに存在します",
            "A branch named {name} already exists",
            "分支 {name} 已存在",
            "Ya existe una rama llamada {name}",
            "Já existe uma branch chamada {name}",
            "Une branche nommée {name} existe déjà",
            "{name} 브랜치가 이미 있습니다",
            "Ветка {name} уже существует"
        )));
    }
    git(&wt.path, &["branch", "-m", &wt.branch, name])?;
    Ok(name.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("plyfold-start-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        if cfg!(windows) { d } else { d.canonicalize().unwrap() }
    }

    fn g(dir: &Path, args: &[&str]) {
        let ok = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main"])
            .args(args)
            .current_dir(dir)
            .status()
            .unwrap()
            .success();
        assert!(ok, "git {args:?}");
    }

    /// An "upstream" repository with main and a second branch, cloned (so origin/HEAD is set), with the clone moved to
    /// a branch of its own that has a commit the remote lacks
    fn cloned(name: &str) -> (PathBuf, PathBuf) {
        let base = tmp(name);
        let upstream = base.join("upstream");
        std::fs::create_dir_all(&upstream).unwrap();
        g(&upstream, &["init", "-q", "-b", "main"]);
        std::fs::write(upstream.join("a.txt"), "one\n").unwrap();
        g(&upstream, &["add", "-A"]);
        g(&upstream, &["commit", "-qm", "init"]);
        g(&upstream, &["branch", "release"]);
        g(&base, &["clone", "-q", upstream.to_str().unwrap(), "repo"]);
        let repo = base.join("repo");
        g(&repo, &["config", "user.name", "t"]);
        g(&repo, &["config", "user.email", "t@example.invalid"]);
        g(&repo, &["checkout", "-q", "-b", "local-work"]);
        std::fs::write(repo.join("local.txt"), "mine\n").unwrap();
        g(&repo, &["add", "-A"]);
        g(&repo, &["commit", "-qm", "local"]);
        (base, repo)
    }

    #[test]
    fn the_start_branch_of_plyfold_yaml_is_the_default_when_it_exists() {
        let (_base, repo) = cloned("declared");
        assert_eq!(default_base(&repo).as_deref(), Some("origin/main"));
        std::fs::write(repo.join(crate::config::FILE_NAME), "start_branch: origin/release\n").unwrap();
        assert_eq!(default_base(&repo).as_deref(), Some("origin/release"));
        // A branch that does not exist falls back to the usual default
        std::fs::write(repo.join(crate::config::FILE_NAME), "start_branch: nowhere\n").unwrap();
        assert_eq!(default_base(&repo).as_deref(), Some("origin/main"));
    }

    #[test]
    fn slugs_keep_ascii_words_and_stop_at_about_thirty_characters() {
        assert_eq!(slug("Fix the login form").as_deref(), Some("fix-the-login-form"));
        assert_eq!(slug("  Add `--dry-run` to deploy!! ").as_deref(), Some("add-dry-run-to-deploy"));
        assert_eq!(slug("README を直す").as_deref(), Some("readme"));
        assert_eq!(slug("ログイン画面を直す"), None);
        assert_eq!(slug("   "), None);
        assert_eq!(slug("Make the settings page load faster on slow machines").as_deref(), Some("make-the-settings-page-load"));
        let long = slug(&"a".repeat(80)).unwrap();
        assert_eq!(long.len(), 30);
        assert_eq!(branch_name("Fix the login form", "s19b4f0c2a1d2e3f4"), "plyfold/fix-the-login-form-d2e3f4");
        assert_eq!(branch_name("ログイン", "s19b4f0c2a1d2e3f4"), "plyfold/s19b4f0c2a1d2e3f4");
        assert_eq!(branch_name("x", "s1"), "plyfold/x-s1");
    }

    #[test]
    fn a_new_session_starts_from_the_remote_default_branch() {
        let (base, repo) = cloned("default");
        let start = start_branches(&repo, true).unwrap();
        assert_eq!(start.default.as_deref(), Some("origin/main"));
        assert_eq!(start.current.as_deref(), Some("local-work"));
        assert!(start.fetched);
        assert!(start.local.contains(&"local-work".to_string()));
        assert!(start.remote.contains(&"origin/release".to_string()));
        assert!(!start.remote.contains(&"origin/HEAD".to_string()));

        let wts = crate::Worktrees::new(base.join("wts"));
        let wt = wts.create_session(&repo, "s1abcdef123456", &SessionStart { base: None, name_from: "Fix the login form".into() }).unwrap();
        assert_eq!(wt.branch, "plyfold/fix-the-login-form-123456");
        assert_eq!(wt.base_branch.as_deref(), Some("origin/main"));
        // Started from the remote's main, not from the folder's own branch
        assert!(!wt.path.join("local.txt").exists());
        assert_eq!(merge_target(&repo, "origin/main"), "main");
        assert_eq!(merge_target(&repo, "local-work"), "local-work");
        // A local branch with the name of a remote's does not take its place
        g(&repo, &["branch", "origin/main", "local-work"]);
        let again = wts.create_session(&repo, "s4", &SessionStart::default()).unwrap();
        assert_eq!((again.base_branch.as_deref(), again.base == wt.base), (Some("origin/main"), true));
        assert_eq!(merge_target(&repo, "origin/main"), "main");
        assert_eq!(crate::remote::info(&repo, Some("origin/main")).unwrap().ahead_base, 1);
        // The new branch does not track the branch it started from
        assert!(!is_published(&repo, &wt.branch));

        // A picked branch, and one that does not exist
        let picked = wts.create_session(&repo, "s2", &SessionStart { base: Some("local-work".into()), name_from: "ログイン".into() }).unwrap();
        assert_eq!(picked.branch, "plyfold/s2");
        assert_eq!(picked.base_branch.as_deref(), Some("local-work"));
        assert!(picked.path.join("local.txt").exists());
        assert!(wts.create_session(&repo, "s3", &SessionStart { base: Some("nope".into()), name_from: String::new() }).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn offline_or_without_a_remote_the_session_starts_from_the_checked_out_branch() {
        let (base, repo) = cloned("offline");
        // The remote is gone: the fetch fails, and what is known locally is used
        std::fs::remove_dir_all(base.join("upstream")).unwrap();
        let wts = crate::Worktrees::new(base.join("wts"));
        let wt = wts.create_session(&repo, "s1", &SessionStart::default()).unwrap();
        assert_eq!(wt.base_branch.as_deref(), Some("origin/main"));
        // No remote at all
        g(&repo, &["remote", "remove", "origin"]);
        assert_eq!(default_base(&repo).as_deref(), Some("local-work"));
        let wt = wts.create_session(&repo, "s2", &SessionStart::default()).unwrap();
        assert_eq!(wt.base_branch.as_deref(), Some("local-work"));
        assert!(wt.path.join("local.txt").exists());
        assert!(!start_branches(&repo, true).unwrap().fetched);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_branch_is_renamed_only_before_it_is_pushed() {
        let (base, repo) = cloned("rename");
        let wts = crate::Worktrees::new(base.join("wts"));
        let wt = wts.create_session(&repo, "s1", &SessionStart { base: None, name_from: "first".into() }).unwrap();
        assert!(rename_branch(&wt, "bad name").is_err());
        assert!(rename_branch(&wt, "-x").is_err());
        assert!(rename_branch(&wt, "main").is_err(), "taken");
        assert_eq!(rename_branch(&wt, &wt.branch).unwrap(), wt.branch);
        let renamed = rename_branch(&wt, "plyfold/better-name").unwrap();
        assert_eq!(renamed, "plyfold/better-name");
        assert!(crate::branch_exists(&repo, "plyfold/better-name") && !crate::branch_exists(&repo, &wt.branch));
        let wt = Worktree { branch: renamed, ..wt };
        assert!(crate::on_session_branch(&wt));
        g(&wt.path, &["push", "-q", "-u", "origin", "plyfold/better-name"]);
        assert!(is_published(&repo, &wt.branch));
        assert!(rename_branch(&wt, "plyfold/again").is_err());
        let _ = std::fs::remove_dir_all(&base);
    }
}
