//! One git worktree per session, and its diff
//!
//! Each agent gets its own working directory, so agents touching the same repository do not collide.
//! Diffs come from git rather than ACP diffs (Codex and OpenCode do not return diffs).

pub mod combine;
pub mod config;
mod diff;
pub mod edit;
pub mod explore;
pub mod github;
pub mod history;
pub mod include;
mod manage;
pub mod ops;
mod pinned;
pub mod pr;
pub mod remote;
pub mod search;
pub mod start;
pub mod trust;
pub mod turns;

#[cfg(test)]
mod tests;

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
/// --no-ext-diff and --no-textconv. Hooks still run for commit, merge and push, as they do for the git CLI, and so do
/// filters, credential helpers and the like: a repository that brings such programs itself is not used until the person
/// trusts it (see trust), and a worktree whose `.git` was replaced is refused before those run (see verify). To run it in a
/// folder, use `git_in`
pub fn git_command() -> Command {
    let mut c = command("git");
    c.args(["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"]);
    c
}

/// Whether a program is on the PATH
pub(crate) fn has_program(program: &str) -> bool {
    which::which(program).is_ok()
}

use diff::diff_from;
pub use diff::{
    Diff, DiffOptions, DiffStats, FileStat, branch_diff, branch_diff_with, candidate_diff, candidate_diff_with, candidate_review_diff, candidate_revision,
    diff, diff_stats, diff_with, working_diff, working_diff_stats, working_diff_with,
};
use manage::branch_exists;
pub use manage::{KeptBranch, Worktrees, disk_size, uncommitted_files, unmerged_commits};
pub use ops::WtStatus;
pub use pinned::git_in;

use std::path::{Path, PathBuf};
use std::process::Command;

use serde::{Deserialize, Serialize};

/// Canonicalizes a path. On Windows this drops the verbatim prefix (`\\?\C:\...`): git cannot
/// create worktrees under such paths, and agents see the path in the prompt.
pub fn plain_canonical(p: &Path) -> Option<PathBuf> {
    let dir = std::fs::canonicalize(p).ok()?;
    match dir.to_str().and_then(|d| d.strip_prefix(r"\\?\")) {
        Some(plain) if !plain.starts_with("UNC\\") => Some(PathBuf::from(plain)),
        _ => Some(dir),
    }
}

/// Whether a file made at `path` ends up inside `root`: the branch checked out there may hold a link that leads out of
/// it, on the way or at the path itself (also one to nothing yet)
pub fn stays_inside(root: &Path, path: &Path) -> bool {
    let Ok(root) = std::fs::canonicalize(root) else { return false };
    path.ancestors()
        .find(|p| std::fs::symlink_metadata(p).is_ok())
        .and_then(|there| std::fs::canonicalize(there).ok())
        .is_some_and(|real| real.starts_with(root))
}

#[derive(Debug, thiserror::Error)]
pub enum WorktreeError {
    #[error("{}", plyfold_i18n::tr!("git {} に失敗しました: {}", "git {} failed: {}", "git {} 失败：{}", "git {} falló: {}", "git {} falhou: {}", "Échec de git {} : {}", "git {0} 실패: {1}", "git {0} не удалось: {1}", .args, .stderr))]
    Git { args: String, stderr: String },
    #[error("{}", plyfold_i18n::tr!("git を実行できません: {}", "Cannot run git: {}", "无法运行 git：{}", "No se puede ejecutar git: {}", "Não é possível executar git: {}", "Impossible d'exécuter git : {}", "git: {0}를 실행할 수 없습니다", "Невозможно запустить git: {0}", .0))]
    Io(#[from] std::io::Error),
    #[error("{}", plyfold_i18n::tr!("{} は git リポジトリではありません", "{} is not a git repository", "{} 不是 git 仓库", "{} no es un repositorio git", "{} não é um repositório git", "{} n'est pas un dépôt git", "{0}은 Git 저장소가 아닙니다", "{0} не является репозиторием Git", .0.display()))]
    NotARepo(PathBuf),
    #[error("{}", plyfold_i18n::tr!("{} の Git の設定を読み取れません", "Cannot read the Git settings of {}", "无法读取 {} 的 Git 设置", "No se puede leer la configuración de Git de {}", "Não é possível ler as configurações do Git de {}", "Impossible de lire les réglages Git de {}", "{}의 Git 설정을 읽을 수 없습니다", "Не удаётся прочитать настройки Git в {}", .0.display()))]
    Unreadable(PathBuf),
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

/// Read a small text file that a repository brings. A link in it may lead to a pipe or a device, which has no end
fn read_settings(path: &Path) -> std::io::Result<String> {
    let meta = std::fs::metadata(path)?;
    if !meta.is_file() || meta.len() > 1024 * 1024 {
        return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "not a file of at most 1 MB"));
    }
    std::fs::read_to_string(path)
}

fn bytes_to_string(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn git(dir: &Path, args: &[&str]) -> Result<String, WorktreeError> {
    let out = git_in(dir).args(args).output()?;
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
    let out = git_in(dir).args(args).output()?;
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
    init_new(dir)
}

/// `init` for a folder that was just made: it becomes a repository of its own even inside another one
pub fn init_new(dir: &Path) -> Result<(), WorktreeError> {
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
    // Only the line's end goes: a folder's name may end with a space
    git(dir, &["rev-parse", "--show-toplevel"]).map(|s| PathBuf::from(s.trim_end_matches(['\r', '\n']))).map_err(|_| WorktreeError::NotARepo(dir.to_path_buf()))
}

/// The commit HEAD points at. None when the directory is not a repository, or has no commits yet.
/// Uses the same git helper as the other worktree operations
pub fn head(dir: &Path) -> Option<String> {
    let s = git(dir, &["rev-parse", "--verify", "HEAD"]).ok()?;
    let s = s.trim();
    (!s.is_empty()).then(|| s.to_string())
}

/// Which repository `dir` is a copy of, by its origin: the same for every way to write its address (HTTPS, SSH, a login,
/// ".git"), and with no login in it. None without an origin, or when that is a folder
pub fn origin_key(dir: &Path) -> Option<String> {
    address_key(git(dir, &["config", "--get", "remote.origin.url"]).ok()?.trim())
}

fn address_key(url: &str) -> Option<String> {
    let (rest, scp) = match url.split_once("://") {
        Some(("file", _)) => return None,
        Some((_, rest)) => (rest, false),
        None => (url, true),
    };
    let (host, path) = rest.split_once(if scp { ':' } else { '/' })?;
    let host = host.rsplit('@').next()?.split(':').next()?;
    // "C:\\repo" and "../repo:x" are folders
    if host.len() < 2 || host.contains(['/', '\\']) {
        return None;
    }
    let path = path.trim_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    (!path.is_empty()).then(|| format!("{}/{path}", host.to_ascii_lowercase()))
}

/// The branch checked out in the directory. None when HEAD is detached or it is not a repository
pub fn current_branch(dir: &Path) -> Option<String> {
    git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// How often `git worktree add` is tried when it meets a worktree that is still being written
/// Check that the worktree is still the repository's own: its `.git` is a plain file pointing at an entry under the
/// repository's .git/worktrees, and that entry points back at it. An agent may write anywhere inside its worktree,
/// including over `.git`, to point git at a directory (with a config and hooks) of its own; Plyfold then refuses to run
/// git there rather than run what that directory says. The same goes for a submodule's `.git` (see submodule_programs).
/// Git run in the worktree from then on uses the entry checked here, whatever `.git` says by then (see pinned)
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
    pinned::remember(&wt.path, &entry);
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
        if own && trust::names_programs(&sub) {
            return Some(rel.to_string());
        }
        submodule_programs(&sub, common).map(|inner| format!("{rel}/{inner}"))
    })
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
/// The worktree as it is now, committed changes and the rest (untracked files included), as a commit on top of HEAD
/// that another worktree can start from. The worktree, its index and its branch are left as they are
pub fn snapshot_commit(wt: &Worktree) -> Result<String, WorktreeError> {
    let tree = combine::snapshot(wt)?;
    Ok(git(&wt.path, &["-c", "user.name=Plyfold", "-c", "user.email=plyfold@localhost", "commit-tree", &tree, "-p", "HEAD", "-m", "Plyfold snapshot"])?
        .trim()
        .to_string())
}

#[cfg(test)]
mod origin_tests {
    #[test]
    fn one_repository_has_one_key_however_its_address_is_written() {
        for url in ["https://github.com/Me/app.git", "https://me:token@GitHub.com/Me/app/", "git@github.com:Me/app.git", "ssh://git@github.com:22/Me/app"] {
            assert_eq!(super::address_key(url).as_deref(), Some("github.com/Me/app"), "{url}");
        }
        for folder in ["file:///code/app", "/code/app", "../app", "C:\\code\\app", ""] {
            assert_eq!(super::address_key(folder), None, "{folder}");
        }
    }
}
