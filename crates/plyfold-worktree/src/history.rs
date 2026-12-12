//! Local history and checkout in one worktree. Remote refs are the ones already fetched by Git.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::{WorktreeError, git};

const HISTORY_LIMIT: usize = 150;

#[derive(Debug, Serialize)]
pub struct History {
    pub branch: Option<String>,
    pub head: Option<String>,
    pub branches: Vec<Branch>,
    pub tags: Vec<Tag>,
    pub commits: Vec<HistoryCommit>,
    pub truncated: bool,
}

#[derive(Debug, Serialize)]
pub struct Branch {
    pub name: String,
    pub sha: String,
    pub remote: bool,
}

#[derive(Debug, Serialize)]
pub struct Tag {
    pub name: String,
    pub sha: String,
}

#[derive(Debug, Serialize)]
pub struct HistoryCommit {
    pub sha: String,
    pub short_sha: String,
    pub parents: Vec<String>,
    pub author: String,
    pub time: i64,
    pub subject: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Checkout {
    Local { name: String },
    Remote { name: String },
    NewBranch { name: String },
    Commit { sha: String },
}

pub fn branches(dir: &Path) -> Result<Vec<Branch>, WorktreeError> {
    let refs = git(dir, &["for-each-ref", "--format=%(refname)%00%(objectname)%00%(symref)", "refs/heads", "refs/remotes"])?;
    Ok(refs
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\0');
            let reference = fields.next()?;
            let sha = fields.next()?.to_owned();
            if !fields.next()?.is_empty() {
                return None; // E.g. origin/HEAD repeats a branch already in the list.
            }
            let (name, remote) =
                reference.strip_prefix("refs/heads/").map(|name| (name, false)).or_else(|| reference.strip_prefix("refs/remotes/").map(|name| (name, true)))?;
            Some(Branch { name: name.to_owned(), sha, remote })
        })
        .collect())
}

pub fn history(dir: &Path) -> Result<History, WorktreeError> {
    let head = crate::head(dir);
    let branch = git(dir, &["symbolic-ref", "--quiet", "HEAD"]).ok().and_then(|s| s.trim().strip_prefix("refs/heads/").map(str::to_owned));
    let branches = branches(dir)?;
    let raw_tags = git(dir, &["for-each-ref", "--format=%(refname:strip=2)%00%(objecttype)%00%(objectname)%00%(*objecttype)%00%(*objectname)", "refs/tags"])?;
    let tags = raw_tags
        .lines()
        .filter_map(|line| {
            let mut fields = line.split('\0');
            let name = fields.next()?.to_owned();
            let kind = fields.next()?;
            let object = fields.next()?;
            let peeled_kind = fields.next()?;
            let peeled = fields.next()?;
            let sha = match (kind, peeled_kind) {
                ("commit", _) => object,
                ("tag", "commit") => peeled,
                _ => return None,
            };
            Some(Tag { name, sha: sha.to_owned() })
        })
        .collect();

    let count = format!("--max-count={}", HISTORY_LIMIT + 1);
    let mut args = vec![
        "log",
        "--topo-order",
        "--no-color",
        "--no-decorate",
        "--no-show-signature",
        "--no-notes",
        "--no-patch",
        "--format=%H%x00%h%x00%P%x00%an%x00%at%x00%s",
        &count,
        "--branches",
        "--remotes",
        "--tags",
    ];
    if let Some(sha) = head.as_deref() {
        args.push(sha); // A detached HEAD need not be reachable from any branch.
    }
    args.push("--");
    let mut commits = git(dir, &args)?
        .lines()
        .filter_map(|line| {
            let mut fields = line.splitn(6, '\0');
            Some(HistoryCommit {
                sha: fields.next()?.to_owned(),
                short_sha: fields.next()?.to_owned(),
                parents: fields.next()?.split_whitespace().map(str::to_owned).collect(),
                author: fields.next()?.to_owned(),
                time: fields.next()?.parse().unwrap_or(0),
                subject: fields.next()?.to_owned(),
            })
        })
        .collect::<Vec<_>>();
    let truncated = commits.len() > HISTORY_LIMIT;
    commits.truncate(HISTORY_LIMIT);
    Ok(History { branch, head, branches, tags, commits, truncated })
}

pub fn checkout(dir: &Path, target: Checkout) -> Result<(), WorktreeError> {
    let switch = ["switch", "--no-guess", "--no-overwrite-ignore", "--no-recurse-submodules"];
    let invalid = || {
        WorktreeError::Op(plyfold_i18n::tr!(
            "ブランチ名またはコミット ID が無効です",
            "Invalid branch name or commit ID",
            "分支名称或提交 ID 无效",
            "Nombre de rama o ID de commit no válido",
            "Nome da branch ou ID do commit inválido",
            "Nom de branche ou ID de commit non valide",
            "유효하지 않은 브랜드 이름 또는 커밋 ID",
            "Название некорректной ветки или ID коммита неверен"
        ))
    };
    let mut args = switch.to_vec();
    let remote_ref;
    match &target {
        Checkout::Local { name } | Checkout::NewBranch { name } => {
            if name.starts_with('-') || name == "HEAD" {
                return Err(invalid());
            }
            let reference = format!("refs/heads/{name}");
            git(dir, &["check-ref-format", &reference]).map_err(|_| invalid())?;
            if matches!(target, Checkout::NewBranch { .. }) {
                args.extend(["-c", name]);
            } else {
                git(dir, &["show-ref", "--verify", &reference])?;
                args.extend(["--", name]);
            }
        }
        Checkout::Remote { name } => {
            remote_ref = format!("refs/remotes/{name}");
            git(dir, &["check-ref-format", &remote_ref]).map_err(|_| invalid())?;
            git(dir, &["show-ref", "--verify", &remote_ref])?;
            args.extend(["--track", "--", &remote_ref]);
        }
        Checkout::Commit { sha } => {
            if !matches!(sha.len(), 40 | 64) || !sha.bytes().all(|c| c.is_ascii_hexdigit()) {
                return Err(invalid());
            }
            args.extend(["--detach", "--", sha]);
        }
    }
    git(dir, &args).map(|_| ())
}
