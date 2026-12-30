//! Branch, commits and the remote for a session's working directory (a worktree or the repository itself):
//! where the branch stands against its base and its upstream, recent commits, and fetch / push / pull / PR status.
//!
//! - Network commands never wait for input: no terminal prompts (`GIT_TERMINAL_PROMPT=0`, stdin closed) and a time
//!   limit, so a missing credential fails instead of hanging the app
//! - Remote URLs are shown without any user name or token they may contain

use std::io::Read;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::WorktreeError;

const NETWORK_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_COMMITS: usize = 30;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Commit {
    pub sha: String,
    pub subject: String,
    pub author: String,
    /// Unix seconds
    pub time: i64,
    /// Already on the upstream branch
    pub pushed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct GitInfo {
    /// Current branch (None for a detached HEAD)
    pub branch: Option<String>,
    /// What the branch is compared with (the branch it will be merged into, e.g. "main")
    pub base: Option<String>,
    pub ahead_base: u32,
    pub behind_base: u32,
    /// Upstream branch ("origin/plyfold/…"); None until the branch is pushed
    pub upstream: Option<String>,
    /// The upstream the branch was pushed to, when it has since been deleted on the remote (typically after its pull
    /// request was merged). Its commits are then not counted as unpushed
    pub upstream_gone: Option<String>,
    /// Against the upstream, as of the last fetch
    pub ahead: u32,
    pub behind: u32,
    /// Files with uncommitted changes (including untracked)
    pub changed: u32,
    /// Commits on the branch that are not in the base (newest first). Without a base, the latest few
    pub commits: Vec<Commit>,
    /// The origin remote's URL without credentials
    pub remote_url: Option<String>,
    /// Web page of the repository (GitHub and similar hosts), for links
    pub web_url: Option<String>,
    /// When the remote was last fetched (unix seconds)
    pub fetched_at: Option<i64>,
    /// A merge or rebase that stopped on conflicts in this checkout, until it is finished or aborted
    pub conflict: Option<Conflict>,
}

/// A merge or rebase that stopped part way, waiting for its conflicts to be resolved or for it to be aborted
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Conflict {
    /// "merge" or "rebase"
    pub operation: String,
    /// Files that still have unresolved conflicts (relative to the checkout). Empty once all are resolved and staged
    pub files: Vec<String>,
}

/// A pull that stopped on conflicts and was left for someone to resolve
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Stopped {
    pub conflict: Conflict,
    /// What git printed, without credentials and cut to a few thousand characters
    pub output: String,
}

/// What to do when a pull with rebase stops on conflicts
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OnConflict {
    /// Abort the rebase, so the checkout is as it was (someone's own checkout)
    Abort,
    /// Leave the conflict in place to be resolved (a session's worktree)
    Keep,
}

const MAX_OUTPUT: usize = 8 * 1024;

/// The merge or rebase in progress in a checkout, if any
pub fn conflict(dir: &Path) -> Option<Conflict> {
    let paths = git(dir, &["rev-parse", "--git-path", "MERGE_HEAD", "--git-path", "rebase-merge", "--git-path", "rebase-apply"]).ok()?;
    let exists = |line: &str| {
        let p = Path::new(line.trim());
        if p.is_absolute() { p.exists() } else { dir.join(p).exists() }
    };
    let mut lines = paths.lines();
    let (merge, rebase_merge, rebase_apply) = (lines.next().is_some_and(exists), lines.next().is_some_and(exists), lines.next());
    // rebase-apply is also where `git am` keeps its state; an `applying` file inside it marks that, which is not ours
    let rebase_apply = rebase_apply.is_some_and(|p| exists(p) && !exists(&format!("{}/applying", p.trim())));
    let operation = if rebase_merge || rebase_apply {
        "rebase"
    } else if merge {
        "merge"
    } else {
        return None;
    };
    let files = git(dir, &["diff", "--no-ext-diff", "--no-textconv", "--name-only", "--diff-filter=U", "-z"])
        .unwrap_or_default()
        .split_terminator('\0')
        .map(str::to_string)
        .collect();
    Some(Conflict { operation: operation.into(), files })
}

/// Undo the merge or rebase in progress (merge --abort / rebase --abort), putting the checkout back as it was before
pub fn abort(dir: &Path) -> Result<(), WorktreeError> {
    let Some(c) = conflict(dir) else {
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "中止するマージやリベースはありません",
            "No merge or rebase is in progress",
            "没有正在进行的合并或变基",
            "No hay ninguna fusión ni rebase en curso",
            "Não há mesclagem nem rebase em andamento",
            "Aucune fusion ni aucun rebase n'est en cours",
            "진행 중인 병합이나 리베이스가 없습니다",
            "Нет незавершённого слияния или перебазирования"
        )));
    };
    git(dir, &[c.operation.as_str(), "--abort"]).map(|_| ())
}

/// Cut git's output to what helps: without credentials, and at most MAX_OUTPUT bytes (on a character boundary)
fn trim_output(out: &[u8], err: &[u8]) -> String {
    let text = redact(format!("{}\n{}", String::from_utf8_lossy(out).trim(), String::from_utf8_lossy(err).trim()).trim());
    if text.len() <= MAX_OUTPUT {
        return text;
    }
    let mut end = MAX_OUTPUT;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n…", &text[..end])
}

/// Bring in the upstream's new commits by replaying this branch's own commits on top of them (pull --rebase), for a
/// branch where both sides have moved. Refused with uncommitted changes, or while a merge or rebase is in progress.
/// When the replay conflicts, the rebase is aborted (Abort: the checkout is as before, and the error names the
/// conflicted files) or left in place (Keep: returned, with git's output)
pub fn pull_rebase(dir: &Path, on_conflict: OnConflict) -> Result<Option<Stopped>, WorktreeError> {
    need_upstream(dir)?;
    if conflict(dir).is_some() {
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "マージかリベースが途中で止まっています。先に終えるか中止してください",
            "A merge or rebase is still in progress. Finish or abort it first",
            "有合并或变基尚未完成。请先完成或中止它",
            "Hay una fusión o un rebase en curso. Termínalo o cancélalo primero",
            "Há uma mesclagem ou um rebase em andamento. Conclua ou cancele primeiro",
            "Une fusion ou un rebase est en cours. Terminez-le ou annulez-le d'abord",
            "병합이나 리베이스가 아직 진행 중입니다. 먼저 끝내거나 중단하세요",
            "Слияние или перебазирование ещё не завершено. Сначала завершите или отмените его"
        )));
    }
    if !git(dir, &["status", "--porcelain"])?.trim().is_empty() {
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "コミットしていない変更があります。先にコミットしてください",
            "There are uncommitted changes. Commit them first",
            "有未提交的更改。请先提交",
            "Hay cambios sin confirmar. Haz commit primero",
            "Há alterações não commitadas. Faça commit primeiro",
            "Il y a des modifications non committées. Committez-les d'abord",
            "커밋하지 않은 변경 사항이 있습니다. 먼저 커밋하세요",
            "Есть незакоммиченные изменения. Сначала сделайте коммит"
        )));
    }
    let args = ["-c", "core.editor=true", "pull", "--rebase", "--no-autostash"];
    let (status, out, err) = run_network_raw("git", dir, &args)?;
    if status.success() {
        return Ok(None);
    }
    let output = trim_output(&out, &err);
    let Some(conflict) = conflict(dir) else {
        // It failed before replaying anything (the network, say): nothing to resolve
        return Err(WorktreeError::Git { args: format!("git {}", args.join(" ")), stderr: output });
    };
    if on_conflict == OnConflict::Keep {
        return Ok(Some(Stopped { conflict, output }));
    }
    let _ = git(dir, &["rebase", "--abort"]);
    let files = conflict.files.join(", ");
    Err(WorktreeError::Op(plyfold_i18n::tr!(
        "リモートの変更とぶつかったので、リベースを中止して元に戻しました。競合したファイル: {files}\n{output}",
        "The remote's changes conflict with this branch, so the rebase was aborted and the branch is as it was. Conflicted files: {files}\n{output}",
        "远程的更改与此分支冲突，因此已中止变基并恢复原状。冲突的文件：{files}\n{output}",
        "Los cambios del remoto entran en conflicto con esta rama, así que se canceló el rebase y la rama quedó como estaba. Archivos en conflicto: {files}\n{output}",
        "As alterações do remoto entram em conflito com esta branch, então o rebase foi cancelado e a branch ficou como estava. Arquivos em conflito: {files}\n{output}",
        "Les modifications du dépôt distant sont en conflit avec cette branche : le rebase a été annulé et la branche est restée telle quelle. Fichiers en conflit : {files}\n{output}",
        "원격의 변경 사항이 이 브랜치와 충돌하여 리베이스를 중단하고 원래대로 되돌렸습니다. 충돌한 파일: {files}\n{output}",
        "Изменения в удалённом репозитории конфликтуют с этой веткой, поэтому перебазирование отменено и ветка осталась прежней. Файлы с конфликтами: {files}\n{output}"
    )))
}

fn need_upstream(dir: &Path) -> Result<(), WorktreeError> {
    if git(dir, &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).is_err() {
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "このブランチはまだ push していないので、取ってくる先がありません",
            "This branch hasn't been pushed yet, so there is nothing to pull from",
            "此分支尚未推送，没有可拉取的来源",
            "Esta rama aún no se ha enviado con push, por lo que no hay nada de donde hacer pull",
            "Esta branch ainda não foi enviada por push, portanto não há de onde fazer pull",
            "Cette branche n'a pas encore été poussée, il n'y a donc rien à récupérer",
            "이 브랜치는 아직 푸시되지 않았으므로, 가져올 것이 아무것도 없습니다.",
            "Эта ветка ещё не отправлена, поэтому получать изменения неоткуда."
        )));
    }
    Ok(())
}

fn git(dir: &Path, args: &[&str]) -> Result<String, WorktreeError> {
    let out = crate::git_in(dir).args(args).stdin(Stdio::null()).output()?;
    if !out.status.success() {
        return Err(WorktreeError::Git { args: args.join(" "), stderr: String::from_utf8_lossy(&out.stderr).trim().to_string() });
    }
    Ok(String::from_utf8(out.stdout).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

/// Run a command that may talk to the network: no prompts, and killed after the time limit
pub(crate) fn run_network(program: &str, dir: &Path, args: &[&str]) -> Result<String, WorktreeError> {
    let (status, out, err) = run_network_raw(program, dir, args)?;
    if !status.success() {
        return Err(WorktreeError::Git { args: format!("{program} {}", args.join(" ")), stderr: redact(String::from_utf8_lossy(&err).trim()) });
    }
    Ok(String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

/// As run_network, but a failed command is not an error: its exit status, stdout and stderr come back as they are
fn run_network_raw(program: &str, dir: &Path, args: &[&str]) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>), WorktreeError> {
    run_network_within(program, dir, args, NETWORK_TIMEOUT)
}

/// How much of a command's output is held in memory. The rest is read and dropped, so the command still ends
#[derive(Debug, Clone, Copy)]
pub(crate) enum Keep {
    All,
    First(usize),
    Last(usize),
}

/// As run_network_raw, holding no more of stdout than `keep`
pub(crate) fn run_network_bounded(program: &str, dir: &Path, args: &[&str], keep: Keep) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>), WorktreeError> {
    run_network_keeping(program, dir, args, NETWORK_TIMEOUT, keep)
}

fn read_keeping(mut from: impl Read, keep: Keep) -> Vec<u8> {
    let mut held = Vec::new();
    let mut buf = [0u8; 16 * 1024];
    loop {
        let n = match from.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        match keep {
            Keep::All => held.extend_from_slice(&buf[..n]),
            Keep::First(max) => held.extend_from_slice(&buf[..n.min(max - held.len())]),
            Keep::Last(max) => {
                held.extend_from_slice(&buf[..n]);
                // Dropped in large pieces: moving the rest up at every read would be slow
                if held.len() > max.saturating_mul(2) {
                    held.drain(..held.len() - max);
                }
            }
        }
    }
    if let Keep::Last(max) = keep {
        held.drain(..held.len().saturating_sub(max));
    }
    held
}

/// Fetch one remote, giving up after `limit`. For a quick look before a session starts, where offline is normal
pub(crate) fn fetch_within(dir: &Path, remote: &str, limit: Duration) -> Result<(), WorktreeError> {
    let (status, _, err) = run_network_within("git", dir, &["fetch", "--quiet", "--prune", "--", remote], limit)?;
    if !status.success() {
        return Err(WorktreeError::Git { args: format!("fetch {remote}"), stderr: redact(String::from_utf8_lossy(&err).trim()) });
    }
    Ok(())
}

fn run_network_within(program: &str, dir: &Path, args: &[&str], limit: Duration) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>), WorktreeError> {
    run_network_keeping(program, dir, args, limit, Keep::All)
}

fn run_network_keeping(
    program: &str,
    dir: &Path,
    args: &[&str],
    limit: Duration,
    keep: Keep,
) -> Result<(std::process::ExitStatus, Vec<u8>, Vec<u8>), WorktreeError> {
    let mut cmd = crate::pinned::command_in(program, dir);
    let mut child = cmd
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let mut out = Vec::new();
    let mut err = Vec::new();
    let status = std::thread::scope(|s| -> Result<std::process::ExitStatus, WorktreeError> {
        let out_handle = s.spawn(|| stdout.map(|o| read_keeping(o, keep)).unwrap_or_default());
        let err_handle = s.spawn(|| {
            let mut buf = Vec::new();
            if let Some(mut e) = stderr {
                let _ = e.read_to_end(&mut buf);
            }
            buf
        });
        let started = Instant::now();
        let mut wait_ms = 2u64;
        let status = loop {
            if let Some(st) = child.try_wait()? {
                break st;
            }
            if started.elapsed() > limit {
                let _ = child.kill();
                let _ = child.wait();
                return Err(WorktreeError::Op(plyfold_i18n::tr!(
                    "{program} {} が {} 秒たっても終わらないので止めました",
                    "Stopped {program} {} after {} seconds",
                    "{program} {} 超过 {} 秒未结束，已停止",
                    "Se detuvo {program} {} después de {} segundos",
                    "{program} {} foi interrompido após {} segundos",
                    "{program} {} arrêté après {} secondes",
                    "{program} {}을 {}초 후에 중지했습니다",
                    "Команда {program} {} остановлена через {} сек.",
                    args.first().copied().unwrap_or(""),
                    limit.as_secs()
                )));
            }
            std::thread::sleep(Duration::from_millis(wait_ms));
            wait_ms = (wait_ms * 2).min(25);
        };
        if let Ok(buf) = out_handle.join() {
            out = buf;
        }
        if let Ok(buf) = err_handle.join() {
            err = buf;
        }
        Ok(status)
    })?;
    Ok((status, out, err))
}

/// Remove "user:token@" from URLs (in remote URLs and in error messages that quote them)
pub fn redact(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find("://") {
        let (head, tail) = rest.split_at(i + 3);
        out.push_str(head);
        let end = tail.find(|c: char| c.is_whitespace() || c == '/' || c == '\'' || c == '"').unwrap_or(tail.len());
        let host = &tail[..end];
        out.push_str(host.rsplit_once('@').map_or(host, |(_, h)| h));
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// https page for a remote URL on a web host (git@github.com:owner/repo.git → https://github.com/owner/repo)
pub fn web_url(remote: &str) -> Option<String> {
    let r = redact(remote.trim());
    let (host, path) = if let Some(rest) = r.strip_prefix("git@") {
        rest.split_once(':')?
    } else if let Some(rest) = r.strip_prefix("ssh://") {
        let rest = rest.rsplit_once('@').map_or(rest, |(_, h)| h);
        let (host, path) = rest.split_once('/')?;
        (host.split(':').next().unwrap_or(host), path)
    } else {
        r.strip_prefix("https://").or_else(|| r.strip_prefix("http://"))?.split_once('/')?
    };
    let path = path.trim_end_matches('/').trim_end_matches(".git");
    (!host.is_empty() && path.contains('/')).then(|| format!("https://{host}/{path}"))
}

/// The remote's default branch as a ref ("origin/main"), if known locally
pub fn remote_default(dir: &Path) -> Option<String> {
    git(dir, &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn counts(dir: &Path, range: &str) -> (u32, u32) {
    git(dir, &["rev-list", "--left-right", "--count", range])
        .ok()
        .and_then(|s| {
            let mut it = s.split_whitespace().map(|n| n.parse::<u32>().unwrap_or(0));
            Some((it.next()?, it.next()?))
        })
        .unwrap_or((0, 0))
}

/// Where the branch stands. `base` is the branch it is compared with (None: compare with nothing, list recent commits)
pub fn info(dir: &Path, base: Option<&str>) -> Result<GitInfo, WorktreeError> {
    let status = git(dir, &["status", "--porcelain=v2", "--branch", "--untracked-files=all"]).map_err(|_| WorktreeError::NotARepo(dir.to_path_buf()))?;
    let mut branch: Option<String> = None;
    let mut upstream_name: Option<String> = None;
    let mut ab: Option<(u32, u32)> = None;
    let mut changed: u32 = 0;
    for line in status.lines() {
        if let Some(rest) = line.strip_prefix("# branch.head ") {
            if rest != "(detached)" && !rest.is_empty() {
                branch = Some(rest.to_string());
            }
        } else if let Some(rest) = line.strip_prefix("# branch.upstream ") {
            if !rest.is_empty() {
                upstream_name = Some(rest.to_string());
            }
        } else if let Some(rest) = line.strip_prefix("# branch.ab ") {
            let mut it = rest.split_whitespace();
            let a = it.next().and_then(|s| s.strip_prefix('+')).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            let b = it.next().and_then(|s| s.strip_prefix('-')).and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            ab = Some((a, b));
        } else if !line.starts_with('#') && !line.trim().is_empty() {
            changed = changed.saturating_add(1);
        }
    }
    // `git status --porcelain=v2 --branch` emits `branch.upstream` and `branch.ab` only when the upstream ref exists;
    // when the remote branch was deleted ("[gone]"), `branch.ab` is absent so we check `for-each-ref`.
    let (upstream, ahead, behind, upstream_gone) = match (upstream_name, ab) {
        (Some(u), Some((a, b))) => (Some(u), a, b, None),
        (u_opt, _) => {
            let gone = branch.as_deref().and_then(|b| {
                git(dir, &["for-each-ref", "--format=%(upstream:short)%00%(upstream:track)", &format!("refs/heads/{b}")]).ok().and_then(|s| {
                    let (name, track) = s.trim().split_once('\0')?;
                    (track.contains("gone") && !name.is_empty()).then(|| name.to_string())
                })
            });
            if gone.is_some() {
                (None, 0, 0, gone)
            } else {
                // Handle initial unborn branch with configured upstream (no ab line yet)
                let (b, a) = u_opt.as_deref().map_or((0, 0), |u| counts(dir, &format!("{u}...HEAD")));
                (u_opt, a, b, None)
            }
        }
    };

    // A base that is the branch itself or its own upstream says nothing new
    let base = base
        .filter(|b| Some(*b) != branch.as_deref() && Some(*b) != upstream.as_deref())
        .map(|name| (name, crate::start::rev(dir, name)))
        .filter(|(_, rev)| git(dir, &["rev-parse", "--verify", "--quiet", rev]).is_ok());
    let (base, base_rev) = base.as_ref().map_or((None, None), |(name, rev)| (Some(*name), Some(rev.as_str())));

    let ((behind_base, ahead_base), log, unpushed, remote_url, fetched_at, conflict) = std::thread::scope(|s| {
        let conflict_h = s.spawn(|| conflict(dir));
        let base_counts_h = base_rev.map(|b| s.spawn(move || counts(dir, &format!("{b}...HEAD"))));
        let log_h = s.spawn(|| {
            let range = base_rev.map(|b| format!("{b}..HEAD"));
            let max = format!("--max-count={}", if base.is_some() { MAX_COMMITS } else { 10 });
            let mut args = vec!["log", "--no-show-signature", "--format=%h%x1f%s%x1f%an%x1f%ct", max.as_str()];
            if let Some(r) = range.as_deref() {
                args.push(r);
            }
            // An empty repository has no HEAD to log
            git(dir, &args).unwrap_or_default()
        });
        let unpushed_h = (ahead > 0).then(|| {
            let u = upstream.as_deref().unwrap();
            let max_unpushed = format!("--max-count={}", (MAX_COMMITS * 4).max(200));
            s.spawn(move || git(dir, &["log", "--no-show-signature", "--format=%h", &max_unpushed, &format!("{u}..HEAD")]).unwrap_or_default())
        });
        let remote_url_h = s.spawn(|| git(dir, &["remote", "get-url", "origin"]).ok().map(|s| redact(s.trim())).filter(|s| !s.is_empty()));
        let fetched_at_h = s.spawn(|| {
            let dotgit = dir.join(".git");
            let common = if dotgit.is_dir() {
                Some(dotgit)
            } else {
                git(dir, &["rev-parse", "--git-common-dir"]).ok().map(|d| {
                    let p = Path::new(d.trim());
                    if p.is_absolute() { p.to_path_buf() } else { dir.join(p) }
                })
            }?;
            let modified = std::fs::metadata(common.join("FETCH_HEAD")).ok()?.modified().ok()?;
            Some(modified.duration_since(std::time::UNIX_EPOCH).ok()?.as_secs() as i64)
        });
        let base_counts = base_counts_h.map_or((0, 0), |h| h.join().unwrap());
        let log = log_h.join().unwrap();
        let unpushed: std::collections::HashSet<String> = unpushed_h.map_or_else(Default::default, |h| h.join().unwrap().lines().map(str::to_string).collect());
        let remote_url = remote_url_h.join().unwrap();
        let fetched_at = fetched_at_h.join().unwrap();
        (base_counts, log, unpushed, remote_url, fetched_at, conflict_h.join().unwrap())
    });

    let commits = log
        .lines()
        .filter_map(|l| {
            let mut f = l.split('\x1f');
            let sha = f.next()?.to_string();
            Some(Commit {
                // With the upstream gone, which commits it had is unknown; they are not marked
                pushed: upstream_gone.is_some() || (upstream.is_some() && !unpushed.contains(&sha)),
                sha,
                subject: f.next().unwrap_or_default().to_string(),
                author: f.next().unwrap_or_default().to_string(),
                time: f.next().and_then(|t| t.trim().parse().ok()).unwrap_or(0),
            })
        })
        .collect();

    let web = remote_url.as_deref().and_then(web_url);
    Ok(GitInfo {
        branch,
        base: base.map(str::to_string),
        ahead_base,
        behind_base,
        upstream,
        upstream_gone,
        ahead,
        behind,
        changed,
        commits,
        remote_url,
        web_url: web,
        fetched_at,
        conflict,
    })
}

/// The subjects of the latest commits on HEAD, newest first (empty in a repository without commits)
pub fn recent_subjects(dir: &Path, count: usize) -> Vec<String> {
    git(dir, &["log", "--no-show-signature", &format!("--max-count={count}"), "--format=%s"])
        .unwrap_or_default()
        .lines()
        .map(str::to_string)
        .filter(|s| !s.is_empty())
        .collect()
}

fn need_origin(dir: &Path) -> Result<(), WorktreeError> {
    git(dir, &["remote", "get-url", "origin"]).map(|_| ()).map_err(|_| {
        WorktreeError::Op(plyfold_i18n::tr!(
            "このリポジトリには origin がありません",
            "This repository has no origin remote",
            "此仓库没有 origin",
            "Este repositorio no tiene un remoto origin",
            "Este repositório não tem o remoto origin",
            "Ce dépôt n'a pas de dépôt distant origin",
            "이 리포지엄에는 원래의 원격 저장소가 없습니다",
            "В этом репозитории нет исходного кода"
        ))
    })
}

/// Fetch from origin (updates ahead / behind)
pub fn fetch(dir: &Path) -> Result<(), WorktreeError> {
    need_origin(dir)?;
    run_network("git", dir, &["fetch", "--quiet", "--prune", "origin"]).map(|_| ())
}

/// What to push for a branch: its full name, since git reads "+main" as main with force
pub(crate) fn branch_ref(branch: &str) -> String {
    format!("refs/heads/{branch}")
}

/// Fails unless `shown`, the branch the person was asked about, is still checked out
pub fn still_on(dir: &Path, shown: &str) -> Result<(), WorktreeError> {
    let now = crate::current_branch(dir);
    if now.as_deref() == Some(shown) {
        return Ok(());
    }
    let now = now.unwrap_or_else(|| "HEAD".into());
    Err(WorktreeError::Op(plyfold_i18n::tr!(
        "ブランチが {shown} から {now} に変わっています。確認してからもう一度実行してください",
        "The branch changed from {shown} to {now}. Check it, then try again",
        "分支已从 {shown} 变为 {now}。请确认后重试",
        "La rama cambió de {shown} a {now}. Compruébala y vuelve a intentarlo",
        "A branch mudou de {shown} para {now}. Confira e tente novamente",
        "La branche est passée de {shown} à {now}. Vérifiez-la, puis réessayez",
        "브랜치가 {shown}에서 {now}(으)로 바뀌었습니다. 확인한 뒤 다시 시도하세요",
        "Ветка сменилась с {shown} на {now}. Проверьте её и повторите попытку"
    )))
}

/// Push the current branch to origin, setting it as the upstream the first time. Returns the upstream
pub fn push(dir: &Path) -> Result<String, WorktreeError> {
    need_origin(dir)?;
    let branch = git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).map(|s| s.trim().to_string()).map_err(|_| {
        WorktreeError::Op(plyfold_i18n::tr!(
            "ブランチにいないので push できません",
            "Not on a branch, so there is nothing to push",
            "不在分支上，无法推送",
            "No estás en una rama, por lo que no hay nada que hacer push",
            "Não está em uma branch, portanto não há nada para fazer push",
            "Vous n'êtes pas sur une branche, il n'y a donc rien à pousser",
            "브랜치에는 있지 않으므로, 푸시할 것이 아무것도 없습니다",
            "Не на ветке, поэтому нет ничего, что можно было бы пушить"
        ))
    })?;
    // A branch named like an option ("-f") would change what push does
    if branch.starts_with('-') {
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "ブランチ名 {branch} は - で始まるので push しません",
            "The branch {branch} starts with -, so it is not pushed",
            "分支 {branch} 以 - 开头，因此不推送",
            "La rama {branch} empieza con -, por lo que no se hace push",
            "A branch {branch} começa com -, portanto não foi enviada por push",
            "La branche {branch} commence par -, elle n'est donc pas poussée",
            "브랜치 {branch} 이름이 -로 시작하므로 push하지 않았습니다",
            "Ветка {branch} не отправлена, поскольку её имя начинается с -"
        )));
    }
    run_network("git", dir, &["push", "--quiet", "--set-upstream", "origin", &branch_ref(&branch)])?;
    Ok(format!("origin/{branch}"))
}

/// Bring in the upstream's new commits, only when that needs no merge (fast-forward)
pub fn pull(dir: &Path) -> Result<(), WorktreeError> {
    need_upstream(dir)?;
    run_network("git", dir, &["pull", "--quiet", "--ff-only"]).map(|_| ()).map_err(|e| {
        WorktreeError::Op(plyfold_i18n::tr!(
            "fast-forward でマージできませんでした。手元とリモートの両方に新しいコミットがあるときは「同期」を使ってください。\n{e}",
            "Could not fast-forward. When both this branch and the remote have new commits, use Sync.\n{e}",
            "无法快进合并。本地和远程都有新的提交时，请使用“同步”。\n{e}",
            "No se pudo hacer fast-forward. Cuando esta rama y el remoto tienen commits nuevos, usa Sincronizar.\n{e}",
            "Não foi possível fazer fast-forward. Quando esta branch e o remoto têm commits novos, use Sincronizar.\n{e}",
            "Impossible d'effectuer un fast-forward. Quand cette branche et le dépôt distant ont tous deux de nouveaux commits, utilisez Synchroniser.\n{e}",
            "fast-forward로 반영할 수 없습니다. 로컬과 원격에 모두 새 커밋이 있으면 동기화를 사용하세요.\n{e}",
            "Не удалось выполнить fast-forward. Если новые коммиты есть и в этой ветке, и в удалённой, используйте синхронизацию.\n{e}"
        ))
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct Checks {
    pub passed: u32,
    pub failed: u32,
    pub pending: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct PullRequest {
    pub number: u64,
    pub url: String,
    pub title: String,
    /// "OPEN" / "MERGED" / "CLOSED"
    pub state: String,
    pub draft: bool,
    /// "APPROVED" / "CHANGES_REQUESTED" / "REVIEW_REQUIRED", when set
    pub review: Option<String>,
    pub checks: Checks,
    /// The checks that failed, by name, with a link to their details when the host gave one
    pub failing: Vec<FailedCheck>,
    /// The commit the checks are for
    #[serde(default)]
    pub head: Option<String>,
    /// The latest review by someone other than the author of the pull request
    #[serde(default)]
    pub last_review: Option<ReviewMark>,
    /// Linked to the session by hand, and not the pull request of the branch it works on: that it was merged says nothing
    /// about the session's own work
    #[serde(default)]
    pub other_branch: bool,
}

/// Enough of a review to tell a new one from the one seen before
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct ReviewMark {
    pub author: String,
    /// "APPROVED" / "CHANGES_REQUESTED" / "COMMENTED" / "DISMISSED"
    pub state: String,
    /// As GitHub writes it ("2026-01-02T03:04:05Z")
    pub at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct FailedCheck {
    pub name: String,
    pub url: Option<String>,
    /// The job of GitHub Actions it is, whose log can be read. None for a check of another service
    #[serde(default)]
    pub job: Option<u64>,
}

pub fn has_gh() -> bool {
    crate::has_program("gh")
}

/// Whether a PR can be opened from a folder with gh: gh is installed, the repository has an origin, and gh holds a
/// sign-in for the origin's host
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum GhStatus {
    Ready,
    /// gh is not installed (or not on the PATH the app sees)
    Missing,
    /// The repository has no origin remote
    NoRemote,
    /// gh has no sign-in for this host
    SignedOut {
        host: String,
    },
}

/// The host of a remote URL ("github.com" for git@github.com:owner/repo.git)
pub fn remote_host(remote: &str) -> Option<String> {
    let url = web_url(remote)?;
    url.strip_prefix("https://")?.split('/').next().map(str::to_string)
}

pub fn gh_status(dir: &Path) -> GhStatus {
    if !has_gh() {
        return GhStatus::Missing;
    }
    let Ok(origin) = git(dir, &["remote", "get-url", "origin"]) else { return GhStatus::NoRemote };
    let host = remote_host(&origin).unwrap_or_else(|| "github.com".into());
    // Only the exit status is used: the token gh prints is dropped unread
    match run_network_raw("gh", dir, &["auth", "token", "--hostname", &host]) {
        Ok((status, _, _)) if status.success() => GhStatus::Ready,
        // A gh too old to know `auth token` cannot tell; creating the PR says what went wrong, if anything
        Ok((_, _, err)) if String::from_utf8_lossy(&err).contains("unknown command") => GhStatus::Ready,
        Ok(_) => GhStatus::SignedOut { host },
        Err(_) => GhStatus::Ready,
    }
}

/// Bytes read of a pull request's state: a long list of checks and what its reviewers wrote
const MAX_PR: usize = 8 * 1024 * 1024;

/// The gh arguments that read a pull request by its branch, number or address. That comes last, after --, so it is never
/// read as an option
fn pr_view(which: &str) -> [&str; 6] {
    const FIELDS: &str = "number,url,title,state,isDraft,reviewDecision,statusCheckRollup,headRefName,headRefOid,isCrossRepository,author,latestReviews";
    ["pr", "view", "--json", FIELDS, "--", which]
}

/// The pull request for the current branch (via gh), or the one at the address `linked` when the person linked one. None
/// when there is none; an error when gh could not say, with what to do about it
pub fn pull_request(dir: &Path, linked: Option<&str>) -> Result<Option<PullRequest>, WorktreeError> {
    pull_request_by("gh", dir, linked)
}

pub(crate) fn pull_request_by(gh: &str, dir: &Path, linked: Option<&str>) -> Result<Option<PullRequest>, WorktreeError> {
    let Ok(origin) = git(dir, &["remote", "get-url", "origin"]) else { return Ok(None) };
    let branch = git(dir, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok();
    let branch = branch.as_deref().map(str::trim);
    let Some(which) = linked.or(branch) else { return Ok(None) };
    let host = remote_host(&origin).unwrap_or_else(|| "github.com".into());
    if !crate::has_program(gh) {
        // Without gh nothing tells whether another host is a GitHub one
        if host != "github.com" {
            return Ok(None);
        }
        return Err(WorktreeError::Op(plyfold_i18n::tr!(
            "gh（GitHub CLI）が見つかりません。gh を入れて gh auth login を実行してから、もう一度確認してください",
            "gh (GitHub CLI) was not found. Install gh, run gh auth login, then check again",
            "找不到 gh（GitHub CLI）。请安装 gh 并运行 gh auth login，然后重新检查",
            "No se encontró gh (GitHub CLI). Instala gh, ejecuta gh auth login y vuelve a comprobar",
            "gh (GitHub CLI) não encontrado. Instale o gh, execute gh auth login e verifique novamente",
            "gh (GitHub CLI) est introuvable. Installez gh, exécutez gh auth login, puis vérifiez à nouveau",
            "gh(GitHub CLI)를 찾을 수 없습니다. gh를 설치하고 gh auth login을 실행한 뒤 다시 확인하세요",
            "gh (GitHub CLI) не найден. Установите gh, выполните gh auth login и проверьте снова"
        )));
    }
    let (status, out, err) = run_network_bounded(gh, dir, &pr_view(which), Keep::First(MAX_PR))?;
    let problem = if status.success() {
        let json = String::from_utf8_lossy(&out);
        match parse_pr(&json) {
            Some(pr) => return Ok(Some(PullRequest { other_branch: linked.is_some() && !is_head(&json, branch), ..pr })),
            None => "gh pr view --json".to_string(),
        }
    } else {
        redact(String::from_utf8_lossy(&err).trim())
    };
    // The second is a repository on another service (GitLab), or on a GitHub Enterprise host gh was never told about
    if problem.contains("no pull requests found") || problem.contains("known GitHub host") {
        return Ok(None);
    }
    if let Some(signed_out) = signed_out(status, &problem, &host) {
        return Err(signed_out);
    }
    Err(WorktreeError::Op(plyfold_i18n::tr!(
        "PR を取得できませんでした。もう一度確認してください: {problem}",
        "Could not look up the PR. Check again: {problem}",
        "无法获取 PR，请重新检查：{problem}",
        "No se pudo consultar el PR. Vuelve a comprobar: {problem}",
        "Não foi possível consultar o PR. Verifique novamente: {problem}",
        "Impossible de récupérer la PR. Vérifiez à nouveau : {problem}",
        "PR을 가져오지 못했습니다. 다시 확인하세요: {problem}",
        "Не удалось получить PR. Проверьте снова: {problem}"
    )))
}

/// What to do when gh failed for want of a sign-in: it ends with 4 when it has none, and names the command when the one
/// it has is refused
pub(crate) fn signed_out(status: std::process::ExitStatus, problem: &str, host: &str) -> Option<WorktreeError> {
    (status.code() == Some(4) || problem.contains("gh auth login")).then(|| {
        WorktreeError::Op(plyfold_i18n::tr!(
            "gh が {host} にログインしていません。ターミナルで gh auth login --hostname {host} を実行してから、もう一度確認してください",
            "gh is not signed in to {host}. Run gh auth login --hostname {host} in a terminal, then check again",
            "gh 未登录 {host}。请在终端运行 gh auth login --hostname {host}，然后重新检查",
            "gh no ha iniciado sesión en {host}. Ejecuta gh auth login --hostname {host} en una terminal y vuelve a comprobar",
            "O gh não está conectado a {host}. Execute gh auth login --hostname {host} em um terminal e verifique novamente",
            "gh n'est pas connecté à {host}. Exécutez gh auth login --hostname {host} dans un terminal, puis vérifiez à nouveau",
            "gh가 {host}에 로그인되어 있지 않습니다. 터미널에서 gh auth login --hostname {host}를 실행한 뒤 다시 확인하세요",
            "gh не выполнил вход в {host}. Выполните gh auth login --hostname {host} в терминале и проверьте снова"
        ))
    })
}

/// Whether a pull request is the one of this branch. A fork may have a branch of the same name
fn is_head(json: &str, branch: Option<&str>) -> bool {
    let v: serde_json::Value = serde_json::from_str(json).unwrap_or_default();
    v["isCrossRepository"] != true && branch.is_some() && v["headRefName"].as_str() == branch
}

pub fn parse_pr(json: &str) -> Option<PullRequest> {
    // Drawn as links, also on a phone
    let page = |u: &&str| u.starts_with("https://") || u.starts_with("http://");
    let v: serde_json::Value = serde_json::from_str(json).ok()?;
    let at = v["url"].as_str().and_then(crate::pr::parse_address);
    let mut checks = Checks::default();
    let mut failing = Vec::new();
    for c in v["statusCheckRollup"].as_array().into_iter().flatten() {
        // Check runs have status + conclusion; commit statuses have state
        let state = c["conclusion"].as_str().filter(|s| !s.is_empty()).or_else(|| c["state"].as_str()).unwrap_or("");
        let done = c["status"].as_str().is_none_or(|s| s == "COMPLETED");
        match (done, state) {
            (false, _) | (_, "PENDING" | "EXPECTED" | "") => checks.pending += 1,
            (_, "SUCCESS" | "NEUTRAL" | "SKIPPED") => checks.passed += 1,
            _ => {
                checks.failed += 1;
                // Check runs have a name (and the workflow it belongs to); commit statuses a context
                let name = c["name"].as_str().or_else(|| c["context"].as_str()).unwrap_or_default();
                let name = match c["workflowName"].as_str().filter(|w| !w.is_empty() && *w != name) {
                    Some(workflow) => format!("{workflow} / {name}"),
                    None => name.to_string(),
                };
                let name = crate::pr::one_line(&name);
                let url = c["detailsUrl"].as_str().or_else(|| c["targetUrl"].as_str()).filter(page).map(str::to_string);
                let job = url.as_deref().and_then(|url| at.as_ref()?.job(url));
                failing.push(FailedCheck { name, url, job });
            }
        }
    }
    Some(PullRequest {
        number: v["number"].as_u64()?,
        url: v["url"].as_str().filter(page)?.to_string(),
        title: crate::pr::one_line(v["title"].as_str().unwrap_or_default()),
        state: v["state"].as_str().unwrap_or("OPEN").to_string(),
        draft: v["isDraft"].as_bool().unwrap_or(false),
        review: v["reviewDecision"].as_str().filter(|s| !s.is_empty()).map(str::to_string),
        checks,
        failing,
        head: v["headRefOid"].as_str().map(str::to_string),
        last_review: last_review(&v),
        other_branch: false,
    })
}

/// The author's own are left out: answering a comment counts as a review too
fn last_review(pr: &serde_json::Value) -> Option<ReviewMark> {
    let mark = |r: &serde_json::Value| {
        let author = r["author"]["login"].as_str().unwrap_or("ghost");
        let at = r["submittedAt"].as_str()?;
        (pr["author"]["login"].as_str() != Some(author)).then(|| ReviewMark {
            author: crate::pr::one_line(author),
            state: r["state"].as_str().unwrap_or_default().to_string(),
            at: at.to_string(),
        })
    };
    pr["latestReviews"].as_array()?.iter().filter_map(mark).max_by(|a, b| a.at.cmp(&b.at))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_branch_name_is_never_an_option_of_gh() {
        assert_eq!(pr_view("--web")[4..], ["--", "--web"]);
    }

    #[cfg(unix)]
    use std::process::Command;

    #[cfg(unix)]
    fn sh(dir: &Path, cmd: &str) {
        let ok = Command::new("sh").args(["-c", cmd]).current_dir(dir).status().unwrap().success();
        assert!(ok, "{cmd}");
    }

    #[cfg(unix)]
    fn temp(name: &str) -> std::path::PathBuf {
        let d = std::env::temp_dir().join(format!(
            "plyfold-remote-{name}-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
            {
                // The clock is only microsecond-precise on macOS, so tests running in parallel need a counter too
                static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
                N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            }
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[cfg(unix)]
    const ID: &str = "git -c user.name=t -c user.email=t@example.com";

    /// A stand-in for gh that prints `out` and `err` and ends with `code`
    #[cfg(unix)]
    fn stand_in(dir: &Path, out: &str, err: &str, code: i32) -> String {
        use std::os::unix::fs::PermissionsExt as _;
        std::fs::write(dir.join("out"), out).unwrap();
        std::fs::write(dir.join("err"), err).unwrap();
        let path = dir.join("gh-stand-in");
        let at = dir.display();
        std::fs::write(&path, format!("#!/bin/sh\ncat '{at}/out'\ncat '{at}/err' >&2\nexit {code}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.display().to_string()
    }

    #[test]
    #[cfg(unix)]
    fn no_pull_request_is_told_from_one_that_could_not_be_asked_for() {
        let root = temp("pr");
        let work = root.join("work");
        sh(&root, "git init -q -b topic work && git -C work remote add origin git@ghe.example.com:o/r.git");
        let ask = |out: &str, err: &str, code: i32| pull_request_by(&stand_in(&root, out, err, code), &work, None);

        let found = ask(r#"{"number":7,"url":"https://ghe.example.com/o/r/pull/7","state":"OPEN"}"#, "", 0).unwrap();
        assert_eq!(found.map(|pr| pr.number), Some(7));
        assert_eq!(ask("", "no pull requests found for branch \"topic\"", 1).unwrap(), None);

        for (err, code) in
            [("To get started with GitHub CLI, please run:  gh auth login", 4), ("HTTP 401: Bad credentials\nTry authenticating with:  gh auth login", 1)]
        {
            let said = ask("", err, code).unwrap_err().to_string();
            assert!(said.contains("gh auth login --hostname ghe.example.com"), "{said}");
        }
        let said = ask("", "error connecting to https://me:secret@ghe.example.com", 1).unwrap_err().to_string();
        assert!(said.contains("error connecting") && !said.contains("secret"), "{said}");
        assert!(ask("not json", "", 0).is_err());
        let elsewhere = "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`";
        assert_eq!(ask("", elsewhere, 1).unwrap(), None, "a repository on GitLab has no pull request, and nothing to sign in to");
        assert_eq!(pull_request_by("plyfold-no-such-program", &work, None).unwrap(), None);
        sh(&work, "git remote set-url origin https://github.com/o/r.git");
        assert!(pull_request_by("plyfold-no-such-program", &work, None).unwrap_err().to_string().contains("gh auth login"));

        // Nothing to ask about: no branch, no remote
        sh(&work, "git remote remove origin");
        assert_eq!(pull_request_by("plyfold-no-such-program", &work, None).unwrap(), None);
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn strips_credentials_and_finds_web_pages() {
        assert_eq!(redact("https://me:ghp_secret@github.com/o/r.git"), "https://github.com/o/r.git");
        assert_eq!(redact("fatal: unable to access 'https://x:y@host/o/r/': 403"), "fatal: unable to access 'https://host/o/r/': 403");
        assert_eq!(redact("git@github.com:o/r.git"), "git@github.com:o/r.git");
        assert_eq!(web_url("git@github.com:o/r.git").as_deref(), Some("https://github.com/o/r"));
        assert_eq!(web_url("https://tok@gitlab.com/g/s/r.git").as_deref(), Some("https://gitlab.com/g/s/r"));
        assert_eq!(web_url("ssh://git@github.com:22/o/r.git").as_deref(), Some("https://github.com/o/r"));
        assert_eq!(web_url("/local/path/repo"), None);
    }

    #[test]
    fn finds_the_remote_host() {
        assert_eq!(remote_host("git@github.com:o/r.git").as_deref(), Some("github.com"));
        assert_eq!(remote_host("https://tok@ghe.example.com/o/r.git").as_deref(), Some("ghe.example.com"));
        assert_eq!(remote_host("ssh://git@github.com:22/o/r.git").as_deref(), Some("github.com"));
        assert_eq!(remote_host("/local/path/repo"), None);
    }

    #[test]
    #[cfg(unix)]
    fn reads_branch_commits_and_upstream() {
        let root = temp("info");
        let origin = root.join("origin.git");
        let work = root.join("work");
        sh(&root, "git init -q --bare -b main origin.git && git init -q -b main work");
        sh(&work, &format!("git remote add origin {} && echo a > a && git add a && {ID} commit -qm first && git push -q -u origin main", origin.display()));
        sh(
            &work,
            &format!(
                "git switch -q -c topic && echo b > b && git add b && {ID} commit -qm second && echo c > c && git add c && {ID} commit -qm third && echo x > x"
            ),
        );

        let i = info(&work, Some("main")).unwrap();
        assert_eq!(i.branch.as_deref(), Some("topic"));
        assert_eq!(i.base.as_deref(), Some("main"));
        assert_eq!((i.ahead_base, i.behind_base), (2, 0));
        assert_eq!(i.upstream, None);
        assert_eq!(i.changed, 1);
        assert_eq!(i.commits.iter().map(|c| c.subject.as_str()).collect::<Vec<_>>(), ["third", "second"]);
        assert!(i.commits.iter().all(|c| !c.pushed));

        // After pushing, the branch tracks origin and its commits count as pushed
        assert_eq!(push(&work).unwrap(), "origin/topic");
        sh(&work, &format!("echo d > d && git add d && {ID} commit -qm fourth"));
        let i = info(&work, Some("main")).unwrap();
        assert_eq!(i.upstream.as_deref(), Some("origin/topic"));
        assert_eq!((i.ahead, i.behind), (1, 0));
        assert_eq!(i.commits.iter().map(|c| c.pushed).collect::<Vec<_>>(), [false, true, true]);
        assert!(i.fetched_at.is_none() || i.fetched_at.unwrap() > 0);

        // A base equal to the branch itself is ignored
        assert_eq!(info(&work, Some("topic")).unwrap().base, None);
        // pull fast-forwards when only the remote moved
        sh(&work, "git push -q");
        let other = root.join("other");
        sh(&root, &format!("git clone -q -b topic {} other", origin.display()));
        sh(&other, &format!("echo e > e && git add e && {ID} commit -qm fifth && git push -q"));
        fetch(&work).unwrap();
        assert_eq!(info(&work, Some("main")).unwrap().behind, 1);
        pull(&work).unwrap();
        assert_eq!(info(&work, Some("main")).unwrap().behind, 0);

        // Merged on the host and the remote branch deleted: the upstream is gone, and nothing counts as unpushed
        sh(&work, "git push -q origin --delete topic && git fetch -q --prune");
        let i = info(&work, Some("main")).unwrap();
        assert_eq!(i.upstream, None);
        assert_eq!(i.upstream_gone.as_deref(), Some("origin/topic"));
        assert!(i.ahead_base > 0);
        assert!(i.commits.iter().all(|c| c.pushed));
    }

    /// A pushed branch "topic" in `work`, with `other` a second clone of it; both sides then change a.txt
    #[cfg(unix)]
    fn diverged(name: &str, conflicting: bool) -> (std::path::PathBuf, std::path::PathBuf) {
        let root = temp(name);
        let origin = root.join("origin.git");
        let work = root.join("work");
        sh(&root, "git init -q --bare -b main origin.git && git init -q -b main work");
        sh(
            &work,
            &format!(
                "git remote add origin {} && printf '1\\n2\\n3\\n' > a && git add a && {ID} commit -qm first && git push -q -u origin main",
                origin.display()
            ),
        );
        let other = root.join("other");
        sh(&root, &format!("git clone -q -b main {} other", origin.display()));
        sh(&other, &format!("printf 'remote\\n2\\n3\\n' > a && {ID} commit -qam remote && git push -q"));
        let mine = if conflicting { "printf 'mine\\n2\\n3\\n' > a" } else { "printf '1\\n2\\nmine\\n' > a" };
        sh(&work, &format!("{mine} && {ID} commit -qam mine && git fetch -q"));
        let i = info(&work, None).unwrap();
        assert_eq!((i.ahead, i.behind), (1, 1));
        (root, work)
    }

    #[test]
    #[cfg(unix)]
    fn pull_rebase_replays_local_commits_on_the_remote() {
        let (_, work) = diverged("rebase-ok", false);
        // Uncommitted changes are refused, and nothing is touched
        sh(&work, "echo x > untracked");
        assert!(pull_rebase(&work, OnConflict::Keep).is_err());
        sh(&work, "rm untracked");
        sh(&work, "git config user.name t && git config user.email t@example.com");
        assert_eq!(pull_rebase(&work, OnConflict::Keep).unwrap(), None);
        let i = info(&work, None).unwrap();
        assert_eq!((i.ahead, i.behind, i.conflict), (1, 0, None));
        assert_eq!(std::fs::read_to_string(work.join("a")).unwrap(), "remote\n2\nmine\n");
        push(&work).unwrap();
    }

    #[test]
    #[cfg(unix)]
    fn pull_rebase_keeps_or_aborts_a_conflict() {
        // Keep: the rebase stops with the conflicted file listed, and can be aborted afterwards
        let (_, work) = diverged("rebase-keep", true);
        sh(&work, "git config user.name t && git config user.email t@example.com");
        let stopped = pull_rebase(&work, OnConflict::Keep).unwrap().expect("a conflict");
        assert_eq!(stopped.conflict, Conflict { operation: "rebase".into(), files: vec!["a".into()] });
        assert!(stopped.output.contains("CONFLICT"), "{}", stopped.output);
        assert_eq!(info(&work, None).unwrap().conflict, Some(stopped.conflict.clone()));
        // A second sync is refused while it is in progress
        assert!(pull_rebase(&work, OnConflict::Keep).is_err());
        abort(&work).unwrap();
        assert_eq!(conflict(&work), None);
        assert_eq!(std::fs::read_to_string(work.join("a")).unwrap(), "mine\n2\n3\n");
        assert!(abort(&work).is_err(), "nothing left to abort");

        // Abort: the error names the file, and the checkout is as before
        let (_, work) = diverged("rebase-abort", true);
        sh(&work, "git config user.name t && git config user.email t@example.com");
        let head = git(&work, &["rev-parse", "HEAD"]).unwrap();
        let e = pull_rebase(&work, OnConflict::Abort).unwrap_err().to_string();
        assert!(e.contains(": a"), "{e}");
        assert_eq!(conflict(&work), None);
        assert_eq!(git(&work, &["rev-parse", "HEAD"]).unwrap(), head);
        assert_eq!(std::fs::read_to_string(work.join("a")).unwrap(), "mine\n2\n3\n");
    }

    #[test]
    #[cfg(unix)]
    fn reads_and_aborts_a_merge_conflict() {
        let root = temp("merge-conflict");
        sh(&root, &format!("git init -q -b main && echo a > f && git add f && {ID} commit -qm a && git switch -q -c side && echo b > f && {ID} commit -qam b"));
        sh(&root, &format!("git switch -q main && echo c > f && {ID} commit -qam c && ({ID} merge -q side >/dev/null 2>&1 || true)"));
        assert_eq!(conflict(&root), Some(Conflict { operation: "merge".into(), files: vec!["f".into()] }));
        abort(&root).unwrap();
        assert_eq!(conflict(&root), None);
        assert_eq!(std::fs::read_to_string(root.join("f")).unwrap(), "c\n");
    }

    #[test]
    fn output_is_cut_on_a_character_boundary() {
        let long = "あ".repeat(MAX_OUTPUT);
        let cut = trim_output(long.as_bytes(), b"https://u:secret@host/x");
        assert!(cut.len() <= MAX_OUTPUT + 4 && cut.ends_with('…'));
        assert_eq!(trim_output(b"out", b"https://u:secret@host/x"), "out\nhttps://host/x");
    }

    #[test]
    fn reads_pull_request_status() {
        let pr = parse_pr(r#"{"number":12,"url":"https://github.com/o/r/pull/12","title":"Fix","state":"OPEN","isDraft":false,"reviewDecision":"",
            "statusCheckRollup":[{"status":"COMPLETED","conclusion":"SUCCESS"},{"status":"IN_PROGRESS","conclusion":""},{"status":"COMPLETED","conclusion":"FAILURE","name":"test","workflowName":"CI","detailsUrl":"https://ci/1"},{"state":"SUCCESS"},{"state":"PENDING"},{"state":"ERROR","context":"lint"}]}"#)
        .unwrap();
        assert_eq!(pr.number, 12);
        assert_eq!(pr.review, None);
        assert_eq!(pr.checks, Checks { passed: 2, failed: 2, pending: 2 });
        assert_eq!(
            pr.failing,
            [FailedCheck { name: "CI / test".into(), url: Some("https://ci/1".into()), job: None }, FailedCheck { name: "lint".into(), ..Default::default() }]
        );
        assert!(parse_pr("not json").is_none());
        // Only web pages are links
        assert!(parse_pr(r#"{"number":12,"url":"javascript:alert(1)"}"#).is_none());
        let odd = r#"{"number":1,"url":"https://github.com/o/r/pull/1","statusCheckRollup":[{"name":"t","status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"file:///x"}]}"#;
        assert_eq!(parse_pr(odd).unwrap().failing[0].url, None);
    }

    #[test]
    fn reads_the_latest_review_and_the_jobs_of_failed_checks() {
        let pr = parse_pr(
            r#"{"number":7,"url":"https://github.com/acme/shop/pull/7","state":"OPEN","headRefOid":"abc","author":{"login":"al"},
            "latestReviews":[{"author":{"login":"bo"},"state":"APPROVED","submittedAt":"2026-01-02T00:00:00Z"},
                {"author":{"login":"cy"},"state":"COMMENTED","submittedAt":"2026-01-01T00:00:00Z"},
                {"author":{"login":"al"},"state":"COMMENTED","submittedAt":"2026-01-03T00:00:00Z"}],
            "statusCheckRollup":[{"name":"test","status":"COMPLETED","conclusion":"FAILURE","detailsUrl":"https://github.com/acme/shop/actions/runs/5/job/61"},
                {"context":"deploy","state":"FAILURE","targetUrl":"https://ci.example.com/1"}]}"#,
        )
        .unwrap();
        assert_eq!(pr.head.as_deref(), Some("abc"));
        assert_eq!(pr.last_review, Some(ReviewMark { author: "bo".into(), state: "APPROVED".into(), at: "2026-01-02T00:00:00Z".into() }));
        assert_eq!(pr.failing.iter().map(|c| c.job).collect::<Vec<_>>(), [Some(61), None]);
    }
}
