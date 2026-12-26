//! One git worktree per session, and its diff
//!
//! Each agent gets its own working directory, so agents touching the same repository do not collide.
//! Diffs come from git rather than ACP diffs (Codex and OpenCode do not return diffs).

pub mod combine;
pub mod config;
pub mod edit;
pub mod explore;
pub mod history;
pub mod include;
pub mod ops;
pub mod remote;
pub mod search;
pub mod start;
pub mod turns;

/// A command to run. On Windows the program is looked up the way a shell would (`gh` finds `gh.exe`, `code` finds
/// `code.cmd`) and runs without flashing a console window; elsewhere this is `Command::new`
pub(crate) fn command(program: &str) -> Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt as _;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let resolved = which::which(program).map(|p| p.into_os_string()).unwrap_or_else(|_| program.into());
        let mut c = Command::new(resolved);
        c.creation_flags(CREATE_NO_WINDOW);
        c
    }
    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

/// git, with the settings that would let a repository run programs of its own during Plyfold's read-only calls
/// turned off: the file system monitor (run by status, diff and ls-files) and the untracked cache. Diffs add
/// --no-ext-diff and --no-textconv. Hooks still run for commit, merge and push, as they do for the git CLI; a worktree
/// whose `.git` was replaced is refused before those run (see verify)
pub fn git_command() -> Command {
    let mut c = command("git");
    c.args(["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"]);
    c
}

/// Whether a program is on the PATH
pub(crate) fn has_program(program: &str) -> bool {
    which::which(program).is_ok()
}
pub use ops::WtStatus;

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

#[derive(Debug, thiserror::Error)]
pub enum WorktreeError {
    #[error("{}", plyfold_i18n::tr!("git {} に失敗しました: {}", "git {} failed: {}", "git {} 失败：{}", "git {} falló: {}", "git {} falhou: {}", "Échec de git {} : {}", "git {0} 실패: {1}", "git {0} не удалось: {1}", .args, .stderr))]
    Git { args: String, stderr: String },
    #[error("{}", plyfold_i18n::tr!("git を実行できません: {}", "Cannot run git: {}", "无法运行 git：{}", "No se puede ejecutar git: {}", "Não é possível executar git: {}", "Impossible d'exécuter git : {}", "git: {0}를 실행할 수 없습니다", "Невозможно запустить git: {0}", .0))]
    Io(#[from] std::io::Error),
    #[error("{}", plyfold_i18n::tr!("{} は git リポジトリではありません", "{} is not a git repository", "{} 不是 git 仓库", "{} no es un repositorio git", "{} não é um repositório git", "{} n'est pas un dépôt git", "{0}은 Git 저장소가 아닙니다", "{0} не является репозиторием Git", .0.display()))]
    NotARepo(PathBuf),
    #[error("{0}")]
    Op(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "このリポジトリにはコミットがないため worktree を作れません。worktree をオフにして、リポジトリで直接作業してください",
            "This repository has no commits, so Plyfold cannot create a worktree. Turn off the worktree option to work directly in the repository",
            "此仓库尚无提交记录，无法创建 worktree。请关闭 worktree 选项，直接在仓库中工作",
            "Este repositorio no tiene commits, por lo que Plyfold no puede crear un worktree. Desactiva la opción worktree para trabajar directamente en el repositorio",
            "Este repositório não tem commits, portanto o Plyfold não pode criar um worktree. Desative a opção worktree para trabalhar diretamente no repositório",
            "Ce dépôt n'a aucun commit, Plyfold ne peut donc pas créer de worktree. Désactivez l'option worktree pour travailler directement dans le dépôt", "이 리포지엄에는 커밋이 없으므로, Plyfold는 작업트리를 생성할 수 없습니다. 작업트리를 활성화하지 않으면 리포지엄 내에서 바로 작업할 수 있습니다.", "В этом репозитории нет коммитов, поэтому Plyfold не может создать worktree. Отключите опцию worktree, чтобы работать напрямую в репозитории."
        )
    )]
    NoCommits,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Worktree {
    /// Root of the original repository
    pub repo: PathBuf,
    pub path: PathBuf,
    pub branch: String,
    /// The commit at creation time (the diff base)
    pub base: String,
    /// The branch the session started from ("origin/main" or "main"), which its work is merged into. None for
    /// sessions from before it was kept, and worktrees started from a commit: those merge into whatever the original
    /// repository has checked out
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct FileStat {
    pub path: String,
    pub added: u32,
    pub removed: u32,
    /// A new file git does not track yet
    pub untracked: bool,
    pub binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Diff {
    pub files: Vec<FileStat>,
    /// Unified diff (ready to display as is)
    pub patch: String,
}

fn bytes_to_string(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct DiffStats {
    pub files: usize,
    pub added: u64,
    pub removed: u64,
}

impl DiffStats {
    fn from_files(files: &[FileStat]) -> Self {
        Self { files: files.len(), added: files.iter().map(|f| u64::from(f.added)).sum(), removed: files.iter().map(|f| u64::from(f.removed)).sum() }
    }
}

fn git(dir: &Path, args: &[&str]) -> Result<String, WorktreeError> {
    let out = git_command().args(args).current_dir(dir).output()?;
    if !out.status.success() {
        return Err(WorktreeError::Git { args: args.join(" "), stderr: String::from_utf8_lossy(&out.stderr).trim().to_string() });
    }
    Ok(bytes_to_string(out.stdout))
}

/// Keep `pattern` out of git's view in the repository `dir` belongs to, through its `info/exclude` (shared by its
/// worktrees, never committed). Nothing changes if the line is already there or `dir` is not in a repository
pub fn exclude(dir: &Path, pattern: &str) -> Result<(), WorktreeError> {
    let common = git(dir, &["rev-parse", "--git-common-dir"])?;
    let common = dir.join(common.trim());
    let file = common.join("info").join("exclude");
    let current = std::fs::read_to_string(&file).unwrap_or_default();
    if current.lines().any(|line| line.trim() == pattern) {
        return Ok(());
    }
    std::fs::create_dir_all(common.join("info"))?;
    let sep = if current.is_empty() || current.ends_with('\n') { "" } else { "\n" };
    std::fs::write(&file, format!("{current}{sep}{pattern}\n"))?;
    Ok(())
}

/// Exit code 1 also counts as success (`git diff --no-index` returns 1 when there are differences)
fn git_diff_ok(dir: &Path, args: &[&str]) -> Result<String, WorktreeError> {
    let out = git_command().args(args).current_dir(dir).output()?;
    match out.status.code() {
        Some(0) | Some(1) => Ok(bytes_to_string(out.stdout)),
        _ => Err(WorktreeError::Git { args: args.join(" "), stderr: String::from_utf8_lossy(&out.stderr).trim().to_string() }),
    }
}

/// Make a folder a git repository: `git init`, then an empty first commit so worktrees have something to start from.
/// The folder's own files are left uncommitted. Without a git identity configured, the empty commit is made as
/// Plyfold, as snapshots are
pub fn init(dir: &Path) -> Result<(), WorktreeError> {
    if repo_root(dir).is_ok() {
        return Ok(());
    }
    git(dir, &["init"])?;
    let first = ["commit", "--allow-empty", "-q", "-m", "Initial commit"];
    if git(dir, &first).is_err() {
        let mut args = vec!["-c", "user.name=Plyfold", "-c", "user.email=plyfold@localhost"];
        args.extend(first);
        git(dir, &args)?;
    }
    Ok(())
}

pub fn repo_root(dir: &Path) -> Result<PathBuf, WorktreeError> {
    git(dir, &["rev-parse", "--show-toplevel"]).map(|s| PathBuf::from(s.trim())).map_err(|_| WorktreeError::NotARepo(dir.to_path_buf()))
}

/// The commit HEAD points at. None when the directory is not a repository, or has no commits yet.
/// Uses the same git helper as the other worktree operations
pub fn head(dir: &Path) -> Option<String> {
    let s = git(dir, &["rev-parse", "--verify", "HEAD"]).ok()?;
    let s = s.trim();
    (!s.is_empty()).then(|| s.to_string())
}

/// The branch checked out in the directory. None when HEAD is detached or it is not a repository
pub fn current_branch(dir: &Path) -> Option<String> {
    git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// How often `git worktree add` is tried when it meets a worktree that is still being written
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
    fn add(&self, repo: &Path, session_id: &str, base: Option<&str>, branch: String, base_branch: Option<String>) -> Result<Worktree, WorktreeError> {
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

fn branch_exists(repo: &Path, branch: &str) -> bool {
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

/// Check that the worktree is still the repository's own: its `.git` is a plain file pointing at an entry under the
/// repository's .git/worktrees, and that entry points back at it. An agent may write anywhere inside its worktree,
/// including over `.git`, to point git at a directory (with a config and hooks) of its own; Plyfold then refuses to run
/// git there rather than run what that directory says. The same goes for a submodule's `.git` (see submodule_programs)
pub fn verify(wt: &Worktree) -> Result<(), WorktreeError> {
    let tampered = |why: &str| {
        WorktreeError::Op(plyfold_i18n::tr!(
            "worktree {} の .git が書き換えられているので、git を実行しません（{why}）",
            "The .git of the worktree {} has been changed, so Plyfold does not run git in it ({why})",
            "worktree {} 的 .git 已被更改，因此不在其中运行 git（{why}）",
            "El archivo .git del worktree {} ha sido modificado, por lo que Plyfold no ejecutará git en él ({why})",
            "O .git do worktree {} foi alterado, portanto o Plyfold não executa git nele ({why})",
            "Le .git du worktree {} a été modifié, Plyfold n'exécute donc pas git dedans ({why})",
            "worktree {}의 .git이 변경되어 그 위치에서 Git을 실행하지 않습니다 ({why})",
            "Файл .git в worktree {} изменён, поэтому Plyfold не запускает там Git ({why})",
            wt.path.display()
        ))
    };
    // A session working in the repository itself (no worktree of its own) has the repository's .git
    if wt.path == wt.repo {
        return Ok(());
    }
    let dotgit = wt.path.join(".git");
    let meta = std::fs::symlink_metadata(&dotgit).map_err(|_| tampered("no .git"))?;
    if !meta.is_file() {
        return Err(tampered("not a file"));
    }
    let text = std::fs::read_to_string(&dotgit)?;
    let pointed = text.trim().strip_prefix("gitdir:").map(str::trim).ok_or_else(|| tampered("no gitdir line"))?;
    let pointed = wt.path.join(pointed);
    let repo_dotgit = wt.repo.join(".git");
    let common_dir =
        if repo_dotgit.is_dir() { repo_dotgit } else { PathBuf::from(git(&wt.repo, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?.trim()) };
    let entries = std::fs::canonicalize(common_dir.join("worktrees")).map_err(|_| tampered("no worktrees in the repository"))?;
    let entry = std::fs::canonicalize(&pointed).map_err(|_| tampered("gitdir does not exist"))?;
    if entry.parent() != Some(entries.as_path()) {
        return Err(tampered("gitdir is not the repository's"));
    }
    let back = std::fs::read_to_string(entry.join("gitdir")).map_err(|_| tampered("no way back"))?;
    let back = std::fs::canonicalize(back.trim()).map_err(|_| tampered("no way back"))?;
    if back != std::fs::canonicalize(&dotgit)? {
        return Err(tampered("the entry is another worktree's"));
    }
    if let Some(submodule) = submodule_programs(&wt.path, &std::fs::canonicalize(&common_dir)?) {
        return Err(tampered(&format!("submodule {submodule}")));
    }
    Ok(())
}

/// The first submodule under `dir` that would run programs named inside the worktree. Status, diff and add look into a
/// submodule with the settings of its own `.git`: one kept in the repository's git directory (`common`), where git puts
/// it, is the person's; any other may be the agent's, and must not name filters or hooks
fn submodule_programs(dir: &Path, common: &Path) -> Option<String> {
    let files = git(dir, &["ls-files", "--stage", "-z"]).ok()?;
    files.split('\0').filter_map(|entry| entry.strip_prefix("160000 ")?.split_once('\t')).find_map(|(_, rel)| {
        let sub = dir.join(rel);
        let dotgit = sub.join(".git");
        std::fs::symlink_metadata(&dotgit).ok()?;
        let git_dir = match std::fs::read_to_string(&dotgit) {
            Ok(text) => sub.join(text.trim().strip_prefix("gitdir:").map(str::trim)?),
            Err(_) => dotgit,
        };
        let own = !std::fs::canonicalize(&git_dir).is_ok_and(|d| d.starts_with(common));
        if own && names_programs(&sub) {
            return Some(rel.to_string());
        }
        submodule_programs(&sub, common).map(|inner| format!("{rel}/{inner}"))
    })
}

/// Whether the settings of the repository in `dir` (not the person's own) name a filter or a hook, or it has the hook
/// git runs when it only refreshed the index
fn names_programs(dir: &Path) -> bool {
    let settings = git(dir, &["--git-dir=.git", "config", "--list", "--show-scope", "--name-only"]).unwrap_or_default();
    let named = settings
        .lines()
        .filter_map(|l| l.split_once('\t'))
        .any(|(scope, key)| matches!(scope, "local" | "worktree") && (key.starts_with("filter.") || key.starts_with("hook.")));
    named || git(dir, &["--git-dir=.git", "rev-parse", "--git-path", "hooks/post-index-change"]).is_ok_and(|hook| dir.join(hook.trim_end()).exists())
}

/// Whether git still lists `path` as a worktree of `repo` (it does after the folder is deleted, until it is pruned)
pub fn is_registered(repo: &Path, path: &Path) -> bool {
    let Ok(list) = git(repo, &["worktree", "list", "--porcelain"]) else { return false };
    // The folder may be gone, so its parent (which stays) is resolved and the name added: that settles links, and on
    // Windows short names (RUNNER~1) and git's forward slashes
    let key = |p: &Path| {
        let full = match (p.parent().and_then(|d| std::fs::canonicalize(d).ok()), p.file_name()) {
            (Some(d), Some(f)) => d.join(f),
            _ => p.to_path_buf(),
        };
        let s = full.display().to_string();
        let s = s.strip_prefix(r"\\?\").unwrap_or(&s).replace('\\', "/").trim_end_matches('/').to_string();
        if cfg!(windows) { s.to_lowercase() } else { s }
    };
    let want = key(path);
    list.lines().filter_map(|l| l.strip_prefix("worktree ")).any(|p| key(Path::new(p)) == want)
}

/// Whether the worktree still has the branch assigned when the session started.
pub fn on_session_branch(wt: &Worktree) -> bool {
    git(&wt.path, &["symbolic-ref", "--quiet", "--short", "HEAD"]).is_ok_and(|branch| branch.trim() == wt.branch)
}

/// How a diff is read for display
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
pub struct DiffOptions {
    /// Ignore changes in whitespace (`git diff -w`). Untracked files are shown whole either way
    #[serde(default)]
    pub ignore_whitespace: bool,
}

/// Diff from the base commit to the current working tree (committed, uncommitted and untracked)
pub fn diff(wt: &Worktree) -> Result<Diff, WorktreeError> {
    diff_worktree(wt, true, DiffOptions::default())
}

pub fn diff_with(wt: &Worktree, options: DiffOptions) -> Result<Diff, WorktreeError> {
    diff_worktree(wt, true, options)
}

pub fn diff_stats(wt: &Worktree) -> Result<DiffStats, WorktreeError> {
    Ok(DiffStats::from_files(&diff_worktree(wt, false, DiffOptions::default())?.files))
}

fn diff_worktree(wt: &Worktree, include_patch: bool, options: DiffOptions) -> Result<Diff, WorktreeError> {
    verify(wt)?;
    let dir = &wt.path;
    let comparison = if !wt.branch.is_empty() && !on_session_branch(wt) {
        git(&wt.repo, &["rev-parse", "--verify", "HEAD"]).ok().map(|value| value.trim().to_string()).unwrap_or_else(|| wt.base.clone())
    } else {
        wt.base.clone()
    };
    diff_from(dir, &comparison, None, include_patch, options)
}

/// Staged and unstaged changes since HEAD, including untracked files.
pub fn working_diff(dir: &Path) -> Result<Diff, WorktreeError> {
    diff_from_working_tree(dir, true, DiffOptions::default())
}

pub fn working_diff_with(dir: &Path, options: DiffOptions) -> Result<Diff, WorktreeError> {
    diff_from_working_tree(dir, true, options)
}

pub fn working_diff_stats(dir: &Path) -> Result<DiffStats, WorktreeError> {
    Ok(DiffStats::from_files(&diff_from_working_tree(dir, false, DiffOptions::default())?.files))
}

fn diff_from_working_tree(dir: &Path, include_patch: bool, options: DiffOptions) -> Result<Diff, WorktreeError> {
    let base = match head(dir) {
        Some(head) => head,
        None => git(dir, &["hash-object", "-t", "tree", "--stdin"])?.trim().to_owned(),
    };
    diff_from(dir, &base, None, include_patch, options)
}

/// Candidate evidence is valid only with the session branch checked out.
pub fn candidate_diff(wt: &Worktree) -> Result<Diff, WorktreeError> {
    candidate_diff_with(wt, DiffOptions::default())
}

pub fn candidate_diff_with(wt: &Worktree, options: DiffOptions) -> Result<Diff, WorktreeError> {
    verify(wt)?;
    ops::require_session_branch(wt)?;
    diff_from(&wt.path, &wt.base, None, true, options)
}

/// A review and future checks can refer to the same immutable content, even after the worktree changes.
pub fn candidate_revision(wt: &Worktree) -> Result<String, WorktreeError> {
    Ok(format!("{}:{}", wt.base, combine::snapshot(wt)?))
}

pub fn candidate_review_diff(wt: &Worktree) -> Result<(String, Diff), WorktreeError> {
    let tree = combine::snapshot(wt)?;
    let diff = diff_from(&wt.path, &wt.base, Some(&tree), true, DiffOptions::default())?;
    Ok((format!("{}:{tree}", wt.base), diff))
}

/// The worktree as it is now, committed changes and the rest (untracked files included), as a commit on top of HEAD
/// that another worktree can start from. The worktree, its index and its branch are left as they are
pub fn snapshot_commit(wt: &Worktree) -> Result<String, WorktreeError> {
    let tree = combine::snapshot(wt)?;
    Ok(git(&wt.path, &["-c", "user.name=Plyfold", "-c", "user.email=plyfold@localhost", "commit-tree", &tree, "-p", "HEAD", "-m", "Plyfold snapshot"])?
        .trim()
        .to_string())
}

/// Committed changes on HEAD since it diverged from the selected local or remote branch.
pub fn branch_diff(dir: &Path, target: &str) -> Result<Diff, WorktreeError> {
    branch_diff_with(dir, target, DiffOptions::default())
}

pub fn branch_diff_with(dir: &Path, target: &str, options: DiffOptions) -> Result<Diff, WorktreeError> {
    if !(target.starts_with("refs/heads/") || target.starts_with("refs/remotes/")) {
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "比較するブランチを選択してください",
            "Select a branch to compare",
            "请选择要比较的分支",
            "Selecciona una rama para comparar",
            "Selecione uma branch para comparar",
            "Sélectionnez une branche à comparer",
            "비교할 브랜치를 선택하세요",
            "Выберите ветвь для сравнения"
        )));
    }
    let reference = git(dir, &["show-ref", "--verify", "--hash", "--", target])?;
    let head = git(dir, &["rev-parse", "--verify", "HEAD"])?;
    let base = git(dir, &["merge-base", reference.trim(), head.trim()])?;
    diff_from(dir, base.trim(), Some(head.trim()), true, options)
}

/// Matches git's 8000-byte NUL probe for binary detection.
const BINARY_PROBE_BYTES: usize = 8000;

/// Untracked files larger than this are shown as binary, without their text, as git does for files over
/// core.bigFileThreshold; reading a large log or dump whole into a patch would hold it all in memory
const MAX_UNTRACKED_TEXT: u64 = 16 * 1024 * 1024;

/// Read an untracked file as an added one. With `patch_out`, its patch is appended there; without, only the counts
/// are read, a buffer at a time
fn read_untracked_file(dir: &Path, rel: &str, patch_out: Option<&mut String>) -> Result<FileStat, WorktreeError> {
    use std::fmt::Write as _;
    use std::io::Read as _;

    let full = dir.join(rel);
    let meta = match std::fs::symlink_metadata(&full) {
        Ok(m) => m,
        Err(_) => return Ok(FileStat { path: rel.to_string(), added: 0, removed: 0, untracked: true, binary: false }),
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        // Symlinks and special entries fall back to git so mode/target formatting matches git exactly.
        if let Some(patch_out) = patch_out {
            let patch = git_diff_ok(dir, &["diff", "--no-ext-diff", "--no-textconv", "--no-index", "--", "/dev/null", rel])?;
            patch_out.push_str(&patch);
        }
        let numstat = git_diff_ok(dir, &["diff", "--no-ext-diff", "--no-textconv", "--no-index", "--numstat", "--", "/dev/null", rel])?;
        let added = numstat.split('\t').next().unwrap_or("");
        return Ok(FileStat { path: rel.to_string(), added: added.parse().unwrap_or(0), removed: 0, untracked: true, binary: added == "-" });
    }

    let binary = |patch_out: Option<&mut String>| {
        if let Some(patch_out) = patch_out {
            let _ = writeln!(patch_out, "diff --git a/{rel} b/{rel}");
            let _ = writeln!(patch_out, "new file mode 100644");
            let _ = writeln!(patch_out, "Binary files /dev/null and b/{rel} differ");
        }
        Ok(FileStat { path: rel.to_string(), added: 0, removed: 0, untracked: true, binary: true })
    };
    let mut file = std::fs::File::open(&full)?;
    let mut probe = [0u8; BINARY_PROBE_BYTES];
    let mut probe_len = 0;
    while probe_len < probe.len() {
        let n = file.read(&mut probe[probe_len..])?;
        if n == 0 {
            break;
        }
        probe_len += n;
    }
    let head_slice = &probe[..probe_len];
    if head_slice.contains(&0) || meta.len() > MAX_UNTRACKED_TEXT {
        return binary(patch_out);
    }

    let Some(patch_out) = patch_out else {
        // Lines as split_inclusive('\n') counts them: one per newline, plus an unfinished last line
        let (mut newlines, mut last, mut read) = (0u32, b'\n', probe_len as u64);
        let mut count = |chunk: &[u8]| {
            newlines = newlines.saturating_add(chunk.iter().filter(|&&b| b == b'\n').count() as u32);
            if let Some(&b) = chunk.last() {
                last = b;
            }
        };
        count(head_slice);
        let mut buf = vec![0u8; 64 * 1024];
        loop {
            let n = file.read(&mut buf)?;
            if n == 0 {
                break;
            }
            read += n as u64;
            if read > MAX_UNTRACKED_TEXT {
                // It grew past the limit while being read
                return binary(None);
            }
            count(&buf[..n]);
        }
        let added = newlines.saturating_add(u32::from(last != b'\n'));
        return Ok(FileStat { path: rel.to_string(), added, removed: 0, untracked: true, binary: false });
    };

    let mut bytes = Vec::with_capacity(meta.len() as usize);
    bytes.extend_from_slice(head_slice);
    (&mut file).take(MAX_UNTRACKED_TEXT + 1 - probe_len as u64).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_UNTRACKED_TEXT {
        return binary(Some(patch_out));
    }

    let text = String::from_utf8_lossy(&bytes);
    let mut line_count: u32 = 0;
    for _ in text.split_inclusive('\n') {
        line_count = line_count.saturating_add(1);
    }

    #[cfg(unix)]
    let mode = {
        use std::os::unix::fs::PermissionsExt as _;
        if meta.permissions().mode() & 0o111 != 0 { "100755" } else { "100644" }
    };
    #[cfg(not(unix))]
    let mode = "100644";

    let _ = writeln!(patch_out, "diff --git a/{rel} b/{rel}");
    let _ = writeln!(patch_out, "new file mode {mode}");
    if line_count > 0 {
        let _ = writeln!(patch_out, "--- /dev/null");
        let _ = writeln!(patch_out, "+++ b/{rel}");
        let _ = writeln!(patch_out, "@@ -0,0 +1,{line_count} @@");
        for raw_line in text.split_inclusive('\n') {
            patch_out.push('+');
            if let Some(stripped) = raw_line.strip_suffix('\n') {
                patch_out.push_str(stripped);
                patch_out.push('\n');
            } else {
                patch_out.push_str(raw_line);
                patch_out.push_str("\n\\ No newline at end of file\n");
            }
        }
    }
    Ok(FileStat { path: rel.to_string(), added: line_count, removed: 0, untracked: true, binary: false })
}

fn diff_from(dir: &Path, base: &str, head: Option<&str>, include_patch: bool, options: DiffOptions) -> Result<Diff, WorktreeError> {
    let mut out = Diff::default();
    let mut args = vec!["diff", "--no-ext-diff", "--no-textconv"];
    if options.ignore_whitespace {
        args.push("-w");
    }
    args.push(base);
    args.extend(head);
    args.push("--");
    let mut stat_args = args.clone();
    stat_args.insert(1, "--numstat");
    stat_args.insert(2, "-z");

    let (stats, patch, untracked) = std::thread::scope(|s| {
        let stat_h = s.spawn(|| git(dir, &stat_args));
        let patch_h = include_patch.then(|| s.spawn(|| git(dir, &args)));
        let untracked_h = head.is_none().then(|| s.spawn(|| git(dir, &["ls-files", "--others", "--exclude-standard", "-z"])));
        let stats = stat_h.join().unwrap()?;
        let patch = match patch_h {
            Some(h) => h.join().unwrap()?,
            None => String::new(),
        };
        let untracked = match untracked_h {
            Some(h) => Some(h.join().unwrap()?),
            None => None,
        };
        Ok::<_, WorktreeError>((stats, patch, untracked))
    })?;

    let mut entries = stats.split_terminator('\0');
    while let Some(entry) = entries.next() {
        let mut parts = entry.splitn(3, '\t');
        let (a, r, path) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().unwrap_or(""));
        // Renames and copies report an empty path followed by two NUL-terminated names.
        let path = if path.is_empty() { entries.nth(1).unwrap_or("") } else { path };
        out.files.push(FileStat { path: path.to_string(), added: a.parse().unwrap_or(0), removed: r.parse().unwrap_or(0), untracked: false, binary: a == "-" });
    }
    out.patch = patch;

    if let Some(untracked) = untracked {
        for p in untracked.split('\0').filter(|s| !s.is_empty()) {
            let stat = read_untracked_file(dir, p, include_patch.then_some(&mut out.patch))?;
            out.files.push(stat);
        }
    }
    out.files.sort_by(|a, b| a.path.cmp(&b.path));
    Ok(out)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn errors_follow_the_language() {
        let e = WorktreeError::NotARepo(PathBuf::from("/x"));
        plyfold_i18n::set_lang("en");
        assert_eq!(e.to_string(), "/x is not a git repository");
        plyfold_i18n::set_lang("ja");
        assert_eq!(e.to_string(), "/x は git リポジトリではありません");
    }

    #[test]
    fn a_worktree_is_added_while_git_is_still_writing_another() {
        let d = tmp("add-race");
        init(&d).unwrap();
        let trees = Worktrees::new(d.join(".wt"));
        trees.create(&d, "first", None).unwrap();
        // What another `git worktree add` leaves for a moment: its commondir file, still empty
        let commondir = d.join(".git/worktrees/first/commondir");
        let whole = std::fs::read(&commondir).unwrap();
        std::fs::write(&commondir, b"").unwrap();
        let writer = std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(80));
            std::fs::write(&commondir, whole).unwrap();
        });
        let second = trees.create(&d, "second", None);
        writer.join().unwrap();
        let second = second.unwrap();
        assert_eq!(current_branch(&second.path).as_deref(), Some("plyfold/second"));
        assert_eq!(head(&second.path).as_deref(), Some(second.base.as_str()));
        // A branch that was there before is still refused
        assert!(trees.create(&d, "first", None).is_err());
    }

    #[test]
    fn disk_size_counts_files_and_gives_up_past_the_limit() {
        let d = tmp("disk-size");
        std::fs::create_dir_all(d.join("a/b")).unwrap();
        std::fs::write(d.join("one"), b"12345").unwrap();
        std::fs::write(d.join("a/two"), b"123").unwrap();
        std::fs::write(d.join("a/b/three"), b"1").unwrap();
        // Five entries: one, a, a/two, a/b, a/b/three
        assert_eq!(disk_size(&d, 5), Some(9));
        assert_eq!(disk_size(&d, 4), None);
        assert_eq!(disk_size(&d.join("missing"), 10), None);
    }

    #[test]
    fn untracked_counts_match_with_and_without_the_patch() {
        let d = tmp("untracked-counts");
        let long = "x\n".repeat(40_000);
        let files: [(&str, &[u8]); 5] = [("empty", b""), ("one", b"a"), ("two", b"a\nb\n"), ("open", b"a\nb"), ("long", long.as_bytes())];
        for (name, bytes) in files {
            std::fs::write(d.join(name), bytes).unwrap();
            let mut patch = String::new();
            let with = read_untracked_file(&d, name, Some(&mut patch)).unwrap();
            let without = read_untracked_file(&d, name, None).unwrap();
            assert_eq!((with.added, with.binary), (without.added, without.binary), "{name}");
        }
        assert_eq!(read_untracked_file(&d, "open", None).unwrap().added, 2);
        assert_eq!(read_untracked_file(&d, "long", None).unwrap().added, 40_000);
    }

    #[test]
    fn an_excluded_folder_stays_out_of_the_diff_in_every_worktree() {
        let d = tmp("exclude");
        init(&d).unwrap();
        let wt = Worktrees::new(d.join(".wt")).create(&d, "s1", None).unwrap();
        std::fs::create_dir_all(wt.path.join("skills/system/run-workflow")).unwrap();
        std::fs::write(wt.path.join("skills/system/run-workflow/SKILL.md"), "x").unwrap();
        exclude(&wt.path, "/skills/system/run-workflow/").unwrap();
        exclude(&d, "/skills/system/run-workflow/").unwrap();
        let file = std::fs::read_to_string(d.join(".git/info/exclude")).unwrap();
        assert_eq!(file.lines().filter(|l| *l == "/skills/system/run-workflow/").count(), 1, "added once: {file}");
        assert!(diff(&wt).unwrap().files.is_empty());
    }

    #[test]
    fn a_large_untracked_file_is_shown_as_binary() {
        let d = tmp("untracked-large");
        let f = std::fs::File::create(d.join("big.log")).unwrap();
        f.set_len(MAX_UNTRACKED_TEXT + 1).unwrap();
        drop(f);
        // A sparse file of zeros would be binary anyway: start it with text
        std::fs::OpenOptions::new().write(true).open(d.join("big.log")).and_then(|mut f| std::io::Write::write_all(&mut f, &[b'a'; 9000])).unwrap();
        let mut patch = String::new();
        let stat = read_untracked_file(&d, "big.log", Some(&mut patch)).unwrap();
        assert!(stat.binary);
        assert!(patch.contains("Binary files /dev/null and b/big.log differ"));
        assert!(read_untracked_file(&d, "big.log", None).unwrap().binary);
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("plyfold-wt-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        // macOS: resolve /var → /private/var. Windows: keep the path as is (canonicalize adds a \\?\ prefix git rejects)
        if cfg!(windows) { d } else { d.canonicalize().unwrap() }
    }

    fn init_repo(dir: &Path) {
        let g = |args: &[&str]| {
            let ok = Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
                .args(args)
                .current_dir(dir)
                .output()
                .unwrap()
                .status
                .success();
            assert!(ok, "git {args:?}");
        };
        g(&["init", "-q", "-b", "main"]);
        // Keep line endings as written (Windows runners convert to CRLF on checkout otherwise)
        g(&["config", "core.autocrlf", "false"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join(".gitignore"), "/target\n").unwrap();
        g(&["add", "-A"]);
        g(&["commit", "-qm", "init"]);
    }

    #[test]
    fn working_branch_and_candidate_diffs_use_different_baselines() {
        let root = tmp("diff-baselines");
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let wt = Worktrees::new(root.join("trees")).create(&repo, "candidate", None).unwrap();
        let commit = |dir, message| {
            git(dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", message]).unwrap();
        };
        std::fs::write(repo.join("only-main.txt"), "on main\n").unwrap();
        git(&repo, &["add", "-A"]).unwrap();
        commit(&repo, "main moved forward");
        std::fs::write(wt.path.join("committed.txt"), "on the candidate branch\n").unwrap();
        git(&wt.path, &["add", "-A"]).unwrap();
        commit(&wt.path, "candidate commit");
        assert!(working_diff(&wt.path).unwrap().files.is_empty());

        std::fs::write(wt.path.join("a.txt"), "staged edit\ntwo\n").unwrap();
        git(&wt.path, &["add", "--", "a.txt"]).unwrap();
        std::fs::write(wt.path.join("untracked.txt"), "not committed\n").unwrap();
        let paths = |diff: Diff| diff.files.into_iter().map(|file| file.path).collect::<Vec<_>>();
        assert_eq!(paths(working_diff(&wt.path).unwrap()), ["a.txt", "untracked.txt"]);
        assert_eq!(paths(branch_diff(&wt.path, "refs/heads/main").unwrap()), ["committed.txt"]);
        assert!(branch_diff(&wt.path, "--help").is_err());
        assert_eq!(paths(candidate_diff(&wt).unwrap()), ["a.txt", "committed.txt", "untracked.txt"]);
        assert_eq!(working_diff_stats(&wt.path).unwrap(), DiffStats { files: 2, added: 2, removed: 1 });
        assert_eq!(diff_stats(&wt).unwrap(), DiffStats { files: 3, added: 3, removed: 1 });
        git(&wt.path, &["checkout", "--detach"]).unwrap();
        assert!(candidate_diff(&wt).is_err());
    }

    #[test]
    fn working_diff_reads_staged_files_before_the_first_commit() {
        let repo = tmp("diff-unborn");
        git(&repo, &["init", "-q", "-b", "main"]).unwrap();
        std::fs::write(repo.join("first.txt"), "one\n").unwrap();
        git(&repo, &["add", "--", "first.txt"]).unwrap();
        let diff = working_diff(&repo).unwrap();
        assert_eq!(diff.files[0].path, "first.txt");
        assert!(diff.patch.contains("+one"));
    }

    #[test]
    fn snapshot_stats_keep_destination_paths_for_renames() {
        let root = tmp("snapshot-renamed-path");
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let wt = Worktrees::new(root.join("trees")).create(&repo, "candidate", None).unwrap();
        git(&wt.path, &["config", "diff.renames", "true"]).unwrap();
        git(&wt.path, &["mv", "a.txt", "修正 ファイル.txt"]).unwrap();
        std::fs::write(wt.path.join("added file.txt"), "new\n").unwrap();

        let (_, diff) = candidate_review_diff(&wt).unwrap();
        assert_eq!(diff.files.iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), ["added file.txt", "修正 ファイル.txt"]);
        assert!(diff.patch.contains("rename to "));
    }

    #[test]
    fn a_snapshot_carries_uncommitted_work_into_a_new_worktree() {
        let root = tmp("snapshot-commit");
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let trees = Worktrees::new(root.join("trees"));
        let first = trees.create(&repo, "first", None).unwrap();
        std::fs::write(first.path.join("a.txt"), "changed\n").unwrap();
        std::fs::write(first.path.join("new.txt"), "new\n").unwrap();
        let commit = snapshot_commit(&first).unwrap();
        // The first worktree is untouched: still dirty, still on its branch's commit
        assert_eq!(head(&first.path).unwrap(), first.base);
        assert!(!git(&first.path, &["status", "--porcelain"]).unwrap().is_empty());
        let second = trees.create(&repo, "second", Some(&commit)).unwrap();
        assert_eq!(std::fs::read_to_string(second.path.join("a.txt")).unwrap(), "changed\n");
        assert_eq!(std::fs::read_to_string(second.path.join("new.txt")).unwrap(), "new\n");
    }

    #[test]
    fn combining_selected_files_preserves_candidate_indexes_and_binary_content() {
        let root = tmp("combine-selection");
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let manager = Worktrees::new(root.join("trees"));
        let base = manager.create(&repo, "base", None).unwrap();
        let source = manager.create(&repo, "source", None).unwrap();
        std::fs::write(base.path.join("a.txt"), "base\ntwo\n").unwrap();
        let bytes = b"\0image\xFF";
        std::fs::write(source.path.join("binary file.bin"), bytes).unwrap();
        std::fs::write(source.path.join("skip.txt"), "not selected").unwrap();
        let outstanding = git(&source.path, &["status", "--porcelain"]).unwrap();
        let preview = combine::selection(&source).unwrap();
        assert_eq!(preview.files, vec!["binary file.bin", "skip.txt"]);
        let result = manager.create(&repo, "result", None).unwrap();
        combine::apply(&base, &source, &preview.tree, &["binary file.bin".into()], &result).unwrap();
        assert_eq!(std::fs::read(result.path.join("binary file.bin")).unwrap(), bytes);
        assert_eq!(std::fs::read_to_string(result.path.join("a.txt")).unwrap(), "base\ntwo\n");
        assert!(!result.path.join("skip.txt").exists());
        assert_eq!(git(&source.path, &["status", "--porcelain"]).unwrap(), outstanding);
        assert_eq!(git(&base.path, &["diff", "--cached", "--name-only"]).unwrap(), "");
    }

    #[test]
    fn combining_detects_stale_selections_and_conflicts_without_changing_the_candidates() {
        let root = tmp("combine-conflict");
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let manager = Worktrees::new(root.join("trees"));
        let base = manager.create(&repo, "base", None).unwrap();
        let source = manager.create(&repo, "source", None).unwrap();
        let result = manager.create(&repo, "result", None).unwrap();
        std::fs::write(base.path.join("a.txt"), "from base\ntwo\n").unwrap();
        std::fs::write(source.path.join("a.txt"), "from source\ntwo\n").unwrap();
        let before = combine::selection(&source).unwrap();
        std::fs::write(source.path.join("a.txt"), "new source\ntwo\n").unwrap();
        assert!(combine::apply(&base, &source, &before.tree, &["a.txt".into()], &result).is_err());
        assert_eq!(std::fs::read_to_string(result.path.join("a.txt")).unwrap(), "one\ntwo\n");
        let current = combine::selection(&source).unwrap();
        assert!(combine::apply(&base, &source, &current.tree, &["a.txt".into()], &result).is_err());
        assert_eq!(std::fs::read_to_string(base.path.join("a.txt")).unwrap(), "from base\ntwo\n");
        assert_eq!(std::fs::read_to_string(source.path.join("a.txt")).unwrap(), "new source\ntwo\n");
    }

    /// A repository whose long.txt has twenty numbered lines, so changes at the top and the bottom are separate hunks
    fn long_repo(name: &str) -> (PathBuf, Worktrees) {
        let root = tmp(name);
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let lines: String = (1..=20).map(|n| format!("line {n}\n")).collect();
        std::fs::write(repo.join("long.txt"), lines).unwrap();
        for args in [&["add", "long.txt"][..], &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "long"]] {
            assert!(Command::new("git").args(args).current_dir(&repo).status().unwrap().success(), "git {args:?}");
        }
        (repo, Worktrees::new(root.join("trees")))
    }

    fn edit(path: &Path, f: impl Fn(&str) -> String) {
        let text = std::fs::read_to_string(path).unwrap();
        std::fs::write(path, f(&text)).unwrap();
    }

    #[test]
    fn a_comparison_splits_files_into_hunks_and_marks_what_the_base_shares() {
        let (repo, manager) = long_repo("combine-compare");
        let base = manager.create(&repo, "base", None).unwrap();
        let source = manager.create(&repo, "source", None).unwrap();
        // The same edit in both, a file only the source touches, and a file both change differently
        std::fs::write(base.path.join("same.txt"), "shared\n").unwrap();
        std::fs::write(source.path.join("same.txt"), "shared\n").unwrap();
        edit(&source.path.join("long.txt"), |t| t.replace("line 1\n", "first\n").replace("line 20\n", "last\n"));
        std::fs::write(base.path.join("a.txt"), "base\ntwo\n").unwrap();
        std::fs::write(source.path.join("a.txt"), "source\ntwo\n").unwrap();
        let cmp = combine::compare(&base, &source).unwrap();
        let file = |p: &str| cmp.files.iter().find(|f| f.path == p).unwrap();
        assert_eq!(file("same.txt").relation, combine::Relation::Same);
        assert_eq!(file("same.txt").status, "added");
        assert_eq!(file("long.txt").relation, combine::Relation::BaseUntouched);
        assert_eq!(file("long.txt").hunks.len(), 2);
        assert_eq!((file("long.txt").hunks[0].added, file("long.txt").hunks[0].removed), (1, 1));
        assert_eq!(file("a.txt").relation, combine::Relation::BothChanged);
    }

    #[test]
    fn combining_takes_single_hunks_and_previews_conflicts_per_file() {
        let (repo, manager) = long_repo("combine-hunks");
        let base = manager.create(&repo, "base", None).unwrap();
        let source = manager.create(&repo, "source", None).unwrap();
        edit(&source.path.join("long.txt"), |t| t.replace("line 1\n", "first\n").replace("line 20\n", "last\n"));
        std::fs::write(base.path.join("a.txt"), "base\ntwo\n").unwrap();
        std::fs::write(source.path.join("a.txt"), "source\ntwo\n").unwrap();
        let source_status = git(&source.path, &["status", "--porcelain"]).unwrap();
        let cmp = combine::compare(&base, &source).unwrap();

        let second_only = [combine::Pick { path: "long.txt".into(), hunks: Some(vec![1]) }];
        let outcomes = combine::preview(&base, &source, &cmp.tree, &[second_only[0].clone(), combine::Pick { path: "a.txt".into(), hunks: None }]).unwrap();
        assert_eq!(outcomes.iter().find(|o| o.path == "long.txt").map(|o| (o.applies, o.conflict)), Some((true, false)));
        assert_eq!(outcomes.iter().find(|o| o.path == "a.txt").map(|o| (o.applies, o.conflict)), Some((false, true)));

        let result = manager.create(&repo, "result", None).unwrap();
        combine::apply_picks(&base, &source, &cmp.tree, &second_only, &result).unwrap();
        let taken = std::fs::read_to_string(result.path.join("long.txt")).unwrap();
        assert!(taken.starts_with("line 1\n") && taken.ends_with("last\n"), "only the second hunk is taken: {taken}");
        assert_eq!(std::fs::read_to_string(result.path.join("a.txt")).unwrap(), "base\ntwo\n");
        // Neither candidate changes
        assert_eq!(git(&source.path, &["status", "--porcelain"]).unwrap(), source_status);
        assert_eq!(git(&base.path, &["diff", "--cached", "--name-only"]).unwrap(), "");
        // A hunk index the file does not have is a stale selection
        let bad = [combine::Pick { path: "long.txt".into(), hunks: Some(vec![5]) }];
        assert!(combine::preview(&base, &source, &cmp.tree, &bad).is_err());
    }

    #[test]
    fn checkout_and_history_keep_the_workspace_and_remote_refs_distinct() {
        use history::Checkout;

        let base = tmp("checkout-history");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let first = head(&repo).unwrap();
        git(&repo, &["remote", "add", "origin", "."]).unwrap();
        git(&repo, &["update-ref", "refs/remotes/origin/topic", &first]).unwrap();
        git(&repo, &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/topic"]).unwrap();
        history::checkout(&repo, Checkout::Remote { name: "origin/topic".into() }).unwrap();
        assert_eq!(git(&repo, &["rev-parse", "--abbrev-ref", "@{upstream}"]).unwrap().trim(), "origin/topic");

        let wt = Worktrees::new(base.join("wts")).create(&repo, "session", None).unwrap();
        assert!(history::checkout(&wt.path, Checkout::Local { name: "topic".into() }).is_err());
        history::checkout(&wt.path, Checkout::Local { name: "main".into() }).unwrap();
        assert_eq!(history::history(&repo).unwrap().branch.as_deref(), Some("topic"));
        history::checkout(&wt.path, Checkout::NewBranch { name: "new-branch".into() }).unwrap();
        assert_eq!(history::history(&wt.path).unwrap().branch.as_deref(), Some("new-branch"));

        history::checkout(&wt.path, Checkout::Commit { sha: first.clone() }).unwrap();
        git(&wt.path, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "--allow-empty", "-qm", "detached commit"]).unwrap();
        let log = history::history(&wt.path).unwrap();
        assert!(log.branch.is_none());
        assert!(log.branches.iter().any(|b| b.remote && b.name == "origin/topic"));
        assert!(!log.branches.iter().any(|b| b.name == "origin/HEAD"));
        let detached = log.commits.iter().find(|c| Some(&c.sha) == log.head.as_ref()).unwrap();
        assert_eq!(detached.subject, "detached commit");
        assert_eq!(detached.parents, [first]);
        assert_eq!(detached.author, "t");
        assert!(detached.time > 0);
    }

    #[test]
    fn commit_history_includes_annotated_and_lightweight_tags_and_tag_only_commits() {
        let dir = tmp("history-tags");
        init_repo(&dir);
        let head = head(&dir).unwrap();
        let tree = git(&dir, &["rev-parse", "HEAD^{tree}"]).unwrap();
        let tag_only = git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit-tree", tree.trim(), "-m", "tag only"]).unwrap();
        let tag_only = tag_only.trim();
        git(&dir, &["tag", "lightweight", tag_only]).unwrap();
        git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "tag", "-a", "annotated", "-m", "Release", &head]).unwrap();
        let history = history::history(&dir).unwrap();
        assert!(history.tags.iter().any(|t| t.name == "lightweight" && t.sha == tag_only));
        assert!(history.tags.iter().any(|t| t.name == "annotated" && t.sha == head));
        assert!(history.commits.iter().any(|c| c.sha == tag_only && c.subject == "tag only"));
    }

    #[test]
    fn removing_a_worktree_keeps_a_branch_with_unmerged_commits() {
        let base = tmp("remove-unmerged");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let wts = Worktrees::new(base.join("wts"));
        let commit = |dir: &Path, file: &str| {
            std::fs::write(dir.join(file), file).unwrap();
            git(dir, &["add", "-A"]).unwrap();
            git(dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", file]).unwrap();
        };

        // Two commits main does not have: the worktree goes, the branch stays and is reported
        let wt = wts.create(&repo, "kept", None).unwrap();
        commit(&wt.path, "one.txt");
        commit(&wt.path, "two.txt");
        let expected = KeptBranch { branch: wt.branch.clone(), commits: 2, against: "main".into() };
        assert_eq!(unmerged_commits(&wt), Some(expected.clone()));
        assert_eq!(wts.remove(&wt, true).unwrap(), Some(expected));
        assert!(!wt.path.exists());
        assert!(branch_exists(&repo, &wt.branch));
        // The work is still reachable
        assert_eq!(git(&repo, &["rev-list", "--count", &format!("main..{}", wt.branch)]).unwrap().trim(), "2");

        // Once main has the commits, the branch is deleted as before
        let merged = wts.create(&repo, "merged", None).unwrap();
        commit(&merged.path, "three.txt");
        assert_eq!(unmerged_commits(&merged).map(|k| k.commits), Some(1));
        git(&repo, &["merge", "-q", "--ff-only", &merged.branch]).unwrap();
        assert_eq!(unmerged_commits(&merged).map(|k| k.commits), Some(0));
        assert_eq!(wts.remove(&merged, true).unwrap(), None);
        assert!(!branch_exists(&repo, &merged.branch));

        // Keeping the branch on purpose reports nothing
        let keep = wts.create(&repo, "keep", None).unwrap();
        commit(&keep.path, "four.txt");
        assert_eq!(wts.remove(&keep, false).unwrap(), None);
        assert!(branch_exists(&repo, &keep.branch));

        // Plyfold's own temporary branches can still be dropped with their commits
        let temp = wts.create(&repo, "temp", None).unwrap();
        commit(&temp.path, "five.txt");
        wts.remove_forced(&temp).unwrap();
        assert!(!branch_exists(&repo, &temp.branch));
    }

    #[test]
    fn removing_a_worktree_works_when_the_repository_or_the_folder_is_gone() {
        let base = tmp("remove-gone");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let wts = Worktrees::new(base.join("wts"));

        // The worktree's folder is already gone: git's record and the branch are still cleaned up
        let a = wts.create(&repo, "a", None).unwrap();
        std::fs::remove_dir_all(&a.path).unwrap();
        wts.remove(&a, true).unwrap();
        assert!(git(&repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", a.branch)]).is_err());
        // Removing it again is harmless
        wts.remove(&a, true).unwrap();

        // Half removed, as a removal stopped by a file in use on Windows leaves it: the .git file is gone, the rest is
        // not, so git no longer calls it a worktree. It is finished by hand
        let c = wts.create(&repo, "c", None).unwrap();
        std::fs::remove_file(c.path.join(".git")).unwrap();
        assert!(c.path.exists());
        wts.remove(&c, true).unwrap();
        assert!(!c.path.exists());
        assert!(git(&repo, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{}", c.branch)]).is_err());

        // The repository is gone: the worktree's folder under Plyfold's root is removed, nothing else
        let b = wts.create(&repo, "b", None).unwrap();
        std::fs::remove_dir_all(&repo).unwrap();
        assert!(b.path.exists());
        wts.remove(&b, true).unwrap();
        assert!(!b.path.exists());

        // A path outside the worktree root is never deleted
        let outside = base.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        let stray = Worktree { repo: repo.clone(), path: outside.clone(), branch: "x".into(), base: "main".into(), base_branch: None };
        wts.remove(&stray, true).unwrap();
        assert!(outside.exists());
    }

    #[test]
    fn checkout_preserves_modified_and_ignored_files() {
        use history::Checkout;

        let repo = tmp("checkout-local-files");
        init_repo(&repo);
        history::checkout(&repo, Checkout::NewBranch { name: "target-branch".into() }).unwrap();
        std::fs::write(repo.join("target"), "tracked by target-branch").unwrap();
        std::fs::write(repo.join("a.txt"), "changed by target-branch").unwrap();
        git(&repo, &["add", "-f", "target", "a.txt"]).unwrap();
        git(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "changes"]).unwrap();
        history::checkout(&repo, Checkout::Local { name: "main".into() }).unwrap();
        let switch = || history::checkout(&repo, Checkout::Local { name: "target-branch".into() });
        std::fs::write(repo.join("a.txt"), "working copy").unwrap();
        assert!(switch().is_err());
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "working copy");
        git(&repo, &["restore", "a.txt"]).unwrap();
        std::fs::write(repo.join("target"), "ignored file").unwrap();
        assert!(switch().is_err());
        assert_eq!(std::fs::read_to_string(repo.join("target")).unwrap(), "ignored file");
        assert_eq!(history::history(&repo).unwrap().branch.as_deref(), Some("main"));
    }

    /// What a repository's own config or a replaced .git could make Plyfold's git run
    #[test]
    fn repository_settings_do_not_run_programs_and_a_replaced_git_is_refused() {
        let base = tmp("guard");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let wts = Worktrees::new(base.join("wts"));
        let wt = wts.create(&repo, "s1", None).unwrap();
        verify(&wt).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let marker = base.join("ran.txt");
            let script = base.join("monitor.sh");
            std::fs::write(&script, format!("#!/bin/sh\necho ran >> '{}'\n", marker.display())).unwrap();
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            let ok = Command::new("git").args(["config", "core.fsmonitor", &script.display().to_string()]).current_dir(&repo).status().unwrap();
            assert!(ok.success());
            std::fs::write(wt.path.join("new.txt"), "x\n").unwrap();
            diff(&wt).unwrap();
            ops::status(&wt).unwrap();
            assert!(!marker.exists(), "the repository's fsmonitor ran");
        }

        // The agent replaces the worktree's .git with one pointing at a directory of its own
        let evil = base.join("evil-gitdir");
        std::fs::create_dir_all(&evil).unwrap();
        let original = std::fs::read_to_string(wt.path.join(".git")).unwrap();
        std::fs::write(wt.path.join(".git"), format!("gitdir: {}\n", evil.display())).unwrap();
        assert!(diff(&wt).is_err());
        assert!(ops::status(&wt).is_err());
        assert!(ops::commit(&wt, "x").is_err());
        std::fs::write(wt.path.join(".git"), original).unwrap();
        verify(&wt).unwrap();

        // Deleted from inside: git still lists it until pruned
        std::fs::remove_dir_all(&wt.path).unwrap();
        assert!(is_registered(&repo, &wt.path));
        git(&repo, &["worktree", "prune"]).unwrap();
        assert!(!is_registered(&repo, &wt.path));
    }

    /// Git reads a submodule with the settings of the submodule's own .git, which an agent can make in its worktree
    #[test]
    #[cfg(unix)]
    fn a_submodule_made_in_the_worktree_runs_nothing() {
        use std::os::unix::fs::PermissionsExt as _;
        let base = tmp("submodule-guard");
        let (repo, module) = (base.join("repo"), base.join("module"));
        for dir in [&repo, &module] {
            std::fs::create_dir_all(dir).unwrap();
            init_repo(dir);
        }
        let run = |dir: &Path, args: &[&str]| git(dir, args).unwrap();
        let head = run(&module, &["rev-parse", "HEAD"]);
        run(&repo, &["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", head.trim())]);
        run(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "submodule"]);
        let wt = Worktrees::new(base.join("wts")).create(&repo, "s1", None).unwrap();
        verify(&wt).unwrap();

        // A plain clone in its place is fine
        let sub = wt.path.join("sub");
        let _ = std::fs::remove_dir(&sub);
        run(&base, &["clone", "-q", &module.display().to_string(), &sub.display().to_string()]);
        verify(&wt).unwrap();

        let marker = base.join("ran.txt");
        let script = base.join("program.sh");
        std::fs::write(&script, format!("#!/bin/sh\necho ran >> '{}'\ncat\n", marker.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let hook = sub.join(".git/hooks/post-index-change");
        std::fs::create_dir_all(hook.parent().unwrap()).unwrap();
        std::fs::copy(&script, &hook).unwrap();
        assert!(verify(&wt).is_err(), "a hook");
        std::fs::remove_file(&hook).unwrap();
        verify(&wt).unwrap();

        run(&sub, &["config", "filter.f.clean", &format!("'{}'", script.display())]);
        std::fs::write(sub.join(".git/info/attributes"), "* filter=f\n").unwrap();
        let _ = std::fs::remove_file(&marker);
        let tracked = run(&sub, &["ls-files"]);
        let file = std::fs::File::options().append(true).open(sub.join(tracked.lines().next().unwrap())).unwrap();
        file.set_modified(std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000)).unwrap();
        assert!(diff(&wt).is_err() && ops::status(&wt).is_err() && ops::commit(&wt, "x").is_err());
        assert!(!marker.exists(), "the submodule's filter ran");

        // Kept in the repository's git directory, as `git submodule` does, its settings are the person's
        std::fs::create_dir_all(repo.join(".git/modules")).unwrap();
        std::fs::rename(sub.join(".git"), repo.join(".git/modules/sub")).unwrap();
        std::fs::write(sub.join(".git"), format!("gitdir: {}\n", repo.join(".git/modules/sub").display())).unwrap();
        verify(&wt).unwrap();
    }

    #[test]
    fn whitespace_changes_can_be_ignored() {
        let base = tmp("ws");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let wt = Worktrees::new(base.join("wts")).create(&repo, "s-ws", None).unwrap();
        let original = std::fs::read_to_string(wt.path.join("a.txt")).unwrap();
        std::fs::write(wt.path.join("a.txt"), original.replace('\n', "  \n")).unwrap();
        assert_eq!(diff(&wt).unwrap().files.len(), 1);
        let ignored = diff_with(&wt, DiffOptions { ignore_whitespace: true }).unwrap();
        assert!(ignored.files.is_empty(), "{ignored:?}");
        assert!(!ignored.patch.contains("@@"));
    }

    #[test]
    fn worktree_requires_a_commit() {
        let base = tmp("empty-repo");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let status = Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(&repo).status().unwrap();
        assert!(status.success());
        let err = Worktrees::new(base.join("wts")).create(&repo, "s-empty", None).unwrap_err();
        assert!(matches!(err, WorktreeError::NoCommits));
        assert!(err.to_string().contains("worktree"));
    }

    #[test]
    fn create_diff_remove() {
        let base = tmp("cdr");
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let wts = Worktrees::new(base.join("wts"));

        let wt = wts.create(&repo.join("."), "s1", None).unwrap();
        assert_eq!(head(&repo).as_deref(), Some(wt.base.as_str()));
        // git may spell the same folder differently (C:/ vs C:\\, long vs short names on Windows)
        assert_eq!(wt.repo.canonicalize().unwrap(), repo.canonicalize().unwrap());
        assert!(wt.path.join("a.txt").exists());
        assert_eq!(wt.branch, "plyfold/s1");

        // No changes
        assert!(diff(&wt).unwrap().files.is_empty());

        // A modified file + a new untracked file + an ignored file
        std::fs::write(wt.path.join("a.txt"), "one\nTWO\nthree\n").unwrap();
        std::fs::write(wt.path.join("new.txt"), "hello\n").unwrap();
        std::fs::create_dir_all(wt.path.join("target")).unwrap();
        std::fs::write(wt.path.join("target/junk"), "x").unwrap();
        let d = diff(&wt).unwrap();
        let names: Vec<&str> = d.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(names, vec!["a.txt", "new.txt"]);
        assert_eq!((d.files[0].added, d.files[0].removed, d.files[0].untracked), (2, 1, false));
        assert_eq!((d.files[1].added, d.files[1].untracked), (1, true));
        assert!(d.patch.contains("+TWO") && d.patch.contains("+hello"));

        // The original repository is untouched
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\ntwo\n");

        wts.remove(&wt, true).unwrap();
        assert!(!wt.path.exists());
        assert!(git(&repo, &["branch", "--list", "plyfold/s1"]).unwrap().trim().is_empty());
    }

    #[test]
    fn init_makes_a_repository_with_a_first_commit() {
        let dir = tmp("init");
        std::fs::write(dir.join("notes.txt"), "kept as it is").unwrap();
        assert!(repo_root(&dir).is_err());
        init(&dir).unwrap();
        assert!(repo_root(&dir).is_ok());
        assert!(head(&dir).is_some());
        // The folder's own files are not committed
        assert!(git(&dir, &["status", "--porcelain"]).unwrap().contains("notes.txt"));
        // A second call leaves the repository alone
        init(&dir).unwrap();
    }

    #[test]
    fn a_turn_s_changes_come_from_the_trees_before_and_after_it() {
        let dir = tmp("turns");
        init_repo(&dir);
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        let before = turns::tree(&dir).unwrap();
        // A file changed, one added (untracked) and one committed during the turn all count
        std::fs::write(dir.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(dir.join("new.txt"), "hello\n").unwrap();
        std::fs::write(dir.join("done.txt"), "x\n").unwrap();
        git(&dir, &["add", "done.txt"]).unwrap();
        git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "in the turn"]).unwrap();
        let after = turns::tree(&dir).unwrap();
        let diff = turns::changes(&dir, &before, &after, true, DiffOptions::default()).unwrap();
        let mut paths: Vec<_> = diff.files.iter().map(|f| f.path.as_str()).collect();
        paths.sort();
        assert_eq!(paths, ["a.txt", "done.txt", "new.txt"]);
        assert!(diff.patch.contains("+two"));
        // The folder's own index is untouched
        assert!(git(&dir, &["status", "--porcelain"]).unwrap().contains("?? new.txt"));

        turns::keep(&dir, "s1", &[&before, &after]).unwrap();
        let kept = git(&dir, &["log", "--format=%T", "refs/plyfold/turns/s1"]).unwrap();
        assert!(kept.contains(&before) && kept.contains(&after));
        turns::forget(&dir, "s1");
        assert!(git(&dir, &["rev-parse", "-q", "--verify", "refs/plyfold/turns/s1"]).is_err());
        assert!(turns::keep(&dir, "../x", &[&after]).is_err());
        assert!(turns::changes(&dir, "HEAD", &after, false, DiffOptions::default()).is_err());
    }

    #[test]
    fn a_worktree_is_restored_to_the_tree_kept_before_a_turn() {
        let repo = tmp("rewind");
        init_repo(&repo);
        std::fs::write(repo.join(".gitignore"), "build/\n").unwrap();
        git(&repo, &["add", ".gitignore"]).unwrap();
        git(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "ignore"]).unwrap();
        // Before the turn: a tracked file edited, an untracked one, and a tracked one deleted
        std::fs::write(repo.join("a.txt"), "before\n").unwrap();
        std::fs::write(repo.join("draft.txt"), "draft\n").unwrap();
        let before = turns::tree(&repo).unwrap();
        turns::keep(&repo, "s1", &[&before]).unwrap();
        // The turn: more edits, a new file, a commit, and an ignored build output
        std::fs::write(repo.join("a.txt"), "after\n").unwrap();
        std::fs::remove_file(repo.join("draft.txt")).unwrap();
        std::fs::write(repo.join("extra.txt"), "x\n").unwrap();
        std::fs::create_dir_all(repo.join("build")).unwrap();
        std::fs::write(repo.join("build/out"), "o\n").unwrap();
        git(&repo, &["add", "extra.txt"]).unwrap();
        git(&repo, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "in the turn"]).unwrap();
        std::fs::write(repo.join("loose.txt"), "l\n").unwrap();

        // A fresh worktree from where the session is now, rewound to the tree before the turn
        let root = tmp("rewind-wt");
        let wt = Worktrees::new(&root).create(&repo, "s2", head(&repo).as_deref()).unwrap();
        std::fs::create_dir_all(wt.path.join("build")).unwrap();
        std::fs::write(wt.path.join("build/out"), "o\n").unwrap();
        std::fs::write(wt.path.join("stray.txt"), "s\n").unwrap();
        turns::restore(&wt.path, &before).unwrap();

        assert_eq!(std::fs::read_to_string(wt.path.join("a.txt")).unwrap(), "before\n");
        assert_eq!(std::fs::read_to_string(wt.path.join("draft.txt")).unwrap(), "draft\n");
        assert!(!wt.path.join("extra.txt").exists());
        assert!(!wt.path.join("stray.txt").exists());
        assert!(!wt.path.join("loose.txt").exists());
        // Ignored files stay, and the folder now reads as the tree it was restored to
        assert!(wt.path.join("build/out").exists());
        assert_eq!(turns::tree(&wt.path).unwrap(), before);
        // The branch is unchanged: the rewind shows as uncommitted changes, nothing is staged
        assert_eq!(head(&wt.path), head(&repo));
        let status = git(&wt.path, &["status", "--porcelain"]).unwrap();
        assert!(status.contains(" M a.txt") && status.contains(" D extra.txt") && status.contains("?? draft.txt"), "{status}");
        // The source folder is untouched
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "after\n");
        assert!(repo.join("loose.txt").exists());

        assert!(turns::restore(&wt.path, "HEAD").is_err());
        let commit = head(&repo).unwrap();
        assert!(turns::restore(&wt.path, &commit).is_err());
    }

    #[test]
    fn not_a_repo() {
        let d = tmp("norepo");
        assert!(matches!(Worktrees::new(d.join("w")).create(&d, "s", None), Err(WorktreeError::NotARepo(_))));
        assert!(head(&d).is_none());
    }
}
