//! Starting from a GitHub link: what the link points at, the clone of its repository, and the branch a session starts
//! from
//!
//! - A clone goes through the git (or, for a private repository, the SSH key) set up on this computer. Plyfold holds no
//!   credentials
//! - It is made beside its destination and moved there once it is whole, so a stopped one leaves nothing behind
//! - Issues and pull requests are read with gh when it is signed in, else from GitHub's public API

use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{WorktreeError, git};

/// Bytes read of an issue or pull request
const MAX_ITEM: &str = "2097152";

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Link {
    pub owner: String,
    pub repo: String,
    pub target: Target,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Target {
    Repo,
    /// What follows `/tree/` or `/blob/`: a branch, whose name may hold slashes, and then maybe a path in it
    Branch {
        path: String,
    },
    Pull {
        number: u64,
    },
    Issue {
        number: u64,
    },
}

/// An issue or a pull request
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Item {
    pub title: String,
    pub body: String,
    pub url: String,
    /// The branch of a pull request, when it is in the repository itself and not in a fork
    pub head: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Progress {
    pub stage: Stage,
    pub percent: u8,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Receiving,
    Resolving,
    CheckingOut,
}

fn fail(message: String) -> WorktreeError {
    WorktreeError::Op(message)
}

pub(crate) fn valid_owner(s: &str) -> bool {
    (1..=39).contains(&s.len()) && !s.starts_with('-') && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
}

/// Names become folders, so none that means another folder or ends as Windows would cut off
pub(crate) fn valid_repo(s: &str) -> bool {
    (1..=100).contains(&s.len())
        && !s.starts_with('-')
        && !s.ends_with('.')
        && s != ".git"
        && s.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Read a link to a repository on github.com, or to a branch, pull request or issue of it. None for anything else
pub fn parse_link(text: &str) -> Option<Link> {
    let text = text.trim();
    if text.chars().any(char::is_whitespace) {
        return None;
    }
    let rest = ["https://github.com/", "http://github.com/", "https://www.github.com/", "github.com/", "git@github.com:", "ssh://git@github.com/"]
        .iter()
        .find_map(|p| text.get(..p.len()).filter(|head| head.eq_ignore_ascii_case(p)).map(|_| &text[p.len()..]))?;
    let rest = rest.split(['?', '#']).next().unwrap_or_default();
    let mut parts = rest.trim_end_matches('/').splitn(4, '/');
    let owner = parts.next().filter(|o| valid_owner(o))?.to_string();
    let repo = parts.next()?;
    let repo = repo.strip_suffix(".git").unwrap_or(repo);
    if !valid_repo(repo) {
        return None;
    }
    // Pages of the site itself, which are not repositories
    if matches!(owner.as_str(), "orgs" | "settings" | "marketplace" | "topics" | "sponsors" | "features" | "users" | "apps" | "login") {
        return None;
    }
    let number = |s: Option<&str>| s.and_then(|s| s.split('/').next()).and_then(|s| s.parse::<u64>().ok()).filter(|n| *n > 0);
    let target = match parts.next() {
        Some("tree" | "blob") => match parts.next().map(percent_decode).filter(|p| !p.is_empty()) {
            Some(path) => Target::Branch { path },
            None => Target::Repo,
        },
        Some("pull") => Target::Pull { number: number(parts.next())? },
        Some("issues") => number(parts.next()).map_or(Target::Repo, |number| Target::Issue { number }),
        _ => Target::Repo,
    };
    Some(Link { owner, repo: repo.to_string(), target })
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        let hex = |at: usize| bytes.get(at).and_then(|b| (*b as char).to_digit(16));
        if bytes[i] == b'%'
            && let (Some(a), Some(b)) = (hex(i + 1), hex(i + 2))
        {
            out.push((a * 16 + b) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// URL of the main remote (origin when there is one, else the only remote), read in one git call
fn main_remote_url(dir: &Path) -> Option<String> {
    // The address as it is written in the settings; asking git for it runs nothing
    let out = git(dir, &["config", "--get-regexp", r"^remote\..*\.url$"]).ok()?;
    let mut origin: Option<&str> = None;
    let mut single: Option<(&str, &str)> = None;
    let mut count = 0usize;
    for line in out.lines() {
        let Some((key, url)) = line.split_once(' ') else { continue };
        let Some(name) = key.strip_prefix("remote.").and_then(|k| k.strip_suffix(".url")) else { continue };
        if name == "origin" {
            origin = Some(url);
            continue;
        }
        match single {
            Some((prev, _)) if prev == name => single = Some((name, url)),
            Some(_) => count += 1,
            None => {
                count = 1;
                single = Some((name, url));
            }
        }
    }
    origin.or_else(|| (count == 1).then(|| single.unwrap().1)).map(str::to_string)
}

impl Link {
    fn page(&self) -> String {
        format!("https://github.com/{}/{}", self.owner, self.repo)
    }

    /// Whether the folder is a clone of this repository: its main remote leads there
    pub fn is_cloned_at(&self, dir: &Path) -> bool {
        main_remote_url(dir).and_then(|url| crate::remote::web_url(&url)).is_some_and(|url| url.eq_ignore_ascii_case(&self.page()))
    }
}

/// Read the link's issue or pull request. None for a link to a repository or a branch
pub fn read_item(link: &Link) -> Result<Option<Item>, WorktreeError> {
    let (kind, number) = match link.target {
        Target::Pull { number } => ("pulls", number),
        Target::Issue { number } => ("issues", number),
        _ => return Ok(None),
    };
    let path = format!("repos/{}/{}/{kind}/{number}", link.owner, link.repo);
    let json = read_api(&path)?;
    parse_item(link, &json).map(Some).ok_or_else(unreadable)
}

pub(crate) fn unreadable() -> WorktreeError {
    fail(plyfold_i18n::tr!(
        "GitHub の応答を解析できません",
        "Cannot read GitHub's answer",
        "无法读取 GitHub 的响应",
        "No se puede leer la respuesta de GitHub",
        "Não é possível ler a resposta do GitHub",
        "Impossible de lire la réponse de GitHub",
        "GitHub의 응답을 읽을 수 없습니다",
        "Не удалось прочитать ответ GitHub"
    ))
}

/// Read from GitHub's API, as the person when gh is signed in, else what is public
fn read_api(path: &str) -> Result<String, WorktreeError> {
    let dir = std::env::temp_dir();
    let by_gh = crate::remote::has_gh().then(|| crate::remote::run_network("gh", &dir, &["api", "--hostname", "github.com", path]).ok()).flatten();
    if let Some(json) = by_gh {
        return Ok(json);
    }
    let url = format!("https://api.github.com/{path}");
    crate::remote::run_network(
        "curl",
        &dir,
        &["-fsSL", "--globoff", "--max-time", "20", "--max-filesize", MAX_ITEM, "--proto", "=https", "--proto-redir", "=https", &url],
    )
}

/// A repository in the person's list
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RepoEntry {
    /// `owner/name`
    pub name: String,
    pub private: bool,
}

/// What a repository's lists hold
#[derive(Debug, Clone, Copy, PartialEq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ListKind {
    Issues,
    Pulls,
    Branches,
}

/// An open issue or pull request, or a branch
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Entry {
    /// None for a branch
    pub number: Option<u64>,
    /// The title, or the branch's name
    pub title: String,
    /// What it is started from
    pub link: String,
}

/// The repositories the person can work in, the last pushed to first (at most 100). Only gh knows who the person is
pub fn list_repos() -> Result<Vec<RepoEntry>, WorktreeError> {
    let needs_gh = || {
        fail(plyfold_i18n::tr!(
            "リポジトリの一覧を表示するには、GitHub CLI（gh）へのログインが必要です。ターミナルで gh auth login を実行してください。リンクまたは「所有者/リポジトリ」を入力する場合、ログインは不要です",
            "Listing your repositories needs the GitHub CLI (gh) signed in: run gh auth login in a terminal. A link or owner/repository works without it",
            "列出仓库需要登录 GitHub CLI（gh）：请在终端运行 gh auth login。输入链接或“所有者/仓库”则无需登录",
            "Para ver tus repositorios hace falta iniciar sesión en GitHub CLI (gh): ejecuta gh auth login en una terminal. Un enlace o propietario/repositorio funciona sin ello",
            "Para listar seus repositórios é preciso entrar no GitHub CLI (gh): execute gh auth login em um terminal. Um link ou proprietário/repositório funciona sem isso",
            "Pour lister vos dépôts, connectez-vous à GitHub CLI (gh) : exécutez gh auth login dans un terminal. Un lien ou propriétaire/dépôt fonctionne sans cela",
            "저장소 목록을 보려면 GitHub CLI(gh) 로그인이 필요합니다. 터미널에서 gh auth login을 실행하세요. 링크나 소유자/저장소 입력은 로그인 없이 사용할 수 있습니다",
            "Чтобы увидеть список репозиториев, войдите в GitHub CLI (gh): выполните gh auth login в терминале. Ссылка или владелец/репозиторий работают и без этого"
        ))
    };
    if !crate::remote::has_gh() {
        return Err(needs_gh());
    }
    let path = "user/repos?sort=pushed&per_page=100";
    let json = crate::remote::run_network("gh", &std::env::temp_dir(), &["api", "--hostname", "github.com", path]).map_err(|e| match e {
        WorktreeError::Git { stderr, .. } if stderr.contains("gh auth login") || stderr.contains("401") => needs_gh(),
        e => e,
    })?;
    parse_repos(&json).ok_or_else(unreadable)
}

fn parse_repos(json: &str) -> Option<Vec<RepoEntry>> {
    let v: Value = serde_json::from_str(json).ok()?;
    let entry = |r: &Value| Some(RepoEntry { name: r["full_name"].as_str()?.to_string(), private: r["private"].as_bool().unwrap_or(false) });
    Some(v.as_array()?.iter().filter_map(entry).collect())
}

/// `owner/name` of the repository a folder's main remote leads to, when that is on github.com
pub fn repo_of(dir: &Path) -> Option<String> {
    let url = main_remote_url(dir)?;
    let link = parse_link(&crate::remote::web_url(&url)?)?;
    Some(format!("{}/{}", link.owner, link.repo))
}

/// The open issues or pull requests of the link's repository, the last changed first, or its branches. `query` narrows
/// them: words, the number of one, or the start of a branch's name
pub fn list(link: &Link, kind: ListKind, query: &str) -> Result<Vec<Entry>, WorktreeError> {
    let (query, repo) = (query.trim(), format!("{}/{}", link.owner, link.repo));
    let what = match kind {
        ListKind::Branches => {
            let path = match query {
                "" => format!("repos/{repo}/branches?per_page=100"),
                q => format!("repos/{repo}/git/matching-refs/heads/{}", percent_encode(q, true)),
            };
            return parse_branches(link, &read_api(&path)?).ok_or_else(unreadable);
        }
        ListKind::Issues => "issue",
        ListKind::Pulls => "pr",
    };
    if let Some(number) = query.strip_prefix('#').unwrap_or(query).parse::<u64>().ok().filter(|n| *n > 0) {
        // The number of the other kind, or of none, is nothing found
        let one = read_api(&format!("repos/{repo}/issues/{number}")).ok().and_then(|json| serde_json::from_str::<Value>(&json).ok());
        return Ok(one.iter().filter(|v| v["pull_request"].is_object() == (kind == ListKind::Pulls)).filter_map(|v| entry(link, kind, v)).collect());
    }
    let q = percent_encode(&format!("repo:{repo} is:{what} is:open {query}"), false);
    let json = read_api(&format!("search/issues?per_page=50&sort=updated&q={q}"))?;
    let v: Value = serde_json::from_str(&json).map_err(|_| unreadable())?;
    Ok(v["items"].as_array().ok_or_else(unreadable)?.iter().filter_map(|v| entry(link, kind, v)).collect())
}

fn entry(link: &Link, kind: ListKind, v: &Value) -> Option<Entry> {
    let number = v["number"].as_u64()?;
    let page = if kind == ListKind::Pulls { "pull" } else { "issues" };
    Some(Entry { number: Some(number), title: v["title"].as_str()?.to_string(), link: format!("{}/{page}/{number}", link.page()) })
}

/// Branches come as `{name}`, and those that match as `{ref: "refs/heads/name"}`
fn parse_branches(link: &Link, json: &str) -> Option<Vec<Entry>> {
    let v: Value = serde_json::from_str(json).ok()?;
    let name = |b: &Value| b["name"].as_str().or_else(|| b["ref"].as_str()?.strip_prefix("refs/heads/")).map(str::to_string);
    let entry = |name: String| Entry { number: None, link: format!("{}/tree/{}", link.page(), percent_encode(&name, true)), title: name };
    Some(v.as_array()?.iter().filter_map(name).take(100).map(entry).collect())
}

fn percent_encode(s: &str, keep_slash: bool) -> String {
    s.bytes().fold(String::new(), |mut out, b| {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') || (keep_slash && b == b'/') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
        out
    })
}

fn parse_item(link: &Link, json: &str) -> Option<Item> {
    let v: Value = serde_json::from_str(json).ok()?;
    let own = v["head"]["repo"]["full_name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(&format!("{}/{}", link.owner, link.repo)));
    Some(Item {
        title: v["title"].as_str()?.to_string(),
        body: v["body"].as_str().unwrap_or_default().replace("\r\n", "\n"),
        url: v["html_url"].as_str()?.to_string(),
        head: own.then(|| v["head"]["ref"].as_str().map(str::to_string)).flatten(),
    })
}

/// Clone the link's repository to `dest`, which must not exist yet. Setting `stop` ends it
pub fn clone(link: &Link, dest: &Path, stop: &AtomicBool, on_progress: impl FnMut(Progress)) -> Result<(), WorktreeError> {
    let https = format!("{}.git", link.page());
    let ssh = format!("git@github.com:{}/{}.git", link.owner, link.repo);
    clone_from(&[&https, &ssh], dest, stop, on_progress).map_err(|e| match e {
        WorktreeError::Git { stderr, .. } if needs_sign_in(&stderr) => fail(plyfold_i18n::tr!(
            "{}/{} が見つからないか、読み取り権限がありません。非公開リポジトリの場合は、ターミナルで gh auth login と gh auth setup-git を実行してから、再試行してください",
            "{}/{} was not found, or you have no access to it. For a private repository, run gh auth login and gh auth setup-git in a terminal, then try again",
            "找不到 {}/{}，或没有读取权限。如果是私有仓库，请在终端运行 gh auth login 和 gh auth setup-git，然后重试",
            "No se encontró {}/{} o no tienes acceso. Si es un repositorio privado, ejecuta gh auth login y gh auth setup-git en una terminal y vuelve a intentarlo",
            "{}/{} não foi encontrado ou você não tem acesso. Se for um repositório privado, execute gh auth login e gh auth setup-git em um terminal e tente novamente",
            "{}/{} est introuvable ou vous n'y avez pas accès. Pour un dépôt privé, exécutez gh auth login et gh auth setup-git dans un terminal, puis réessayez",
            "{}/{}을(를) 찾을 수 없거나 읽을 권한이 없습니다. 비공개 저장소라면 터미널에서 gh auth login과 gh auth setup-git을 실행한 뒤 다시 시도하세요",
            "{}/{} не найден или у вас нет доступа. Если репозиторий закрытый, выполните в терминале gh auth login и gh auth setup-git и повторите попытку",
            link.owner,
            link.repo
        )),
        e => e,
    })
}

/// GitHub answers alike for a repository that is private and one that is not there
fn needs_sign_in(stderr: &str) -> bool {
    [
        "could not read Username",
        "Authentication failed",
        "Repository not found",
        "not found",
        "Permission denied",
        "Host key verification failed",
        "terminal prompts disabled",
    ]
    .iter()
    .any(|m| stderr.contains(m))
}

/// Try the addresses in turn, going on to the next only when one asks for a sign-in
fn clone_from(urls: &[&str], dest: &Path, stop: &AtomicBool, mut on_progress: impl FnMut(Progress)) -> Result<(), WorktreeError> {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let taken = || {
        fail(plyfold_i18n::tr!(
            "{} には、すでに別のファイルまたはフォルダーが存在します",
            "There is already something else at {}",
            "{} 处已有其他内容",
            "Ya hay otra cosa en {}",
            "Já existe outra coisa em {}",
            "Il y a déjà autre chose à l'emplacement {}",
            "{}에 이미 다른 항목이 있습니다",
            "По пути {} уже что-то есть",
            dest.display()
        ))
    };
    if dest.symlink_metadata().is_ok() {
        return Err(taken());
    }
    let (Some(parent), Some(name)) = (dest.parent(), dest.file_name()) else { return Err(taken()) };
    std::fs::create_dir_all(parent)?;
    let mut last = None;
    for url in urls {
        let part = parent.join(format!(".{}.{}-{}.partial", name.to_string_lossy(), std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        let done = run_clone(url, parent, &part, stop, &mut on_progress).and_then(|()| {
            if dest.symlink_metadata().is_ok() {
                return Err(taken());
            }
            Ok(std::fs::rename(&part, dest)?)
        });
        match done {
            Ok(()) => return Ok(()),
            Err(e) => {
                remove_part(&part);
                let again = matches!(&e, WorktreeError::Git { stderr, .. } if needs_sign_in(stderr));
                // What the first address said is what the person is told
                last.get_or_insert(e);
                if !again || stop.load(Ordering::Relaxed) {
                    break;
                }
            }
        }
    }
    Err(last.unwrap_or_else(taken))
}

/// The programs a stopped git had started may write for a moment longer
fn remove_part(part: &Path) {
    for _ in 0..20 {
        if part.symlink_metadata().is_err() || std::fs::remove_dir_all(part).is_ok() {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn run_clone(url: &str, dir: &Path, to: &Path, stop: &AtomicBool, on_progress: &mut impl FnMut(Progress)) -> Result<(), WorktreeError> {
    let mut cmd = crate::git_command();
    cmd.args(["clone", "--progress", "--origin", "origin", "--", url])
        .arg(to)
        .current_dir(dir)
        // The progress lines are read, so they must be in English
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GCM_INTERACTIVE", "never")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    // ssh asks on the terminal by itself. A command of the person's own is left as it is
    if url.starts_with("git@") && std::env::var_os("GIT_SSH_COMMAND").is_none() && git(dir, &["config", "--global", "--get", "core.sshCommand"]).is_err() {
        cmd.env("GIT_SSH_COMMAND", "ssh -oBatchMode=yes");
    }
    let mut child = cmd.spawn()?;
    let mut stderr = child.stderr.take().ok_or_else(|| std::io::Error::other("no stderr"))?;
    let (send, lines) = std::sync::mpsc::channel::<String>();
    // Not joined: a program git left behind may hold the pipe open after git was stopped
    std::thread::spawn(move || {
        let (mut buf, mut line) = ([0u8; 4096], Vec::new());
        while let Ok(n @ 1..) = stderr.read(&mut buf) {
            for b in &buf[..n] {
                if matches!(b, b'\r' | b'\n') {
                    if send.send(String::from_utf8_lossy(&line).into_owned()).is_err() {
                        return;
                    }
                    line.clear();
                } else {
                    line.push(*b);
                }
            }
        }
        let _ = send.send(String::from_utf8_lossy(&line).into_owned());
    });
    let (mut said, mut shown) = (Vec::new(), None);
    loop {
        if stop.load(Ordering::Relaxed) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(fail(plyfold_i18n::tr!(
                "クローンを中止しました",
                "The clone was cancelled",
                "已取消克隆",
                "Se canceló la clonación",
                "A clonagem foi cancelada",
                "Le clonage a été annulé",
                "클론을 취소했습니다",
                "Клонирование отменено"
            )));
        }
        match lines.recv_timeout(Duration::from_millis(100)) {
            Ok(line) => match progress(&line) {
                Some(p) if shown != Some(p) => {
                    shown = Some(p);
                    on_progress(p);
                }
                Some(_) => {}
                None if !line.trim().is_empty() => said.push(line),
                None => {}
            },
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        }
    }
    // git closed its output; it ends right after
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if stop.load(Ordering::Relaxed) {
            let _ = child.kill();
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    if status.success() {
        return Ok(());
    }
    let from = said.len().saturating_sub(12);
    Err(WorktreeError::Git { args: format!("clone {url}"), stderr: crate::remote::redact(said[from..].join("\n").trim()) })
}

/// One of git's progress lines: "Receiving objects:  45% (450/1000), 1.2 MiB"
fn progress(line: &str) -> Option<Progress> {
    let (what, rest) = line.trim_start_matches("remote: ").split_once(':')?;
    let stage = match what.trim() {
        "Receiving objects" => Stage::Receiving,
        "Resolving deltas" => Stage::Resolving,
        "Updating files" => Stage::CheckingOut,
        _ => return None,
    };
    let percent = rest.split_once('%')?.0.trim().parse().ok().filter(|p| *p <= 100)?;
    Some(Progress { stage, percent })
}

/// The branch a session starts from for the link, after bringing it in. None: the default one
pub fn start_from(dir: &Path, link: &Link, head: Option<&str>) -> Result<Option<String>, WorktreeError> {
    let need_remote = || crate::start::main_remote(dir).ok_or_else(|| WorktreeError::NotARepo(dir.to_path_buf()));
    match &link.target {
        Target::Repo | Target::Issue { .. } => Ok(None),
        Target::Branch { path } => {
            let remote = need_remote()?;
            let known = || branch_in(&remote_branches(dir, &remote), path);
            if let Some(branch) = known() {
                return Ok(Some(format!("{remote}/{branch}")));
            }
            crate::remote::run_network("git", dir, &["fetch", "--quiet", "--prune", "--", &remote])?;
            match known() {
                Some(branch) => Ok(Some(format!("{remote}/{branch}"))),
                None => Err(fail(plyfold_i18n::tr!(
                    "リンクのブランチが見つかりません: {path}",
                    "The link's branch was not found: {path}",
                    "找不到链接中的分支：{path}",
                    "No se encontró la rama del enlace: {path}",
                    "A branch do link não foi encontrada: {path}",
                    "La branche du lien est introuvable : {path}",
                    "링크의 브랜치를 찾을 수 없습니다: {path}",
                    "Ветка из ссылки не найдена: {path}"
                ))),
            }
        }
        Target::Pull { number } => {
            let remote = need_remote()?;
            if let Some(head) = head {
                // As it is now, not as it was at the last fetch
                let fetched = crate::remote::run_network("git", dir, &["fetch", "--quiet", "--prune", "--", &remote]);
                if fetched.is_ok() && remote_branches(dir, &remote).iter().any(|b| b == head) {
                    return Ok(Some(format!("{remote}/{head}")));
                }
            }
            // From a fork (or its branch is gone): GitHub keeps the changes under the pull request's number. Beside the
            // remote's own branches, so that a later fetch does not prune it
            let refspec = format!("+refs/pull/{number}/head:refs/remotes/{}", pull_name(*number));
            crate::remote::run_network("git", dir, &["fetch", "--quiet", "--", &remote, &refspec])?;
            Ok(Some(pull_name(*number)))
        }
    }
}

fn pull_name(number: u64) -> String {
    format!("pull/{number}")
}

/// Whether a session's start branch is a pull request brought in by its number, which is no branch to merge into
pub(crate) fn is_pull(repo: &Path, base: &str) -> bool {
    pull_number(repo, base).is_some()
}

/// The number of the pull request a start branch was brought in for (see [`start_from`]): one from a fork, whose author
/// may be anyone
pub fn pull_number(repo: &Path, base: &str) -> Option<u64> {
    let number = base.strip_prefix("pull/").filter(|n| n.bytes().all(|b| b.is_ascii_digit()))?.parse().ok()?;
    git(repo, &["remote"]).is_ok_and(|r| r.lines().all(|l| l.trim() != "pull")).then_some(number)
}

fn remote_branches(dir: &Path, remote: &str) -> Vec<String> {
    let prefix = format!("refs/remotes/{remote}/");
    git(dir, &["for-each-ref", "--format=%(refname)", &prefix])
        .unwrap_or_default()
        .lines()
        .filter_map(|l| l.trim().strip_prefix(&prefix))
        .filter(|b| *b != "HEAD")
        .map(str::to_string)
        .collect()
}

/// The branch a link's `<branch>/<path in it>` names: the longest that fits
fn branch_in(branches: &[String], path: &str) -> Option<String> {
    branches.iter().filter(|b| path == b.as_str() || path.strip_prefix(b.as_str()).is_some_and(|r| r.starts_with('/'))).max_by_key(|b| b.len()).cloned()
}

/// The command that installs a repository's dependencies, told by the lock file in its root. Only a suggestion: nothing
/// here runs it
pub fn suggested_setup(root: &Path) -> Option<&'static str> {
    [
        ("pnpm-lock.yaml", "pnpm install --frozen-lockfile"),
        ("bun.lock", "bun install --frozen-lockfile"),
        ("bun.lockb", "bun install --frozen-lockfile"),
        ("yarn.lock", "yarn install"),
        ("package-lock.json", "npm ci"),
        ("uv.lock", "uv sync"),
        ("poetry.lock", "poetry install"),
        ("Gemfile.lock", "bundle install"),
        ("composer.lock", "composer install"),
    ]
    .into_iter()
    .find(|(file, _)| root.join(file).is_file())
    .map(|(_, command)| command)
}

/// Where a repository goes under the folder for clones
pub fn destination(folder: &Path, link: &Link) -> PathBuf {
    folder.join(&link.owner).join(&link.repo)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn link(target: Target) -> Link {
        Link { owner: "octo".into(), repo: "hello.js".into(), target }
    }

    #[test]
    fn links_name_a_repository_and_what_to_start_from() {
        for text in [
            "https://github.com/octo/hello.js",
            " github.com/octo/hello.js/ ",
            "https://GitHub.com/octo/hello.js.git",
            "git@github.com:octo/hello.js.git",
            "https://github.com/octo/hello.js/actions?query=x",
            "https://github.com/octo/hello.js/issues",
        ] {
            assert_eq!(parse_link(text), Some(link(Target::Repo)), "{text}");
        }
        assert_eq!(parse_link("https://github.com/octo/hello.js/tree/feat/a%23b/src#L1"), Some(link(Target::Branch { path: "feat/a#b/src".into() })));
        assert_eq!(parse_link("https://github.com/octo/hello.js/pull/12/files"), Some(link(Target::Pull { number: 12 })));
        assert_eq!(parse_link("https://github.com/octo/hello.js/issues/7#issuecomment-1"), Some(link(Target::Issue { number: 7 })));
    }

    #[test]
    fn what_is_no_repository_link_is_refused() {
        for text in [
            "",
            "~/projects/x",
            "https://github.com/octo",
            "https://github.com/octo/..",
            "https://github.com/octo/.git",
            "https://github.com/-x/y",
            "https://github.com/x/-y",
            "https://github.com/o o/x",
            "https://github.com.evil.example/a/b",
            "https://evil.example/github.com/a/b",
            "https://github.com@evil.example/a/b",
            "https://github.com/orgs/octo/people",
            "https://github.com/octo/x/pull/abc",
            "https://github.com/octo/%2e%2e",
            "ext::sh -c x",
        ] {
            assert_eq!(parse_link(text), None, "{text}");
        }
    }

    #[test]
    fn lists_lead_to_links_that_can_be_read() {
        let l = link(Target::Repo);
        let odd = "feat/a#b c%d";
        let branches = parse_branches(&l, &serde_json::json!([{ "name": "main" }, { "ref": format!("refs/heads/{odd}") }, {}]).to_string()).unwrap();
        assert_eq!(branches.iter().map(|b| b.title.as_str()).collect::<Vec<_>>(), ["main", odd]);
        assert_eq!(parse_link(&branches[1].link), Some(link(Target::Branch { path: odd.into() })));
        let v = serde_json::json!({ "number": 7, "title": "T" });
        assert_eq!(parse_link(&entry(&l, ListKind::Issues, &v).unwrap().link), Some(link(Target::Issue { number: 7 })));
        assert_eq!(parse_link(&entry(&l, ListKind::Pulls, &v).unwrap().link), Some(link(Target::Pull { number: 7 })));
        let repos = parse_repos(r#"[{"full_name":"octo/a","private":true},{"full_name":"octo/b"}]"#).unwrap();
        assert_eq!(repos, [RepoEntry { name: "octo/a".into(), private: true }, RepoEntry { name: "octo/b".into(), private: false }]);
        assert_eq!(percent_encode("repo:a/b x&q=あ", false), "repo%3Aa%2Fb%20x%26q%3D%E3%81%82");
    }

    #[test]
    #[ignore = "reads from GitHub"]
    fn lists_are_read_from_github() {
        let l = parse_link("https://github.com/cli/cli").unwrap();
        for (kind, query) in [(ListKind::Issues, ""), (ListKind::Pulls, ""), (ListKind::Issues, "auth"), (ListKind::Branches, ""), (ListKind::Branches, "tru")]
        {
            assert!(!list(&l, kind, query).unwrap().is_empty(), "{kind:?} {query}");
        }
        let first = &list(&l, ListKind::Issues, "").unwrap()[0];
        assert_eq!(&list(&l, ListKind::Issues, &format!("#{}", first.number.unwrap())).unwrap()[0], first);
        assert!(list(&l, ListKind::Pulls, &first.number.unwrap().to_string()).unwrap().is_empty());
    }

    #[test]
    fn the_longest_branch_of_a_link_is_taken() {
        let have = ["feat".to_string(), "feat/a".into(), "main".into()];
        assert_eq!(branch_in(&have, "feat/a/src/x.ts").as_deref(), Some("feat/a"));
        assert_eq!(branch_in(&have, "main").as_deref(), Some("main"));
        assert_eq!(branch_in(&have, "mainline"), None);
    }

    #[test]
    fn progress_lines_are_read() {
        assert_eq!(progress("Receiving objects:  45% (450/1000), 1.2 MiB | 3 MiB/s"), Some(Progress { stage: Stage::Receiving, percent: 45 }));
        assert_eq!(progress("Resolving deltas: 100% (3/3), done."), Some(Progress { stage: Stage::Resolving, percent: 100 }));
        assert_eq!(progress("remote: Counting objects: 10% (1/10)"), None);
        assert_eq!(progress("fatal: repository 'x' not found"), None);
    }

    #[test]
    fn a_pull_requests_branch_counts_only_in_the_same_repository() {
        let json = |from: &str| format!(r#"{{"title":"T","body":null,"html_url":"u","head":{{"ref":"fix","repo":{{"full_name":"{from}"}}}}}}"#);
        let l = link(Target::Pull { number: 1 });
        assert_eq!(parse_item(&l, &json("Octo/hello.js")).unwrap().head.as_deref(), Some("fix"));
        assert_eq!(parse_item(&l, &json("fork/hello.js")).unwrap().head, None);
    }

    fn run(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    /// A repository standing in for GitHub's, with a branch and a pull request from a fork
    fn upstream(dir: &Path) -> String {
        let up = dir.join("up");
        std::fs::create_dir(&up).unwrap();
        run(&up, &["init", "-q"]);
        std::fs::write(up.join("a.txt"), "a").unwrap();
        run(&up, &["add", "."]);
        run(&up, &["commit", "-qm", "one"]);
        run(&up, &["checkout", "-q", "-b", "feat/x"]);
        run(&up, &["commit", "-q", "--allow-empty", "-m", "two"]);
        run(&up, &["checkout", "-q", "--detach"]);
        run(&up, &["commit", "-q", "--allow-empty", "-m", "from a fork"]);
        run(&up, &["update-ref", "refs/pull/3/head", "HEAD"]);
        run(&up, &["checkout", "-q", "main"]);
        format!("file://{}", up.display())
    }

    #[test]
    fn a_clone_starts_from_what_the_link_names() {
        let dir = tempfile::tempdir().unwrap();
        let url = upstream(dir.path());
        let dest = dir.path().join("clones/octo/hello.js");
        clone_from(&[&url], &dest, &AtomicBool::new(false), |_| {}).unwrap();
        assert_eq!(std::fs::read_dir(dest.parent().unwrap()).unwrap().count(), 1, "nothing is left beside it");
        assert_eq!(start_from(&dest, &link(Target::Repo), None).unwrap(), None);
        assert_eq!(start_from(&dest, &link(Target::Branch { path: "feat/x/src".into() }), None).unwrap().as_deref(), Some("origin/feat/x"));
        assert!(start_from(&dest, &link(Target::Branch { path: "gone".into() }), None).is_err());
        assert_eq!(start_from(&dest, &link(Target::Pull { number: 3 }), Some("feat/x")).unwrap().as_deref(), Some("origin/feat/x"));
        let base = start_from(&dest, &link(Target::Pull { number: 3 }), None).unwrap().unwrap();
        assert_eq!(base, "pull/3");
        // The fetch before a session starts keeps it, and its work goes to the default branch
        let trees = crate::Worktrees::new(dir.path().join("wt"));
        let wt = trees.create_session(&dest, "s1", &crate::start::SessionStart { base: Some(base.clone()), name_from: String::new() }).unwrap();
        assert_eq!(git(&wt.path, &["log", "-1", "--format=%s"]).unwrap().trim(), "from a fork");
        assert_eq!(crate::start::merge_target(&dest, &base), "main");
    }

    #[test]
    fn a_clone_that_ends_early_leaves_nothing_and_touches_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let url = upstream(dir.path());
        let dest = dir.path().join("clones/octo/hello.js");
        assert!(clone_from(&[&url], &dest, &AtomicBool::new(true), |_| {}).is_err());
        let gone = format!("file://{}", dir.path().join("none").display());
        assert!(clone_from(&[&gone], &dest, &AtomicBool::new(false), |_| {}).is_err());
        assert_eq!(std::fs::read_dir(dest.parent().unwrap()).unwrap().count(), 0);
        std::fs::create_dir(&dest).unwrap();
        std::fs::write(dest.join("mine"), "x").unwrap();
        assert!(clone_from(&[&url], &dest, &AtomicBool::new(false), |_| {}).is_err());
        assert_eq!(std::fs::read_to_string(dest.join("mine")).unwrap(), "x");
    }

    /// Against GitHub itself: cargo test -p plyfold-worktree github -- --ignored
    #[test]
    #[ignore = "needs the network"]
    fn a_public_repository_is_cloned_and_read() {
        let dir = tempfile::tempdir().unwrap();
        let link = parse_link("https://github.com/octocat/Hello-World/pull/1").unwrap();
        let item = read_item(&link).unwrap().unwrap();
        assert!(!item.title.is_empty() && item.url.ends_with("/pull/1"));
        let dest = destination(dir.path(), &link);
        let mut seen = 0;
        clone(&link, &dest, &AtomicBool::new(false), |_| seen += 1).unwrap();
        assert!(seen > 0 && link.is_cloned_at(&dest));
        assert_eq!(start_from(&dest, &link, None).unwrap().as_deref(), Some("pull/1"));
        let missing = parse_link("https://github.com/octocat/no-such-repository-here").unwrap();
        let error = clone(&missing, &destination(dir.path(), &missing), &AtomicBool::new(false), |_| {}).unwrap_err().to_string();
        assert!(error.contains("gh auth login"), "{error}");
    }

    #[test]
    fn a_clone_is_known_by_its_remote() {
        let dir = tempfile::tempdir().unwrap();
        run(dir.path(), &["init", "-q"]);
        assert!(!link(Target::Repo).is_cloned_at(dir.path()));
        assert_eq!(repo_of(dir.path()), None);
        // Single non-origin remote counts as the main remote
        run(dir.path(), &["remote", "add", "upstream", "git@github.com:Octo/Hello.js.git"]);
        assert!(link(Target::Repo).is_cloned_at(dir.path()));
        assert_eq!(repo_of(dir.path()).as_deref(), Some("Octo/Hello.js"));
        // Two non-origin remotes: ambiguous, neither counts as main
        run(dir.path(), &["remote", "add", "fork", "git@github.com:Other/Hello.js.git"]);
        assert!(!link(Target::Repo).is_cloned_at(dir.path()));
        assert_eq!(repo_of(dir.path()), None);
        // Adding origin takes precedence over other remotes
        run(dir.path(), &["remote", "add", "origin", "git@github.com:Octo/Hello.js.git"]);
        assert!(link(Target::Repo).is_cloned_at(dir.path()));
        assert_eq!(repo_of(dir.path()).as_deref(), Some("Octo/Hello.js"));
        assert!(!link(Target::Repo).is_cloned_at(&dir.path().join("missing")));
    }
}
