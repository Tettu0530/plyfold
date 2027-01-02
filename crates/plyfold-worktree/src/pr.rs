//! What a pull request says back, read with gh: the end of a failed check's log, the comments of its reviewers and its
//! conversation. Nothing here writes to GitHub.
//!
//! All of it is other people's text. What the eye would not see is taken out (control and terminal codes, characters that
//! are invisible or turn the direction of the text), since the person reads it before an agent does, and everything is
//! bounded in size.

use std::path::Path;

use serde::Serialize;
use serde_json::Value;

use crate::WorktreeError;
use crate::github::{unreadable, valid_owner, valid_repo};
use crate::remote::{Keep, PullRequest, pull_request_by, redact, run_network_bounded, signed_out};

/// The end of a job's log that is looked at. The failed step may be followed by others that clean up
const MAX_LOG_READ: usize = 8 * 1024 * 1024;
/// The end of the failed step that is shown
const MAX_LOG: usize = 12 * 1024;
const MAX_LOG_LINES: usize = 150;
const MAX_JOB: usize = 1024 * 1024;

const MAX_FEEDBACK_READ: usize = 32 * 1024 * 1024;
/// Characters of one comment
const MAX_COMMENT: usize = 4000;
/// Characters of all of them together
const MAX_COMMENTS: usize = 400_000;

/// Where a pull request is
#[derive(Debug, Clone, PartialEq)]
pub struct Address {
    pub host: String,
    pub owner: String,
    pub repo: String,
    pub number: u64,
}

/// Read "https://host/owner/repo/pull/12", with or without what follows
pub fn parse_address(url: &str) -> Option<Address> {
    let rest = url.trim().strip_prefix("https://").or_else(|| url.trim().strip_prefix("http://"))?;
    let rest = rest.split(['?', '#']).next()?;
    let mut parts = rest.split('/');
    let host = parts.next().filter(|h| !h.is_empty() && h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':')))?;
    let host = host.strip_prefix("www.").unwrap_or(host).to_ascii_lowercase();
    let owner = parts.next().filter(|o| valid_owner(o))?.to_string();
    let repo = parts.next().filter(|r| valid_repo(r))?.to_string();
    if parts.next() != Some("pull") {
        return None;
    }
    let number = parts.next()?.parse().ok().filter(|n| *n > 0)?;
    Some(Address { host, owner, repo, number })
}

impl Address {
    fn same_repo(&self, other: &Address) -> bool {
        self.host == other.host && self.owner.eq_ignore_ascii_case(&other.owner) && self.repo.eq_ignore_ascii_case(&other.repo)
    }

    /// The job a check's details lead to, when that is GitHub Actions in this repository. Any service can put any address
    /// there
    pub(crate) fn job(&self, details: &str) -> Option<u64> {
        let rest = details.strip_prefix("https://")?.split(['?', '#']).next()?;
        let parts: Vec<&str> = rest.split('/').collect();
        let [host, owner, repo, "actions", "runs", _, "job", job] = parts[..] else { return None };
        let same = host.eq_ignore_ascii_case(&self.host) && owner.eq_ignore_ascii_case(&self.owner) && repo.eq_ignore_ascii_case(&self.repo);
        same.then(|| job.parse().ok()).flatten()
    }
}

fn fail(message: String) -> WorktreeError {
    WorktreeError::Op(message)
}

/// The pull request the person names by number or address, which must be in the repository of the folder
pub fn find(dir: &Path, text: &str) -> Result<PullRequest, WorktreeError> {
    find_by("gh", dir, text)
}

fn find_by(gh: &str, dir: &Path, text: &str) -> Result<PullRequest, WorktreeError> {
    let text = text.trim();
    let named = parse_address(text);
    let number = named.as_ref().map(|a| a.number).or_else(|| text.strip_prefix('#').unwrap_or(text).parse().ok().filter(|n| *n > 0));
    let Some(number) = number else {
        return Err(fail(plyfold_i18n::tr!(
            "PR の番号または URL を入力してください",
            "Enter the number or the URL of a PR",
            "请输入 PR 的编号或 URL",
            "Introduce el número o la URL de un PR",
            "Informe o número ou a URL de um PR",
            "Saisissez le numéro ou l'URL d'une PR",
            "PR 번호나 URL을 입력하세요",
            "Введите номер или URL PR"
        )));
    };
    // Asked for by number alone, so gh looks in the folder's repository whatever the address says
    let found = match pull_request_by(gh, dir, Some(&number.to_string())) {
        Err(WorktreeError::Op(said)) if said.contains("Could not resolve to a PullRequest") => None,
        found => found?,
    };
    let Some(pr) = found else {
        return Err(fail(plyfold_i18n::tr!(
            "このリポジトリに PR #{number} はありません",
            "There is no PR #{number} in this repository",
            "此仓库中没有 PR #{number}",
            "No hay ningún PR #{number} en este repositorio",
            "Não há PR #{number} neste repositório",
            "Il n'y a pas de PR #{number} dans ce dépôt",
            "이 저장소에는 PR #{number}이(가) 없습니다",
            "В этом репозитории нет PR #{number}"
        )));
    };
    let elsewhere = named.is_some_and(|named| parse_address(&pr.url).is_none_or(|here| !here.same_repo(&named)));
    if elsewhere {
        return Err(fail(plyfold_i18n::tr!(
            "別のリポジトリの PR はリンクできません",
            "A PR of another repository cannot be linked",
            "无法关联其他仓库的 PR",
            "No se puede vincular un PR de otro repositorio",
            "Não é possível vincular um PR de outro repositório",
            "Impossible de lier une PR d'un autre dépôt",
            "다른 저장소의 PR은 연결할 수 없습니다",
            "Нельзя связать PR из другого репозитория"
        )));
    }
    Ok(pr)
}

/// Read from GitHub with gh. It may fail for want of a sign-in, which is said as such
fn ask(gh: &str, dir: &Path, host: &str, args: &[&str], keep: Keep) -> Result<String, WorktreeError> {
    let (status, out, err) = run_network_bounded(gh, dir, args, keep)?;
    if status.success() {
        return Ok(String::from_utf8_lossy(&out).into_owned());
    }
    let problem = redact(String::from_utf8_lossy(&err).trim());
    Err(signed_out(status, &problem, host).unwrap_or(WorktreeError::Git { args: format!("gh {}", args.first().copied().unwrap_or_default()), stderr: problem }))
}

fn need_address(pr: &str) -> Result<Address, WorktreeError> {
    parse_address(pr).ok_or_else(unreadable)
}

// ---- The log of a failed check

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CheckLog {
    /// The step that failed, when GitHub says which
    pub step: Option<String>,
    /// The end of its output
    pub text: String,
    /// There is more before it
    pub cut: bool,
}

/// The end of the log of a job of GitHub Actions, from the step that failed. `pr` is the address of its pull request
pub fn check_log(dir: &Path, pr: &str, job: u64) -> Result<CheckLog, WorktreeError> {
    check_log_by("gh", dir, pr, job)
}

fn check_log_by(gh: &str, dir: &Path, pr: &str, job: u64) -> Result<CheckLog, WorktreeError> {
    let at = need_address(pr)?;
    let path = format!("repos/{}/{}/actions/jobs/{job}", at.owner, at.repo);
    let step = failed_step(&ask(gh, dir, &at.host, &["api", "--hostname", &at.host, &path], Keep::First(MAX_JOB))?);
    let path = format!("{path}/logs");
    // Newer versions of gh hold back an answer with terminal codes in it unless told otherwise, and older ones do not know
    // the option. The codes are taken out below
    let log = match ask(gh, dir, &at.host, &["api", "--hostname", &at.host, "--allow-escape-sequences", &path], Keep::Last(MAX_LOG_READ)) {
        Err(WorktreeError::Git { stderr, .. }) if stderr.contains("unknown flag") => {
            ask(gh, dir, &at.host, &["api", "--hostname", &at.host, &path], Keep::Last(MAX_LOG_READ))
        }
        log => log,
    }?;
    Ok(end_of_log(&log, step))
}

/// A step of a job, with the seconds it began and ended in ("2026-01-02T03:04:05")
#[derive(Debug, Clone, PartialEq)]
struct Step {
    name: String,
    from: String,
    to: String,
}

fn failed_step(job: &str) -> Option<Step> {
    let v: Value = serde_json::from_str(job).ok()?;
    let step = v["steps"].as_array()?.iter().find(|s| matches!(s["conclusion"].as_str(), Some("failure" | "timed_out")))?;
    let second = |at: &Value| at.as_str().and_then(|at| at.get(..19)).map(str::to_string);
    Some(Step { name: one_line(step["name"].as_str()?), from: second(&step["started_at"])?, to: second(&step["completed_at"])? })
}

/// The second a line of a log was written in, and the line itself: "2026-01-02T03:04:05.1234567Z text"
fn stamped(line: &str) -> (Option<&str>, &str) {
    let line = line.trim_start_matches('\u{feff}');
    match line.split_once(' ').unwrap_or((line, "")) {
        (at, text) if at.len() >= 20 && at.ends_with('Z') && at.as_bytes()[10] == b'T' && at.is_ascii() => (at.get(..19), text),
        _ => (None, line),
    }
}

/// The log is one text for the whole job, so the failed step is found by the time of its lines, then by the marks the
/// runner leaves: a step starts with its command and ends with its error
fn end_of_log(log: &str, step: Option<Step>) -> CheckLog {
    let mut now = "";
    let all: Vec<(&str, &str)> = log
        .lines()
        .map(|line| {
            let (at, text) = stamped(line);
            now = at.unwrap_or(now);
            (now, text)
        })
        .collect();
    let mut lines: Vec<&str> = match &step {
        Some(step) => all.iter().filter(|(at, _)| (step.from.as_str()..=step.to.as_str()).contains(at)).map(|(_, text)| *text).collect(),
        None => Vec::new(),
    };
    if lines.is_empty() {
        lines = all.iter().map(|(_, text)| *text).collect();
    }
    if let Some(end) = lines.iter().rposition(|l| l.starts_with("##[error]")) {
        lines.truncate(end + 1);
    }
    if let Some(start) = lines.iter().rposition(|l| l.starts_with("##[group]Run ")) {
        lines.drain(..start);
    }
    let text = clean(&lines.join("\n"), Returns::Overwrite);
    let (text, cut) = tail(text.trim_end());
    CheckLog { step: step.map(|s| s.name), text, cut }
}

/// The last lines that fit, and whether any were left out
fn tail(text: &str) -> (String, bool) {
    let from_line = text.rmatch_indices('\n').nth(MAX_LOG_LINES - 1).map_or(0, |(at, _)| at + 1);
    let mut from = from_line.max(text.len().saturating_sub(MAX_LOG));
    if from > from_line {
        while !text.is_char_boundary(from) {
            from += 1;
        }
        // From the start of a line, unless that one line is all there is
        from = text[from..].find('\n').map_or(from, |at| from + at + 1);
    }
    (text[from..].to_string(), from > 0)
}

// ---- Comments

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Remark {
    pub id: String,
    pub author: String,
    pub text: String,
    /// Cut to its first part
    pub cut: bool,
    /// Its page, when GitHub gave one
    pub url: Option<String>,
    /// As GitHub writes it ("2026-01-02T03:04:05Z")
    pub at: String,
    /// The verdict of a review ("APPROVED", "CHANGES_REQUESTED"…). None for a comment
    pub review: Option<String>,
}

/// Comments on a place in the changes
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Thread {
    pub id: String,
    pub path: String,
    /// None for a comment on the whole file
    pub line: Option<u64>,
    pub resolved: bool,
    /// The lines it is about have changed since
    pub outdated: bool,
    pub comments: Vec<Remark>,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize)]
pub struct Feedback {
    /// The unresolved first, each half in the order they were started
    pub threads: Vec<Thread>,
    /// Comments on the pull request itself and what was written with its reviews, the oldest first
    pub conversation: Vec<Remark>,
    /// There is more on GitHub than is listed here
    pub more: bool,
}

const FEEDBACK: &str = "query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){\
reviewThreads(last:100){totalCount nodes{id isResolved isOutdated path line originalLine \
comments(first:30){totalCount nodes{id author{login} body url createdAt isMinimized}}}}\
reviews(last:50){totalCount nodes{id author{login} body url submittedAt state isMinimized}}\
comments(last:100){totalCount nodes{id author{login} body url createdAt isMinimized}}}}}";

/// What reviewers and others wrote on the pull request at the address `pr`
pub fn feedback(dir: &Path, pr: &str) -> Result<Feedback, WorktreeError> {
    feedback_by("gh", dir, pr)
}

fn feedback_by(gh: &str, dir: &Path, pr: &str) -> Result<Feedback, WorktreeError> {
    let at = need_address(pr)?;
    // -f passes a text as it is; -F makes a number of one
    let (query, owner, repo, number) =
        (format!("query={FEEDBACK}"), format!("owner={}", at.owner), format!("repo={}", at.repo), format!("number={}", at.number));
    let args = ["api", "graphql", "--hostname", &at.host, "-f", &query, "-f", &owner, "-f", &repo, "-F", &number];
    parse_feedback(&ask(gh, dir, &at.host, &args, Keep::First(MAX_FEEDBACK_READ))?).ok_or_else(unreadable)
}

fn parse_feedback(json: &str) -> Option<Feedback> {
    let v: Value = serde_json::from_str(json).ok()?;
    let pr = v["data"]["repository"]["pullRequest"].as_object()?;
    let nodes = |list: &Value| list["nodes"].as_array().cloned().unwrap_or_default();
    let missing = |list: &Value| list["totalCount"].as_u64().unwrap_or(0) > nodes(list).len() as u64;

    let mut more = ["reviewThreads", "reviews", "comments"].iter().any(|list| missing(&pr[*list]));
    let mut threads = Vec::new();
    for t in nodes(&pr["reviewThreads"]) {
        more |= missing(&t["comments"]);
        let comments: Vec<Remark> = nodes(&t["comments"]).iter().filter_map(remark).collect();
        if comments.is_empty() {
            continue;
        }
        threads.push(Thread {
            id: t["id"].as_str()?.to_string(),
            path: one_line(t["path"].as_str().unwrap_or_default()),
            line: t["line"].as_u64().or_else(|| t["originalLine"].as_u64()),
            resolved: t["isResolved"].as_bool().unwrap_or(false),
            outdated: t["isOutdated"].as_bool().unwrap_or(false),
            comments,
        });
    }
    threads.sort_by_key(|t| t.resolved);
    let said = nodes(&pr["reviews"]).into_iter().chain(nodes(&pr["comments"]));
    let mut conversation: Vec<Remark> = said.filter_map(|r| remark(&r)).collect();
    conversation.sort_by(|a, b| a.at.cmp(&b.at));

    // What is resolved gives way first, and of the conversation the oldest
    let mut left = MAX_COMMENTS;
    let mut fits = |length: usize| {
        let fits = length <= left;
        left = if fits { left - length } else { 0 };
        fits
    };
    let length = |r: &Remark| r.text.chars().count();
    let before = threads.len() + conversation.len();
    let (mut open, mut resolved): (Vec<_>, Vec<_>) = threads.into_iter().partition(|t| !t.resolved);
    open.retain(|t| fits(t.comments.iter().map(length).sum()));
    conversation.reverse();
    conversation.retain(|r| fits(length(r)));
    conversation.reverse();
    resolved.retain(|t| fits(t.comments.iter().map(length).sum()));
    open.append(&mut resolved);
    more |= open.len() + conversation.len() < before;
    Some(Feedback { threads: open, conversation, more })
}

/// None for one that says nothing (a review with a verdict only) or that was hidden on GitHub, as spam is
fn remark(v: &Value) -> Option<Remark> {
    if v["isMinimized"] == true {
        return None;
    }
    let body = clean(v["body"].as_str()?, Returns::Break);
    let body = body.trim();
    if body.is_empty() {
        return None;
    }
    let text: String = body.chars().take(MAX_COMMENT).collect();
    Some(Remark {
        id: v["id"].as_str()?.to_string(),
        // An account that was deleted
        author: one_line(v["author"]["login"].as_str().unwrap_or("ghost")),
        cut: text.len() < body.len(),
        text,
        url: v["url"].as_str().filter(|u| is_page(u)).map(str::to_string),
        at: v["createdAt"].as_str().or_else(|| v["submittedAt"].as_str()).unwrap_or_default().to_string(),
        review: v["state"].as_str().map(str::to_string),
    })
}

/// A page to link to, which is also written into prompts: nothing in it may end the line or be unseen
pub(crate) fn is_page(url: &str) -> bool {
    (url.starts_with("https://") || url.starts_with("http://")) && !url.chars().any(|c| c.is_whitespace() || c.is_control() || hidden(c))
}

// ---- Cleaning

/// What a carriage return on its own means
#[derive(Clone, Copy, PartialEq)]
enum Returns {
    /// A new line
    Break,
    /// The line is written over, as progress bars do: what was written last stays
    Overwrite,
}

/// A name for one line of the screen or of a prompt
pub(crate) fn one_line(text: &str) -> String {
    clean(text, Returns::Break).split_whitespace().collect::<Vec<_>>().join(" ").chars().take(300).collect()
}

/// Take out terminal codes, control characters and characters that are invisible or turn the direction of the text
fn clean(text: &str, returns: Returns) -> String {
    let mut out = String::with_capacity(text.len());
    let mut line = 0;
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\u{1b}' => match chars.next_if(|c| !c.is_control()) {
                Some('[') => skip_csi(&mut chars),
                // A string (a window title, a link) up to its end; one without an end gives way at the end of the line
                Some(']' | 'P' | 'X' | '^' | '_') => skip_string(&mut chars),
                Some(' '..='/') => {
                    while chars.next_if(|c| matches!(c, ' '..='/')).is_some() {}
                    chars.next_if(|c| matches!(c, '0'..='~'));
                }
                _ => {}
            },
            '\u{9b}' => skip_csi(&mut chars),
            '\u{90}' | '\u{98}' | '\u{9d}'..='\u{9f}' => skip_string(&mut chars),
            '\r' => {
                let ends = chars.peek().is_none_or(|c| *c == '\n' || *c == '\r');
                match returns {
                    _ if ends => {}
                    Returns::Overwrite => out.truncate(line),
                    Returns::Break => {
                        out.push('\n');
                        line = out.len();
                    }
                }
            }
            '\n' | '\u{85}' | '\u{2028}' | '\u{2029}' => {
                out.push('\n');
                line = out.len();
            }
            '\t' => out.push('\t'),
            c if c.is_control() || hidden(c) => {}
            c => out.push(c),
        }
    }
    out
}

fn skip_csi(chars: &mut std::iter::Peekable<std::str::Chars>) {
    while chars.next_if(|c| matches!(c, ' '..='?')).is_some() {}
    chars.next_if(|c| matches!(c, '@'..='~'));
}

fn skip_string(chars: &mut std::iter::Peekable<std::str::Chars>) {
    while let Some(c) = chars.next_if(|c| *c != '\n') {
        if matches!(c, '\u{7}' | '\u{9c}') || (c == '\u{1b}' && chars.next_if_eq(&'\\').is_some()) {
            break;
        }
    }
}

/// Characters that are not seen but are read: text in them would reach an agent past the person who looks at it. The
/// joiners stay, which some scripts and emoji need, and the mark that asks for a coloured emoji
fn hidden(c: char) -> bool {
    matches!(c, '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}' | '\u{180b}'..='\u{180f}' | '\u{200b}' | '\u{200e}' | '\u{200f}' | '\u{3164}' | '\u{fe00}'..='\u{fe0e}' | '\u{ffa0}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e0fff}')
}

#[cfg(test)]
mod tests {
    use super::*;

    const PR: &str = "https://github.com/acme/shop/pull/7";

    #[test]
    fn reads_the_address_of_a_pull_request() {
        let at = parse_address(PR).unwrap();
        assert_eq!((at.host.as_str(), at.owner.as_str(), at.repo.as_str(), at.number), ("github.com", "acme", "shop", 7));
        assert_eq!(parse_address("https://www.github.com/acme/shop/pull/7/files?w=1#diff"), Some(at));
        assert_eq!(parse_address("https://ghe.example.com/acme/shop/pull/7").unwrap().host, "ghe.example.com");
        for other in ["https://github.com/acme/shop/issues/7", "https://github.com/acme/../pull/7", "https://me:x@github.com/acme/shop/pull/7", "--web", "7"] {
            assert_eq!(parse_address(other), None, "{other}");
        }
    }

    #[test]
    fn only_a_job_of_this_repository_has_a_log() {
        let at = parse_address(PR).unwrap();
        assert_eq!(at.job("https://github.com/Acme/shop/actions/runs/5/job/61"), Some(61));
        assert_eq!(at.job("https://github.com/acme/shop/actions/runs/5/job/61?pr=7"), Some(61));
        for other in [
            "https://github.com/acme/other/actions/runs/5/job/61",
            "https://ci.example.com/acme/shop/actions/runs/5/job/61",
            "https://github.com/acme/shop/actions/runs/5",
            "https://github.com/acme/shop/actions/runs/5/job/61/../../x",
            "https://github.com/acme/shop/runs/61",
        ] {
            assert_eq!(at.job(other), None, "{other}");
        }
    }

    #[test]
    fn takes_out_what_the_eye_does_not_see() {
        assert_eq!(clean("\u{1b}[1;31merror\u{1b}[0m: \u{9b}4mx\u{1b}(B", Returns::Break), "error: x");
        assert_eq!(clean("\u{1b}]8;;https://evil.example\u{1b}\\link\u{1b}]8;;\u{7}!", Returns::Break), "link!");
        assert_eq!(clean("\u{1b}]0;no end\nnext", Returns::Break), "\nnext");
        assert_eq!(clean("a\0\u{8}\u{7f}b\tc", Returns::Break), "ab\tc");
        assert_eq!(clean("x\u{202e}y\u{200b}z\u{e0041}\u{e0042}", Returns::Break), "xyz");
        assert_eq!(clean("a\u{fe01}\u{200f}\u{3164}\u{180e}b", Returns::Break), "ab");
        assert_eq!(clean("👩\u{200d}💻 ❤\u{fe0f}", Returns::Break), "👩\u{200d}💻 ❤\u{fe0f}");
        assert!(is_page("https://ci.example.com/1?a=b#c") && !is_page("https://x/ y") && !is_page("https://x/\ny") && !is_page("https://x/\u{e0041}"));
        assert_eq!(clean("one\r\ntwo\rthree\u{2028}four", Returns::Break), "one\ntwo\nthree\nfour");
        assert_eq!(clean("ok\n10%\r50%\r100%\r\ndone", Returns::Overwrite), "ok\n100%\ndone");
        assert_eq!(one_line("a\n\n  b\u{1b}[2J"), "a b");
    }

    const JOB: &str = r#"{"id":61,"steps":[
        {"name":"Set up job","conclusion":"success","started_at":"2026-01-02T03:00:00Z","completed_at":"2026-01-02T03:00:02Z"},
        {"name":"Test","conclusion":"failure","started_at":"2026-01-02T03:00:02Z","completed_at":"2026-01-02T03:00:09Z"},
        {"name":"Post checkout","conclusion":"success","started_at":"2026-01-02T03:00:09Z","completed_at":"2026-01-02T03:00:10Z"}]}"#;
    const LOG: &str = "\u{feff}2026-01-02T03:00:00.1000000Z Current runner version\n\
        2026-01-02T03:00:02.1000000Z ready\n\
        2026-01-02T03:00:02.2000000Z ##[group]Run npm test\n\
        2026-01-02T03:00:02.3000000Z ##[endgroup]\n\
        2026-01-02T03:00:08.1000000Z \u{1b}[31mFAIL\u{1b}[0m cart.test.ts\n\
        continued\n\
        2026-01-02T03:00:09.1000000Z ##[error]Process completed with exit code 1.\n\
        2026-01-02T03:00:09.2000000Z Post job cleanup.\n\
        2026-01-02T03:00:10.1000000Z Cleaning up orphan processes\n";

    #[test]
    fn a_log_ends_where_the_failed_step_does() {
        let log = end_of_log(LOG, failed_step(JOB));
        assert_eq!(log.step.as_deref(), Some("Test"));
        assert_eq!(log.text, "##[group]Run npm test\n##[endgroup]\nFAIL cart.test.ts\ncontinued\n##[error]Process completed with exit code 1.");
        assert!(!log.cut);
        // Without the steps, the runner's marks say as much
        let unknown = end_of_log(LOG, None);
        assert_eq!((unknown.step, unknown.text), (None, log.text));
        assert_eq!(end_of_log("only\nthis", None).text, "only\nthis");
        assert_eq!(failed_step("not json"), None);
    }

    #[test]
    fn a_long_log_keeps_its_end() {
        let many: String = (0..1000).map(|n| format!("line {n}\n")).collect();
        let log = end_of_log(&many, None);
        assert!(log.cut && log.text.ends_with("line 999"));
        assert_eq!(log.text.lines().count(), MAX_LOG_LINES);
        let wide: String = (0..100).map(|n| format!("{n} {}\n", "あ".repeat(200))).collect();
        let log = end_of_log(&wide, None);
        assert!(log.cut && log.text.len() <= MAX_LOG && log.text.starts_with(|c: char| c.is_ascii_digit()), "whole lines");
        let one = end_of_log(&"あ".repeat(MAX_LOG), None);
        assert!(one.cut && !one.text.is_empty() && one.text.len() <= MAX_LOG);
    }

    fn said(id: &str, author: &str, body: &str, at: &str) -> Value {
        serde_json::json!({ "id": id, "author": { "login": author }, "body": body, "createdAt": at, "url": format!("{PR}#{id}"), "isMinimized": false })
    }

    fn thread(id: &str, resolved: bool, comments: Vec<Value>) -> Value {
        serde_json::json!({ "id": id, "isResolved": resolved, "isOutdated": resolved, "path": "src/cart.ts", "line": if resolved { None } else { Some(12) },
            "originalLine": 9, "comments": { "totalCount": comments.len(), "nodes": comments } })
    }

    fn answer(threads: Vec<Value>, reviews: Vec<Value>, comments: Vec<Value>, total: usize) -> String {
        serde_json::json!({ "data": { "repository": { "pullRequest": {
            "reviewThreads": { "totalCount": threads.len(), "nodes": threads },
            "reviews": { "totalCount": reviews.len(), "nodes": reviews },
            "comments": { "totalCount": total, "nodes": comments } } } } })
        .to_string()
    }

    #[test]
    fn reads_threads_and_the_conversation() {
        let mut verdict = said("r1", "bo", "Two things to fix", "");
        verdict["state"] = "CHANGES_REQUESTED".into();
        verdict["submittedAt"] = "2026-01-02T00:00:00Z".into();
        verdict["createdAt"] = Value::Null;
        let mut silent = verdict.clone();
        silent["body"] = "".into();
        let mut spam = said("c2", "eve", "buy", "2026-01-04T00:00:00Z");
        spam["isMinimized"] = true.into();
        let mut gone = said("c3", "x", "bye", "2026-01-03T00:00:00Z");
        gone["author"] = Value::Null;
        gone["url"] = "javascript:alert(1)".into();
        let json = answer(
            vec![
                thread("t1", true, vec![said("a", "bo", "done", "")]),
                thread("t2", false, vec![said("b", "bo", "Off\r\nby \u{1b}[1mone", ""), said("c", "al", "yes", "")]),
            ],
            vec![verdict, silent],
            vec![said("c1", "al", "Why?", "2026-01-01T00:00:00Z"), spam, gone],
            3,
        );
        let got = parse_feedback(&json).unwrap();
        assert_eq!(
            got.threads.iter().map(|t| (t.id.as_str(), t.resolved, t.outdated, t.line)).collect::<Vec<_>>(),
            [("t2", false, false, Some(12)), ("t1", true, true, Some(9))]
        );
        assert_eq!(got.threads[0].comments[0].text, "Off\nby one");
        let talk: Vec<_> = got.conversation.iter().map(|r| (r.id.as_str(), r.author.as_str(), r.review.as_deref())).collect();
        assert_eq!(talk, [("c1", "al", None), ("r1", "bo", Some("CHANGES_REQUESTED")), ("c3", "ghost", None)]);
        assert_eq!(got.conversation[2].url, None);
        assert!(!got.more);
        assert!(parse_feedback(r#"{"data":{"repository":null}}"#).is_none());
        assert!(parse_feedback("cut off").is_none());
    }

    #[test]
    fn comments_are_bounded() {
        let long = "あ".repeat(MAX_COMMENT + 1);
        let one = parse_feedback(&answer(vec![], vec![], vec![said("c", "al", &long, "")], 9)).unwrap();
        assert!(one.conversation[0].cut && one.more, "GitHub has more than it sent");
        assert_eq!(one.conversation[0].text.chars().count(), MAX_COMMENT);

        let full = |id: &str, resolved| thread(id, resolved, (0..30).map(|n| said(&format!("{id}{n}"), "al", &long, "")).collect());
        let many = (0..3).map(|n| full(&format!("r{n}"), true)).chain([full("open", false)]).collect();
        let got = parse_feedback(&answer(many, vec![], vec![], 0)).unwrap();
        assert_eq!(got.threads[0].id, "open");
        assert_eq!(got.threads.len(), 3);
        assert!(got.more);
    }

    #[cfg(unix)]
    mod with_gh {
        use super::*;
        use std::os::unix::fs::PermissionsExt as _;

        /// A folder with a remote, and a stand-in for gh that runs `script`
        fn setup(name: &str, script: &str) -> (std::path::PathBuf, String) {
            let dir = std::env::temp_dir().join(format!("plyfold-pr-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            for args in [&["init", "-q", "-b", "topic"][..], &["remote", "add", "origin", "git@github.com:acme/shop.git"]] {
                assert!(std::process::Command::new("git").args(args).current_dir(&dir).status().unwrap().success());
            }
            let gh = dir.join("gh-stand-in");
            std::fs::write(&gh, format!("#!/bin/sh\n{script}\n")).unwrap();
            std::fs::set_permissions(&gh, std::fs::Permissions::from_mode(0o755)).unwrap();
            (dir, gh.display().to_string())
        }

        #[test]
        fn links_only_what_is_in_the_repository() {
            // Answers for the number it is asked for; the last argument is what comes after --
            let script = r#"for last; do :; done
[ "$last" = 404 ] && { echo 'GraphQL: Could not resolve to a PullRequest with the number of 404.' >&2; exit 1; }
echo "{\"number\":$last,\"url\":\"https://github.com/acme/shop/pull/$last\",\"state\":\"OPEN\",\"headRefName\":\"topic\"}""#;
            let (dir, gh) = setup("find", script);
            for text in ["7", " #7 ", PR, "https://github.com/Acme/Shop/pull/7/files"] {
                let pr = find_by(&gh, &dir, text).unwrap();
                assert_eq!((pr.number, pr.other_branch), (7, false), "{text}");
            }
            for text in ["https://github.com/acme/other/pull/7", "404", "0", "--web", "topic", ""] {
                assert!(find_by(&gh, &dir, text).is_err(), "{text}");
            }
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_linked_pull_request_of_another_branch_is_told_apart() {
            let script = r#"echo '{"number":9,"url":"https://github.com/acme/shop/pull/9","state":"MERGED","headRefName":"other"}'"#;
            let (dir, gh) = setup("linked", script);
            assert!(pull_request_by(&gh, &dir, Some("https://github.com/acme/shop/pull/9")).unwrap().unwrap().other_branch);
            assert!(!pull_request_by(&gh, &dir, None).unwrap().unwrap().other_branch);
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn reads_the_log_with_an_older_gh_too() {
            let script = format!(
                "case \"$*\" in\n*--allow-escape-sequences*) echo 'unknown flag: --allow-escape-sequences' >&2; exit 1;;\n*/logs) cat <<'END'\n{LOG}END\n;;\n*) cat <<'END'\n{JOB}\nEND\n;;\nesac"
            );
            let (dir, gh) = setup("log", &script);
            assert!(check_log_by(&gh, &dir, PR, 61).unwrap().text.ends_with("exit code 1."));
            assert!(check_log_by(&gh, &dir, "https://github.com/", 61).is_err());
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn a_missing_sign_in_is_said_as_such() {
            let (dir, gh) = setup("signed-out", "echo 'run gh auth login' >&2; exit 4");
            assert!(feedback_by(&gh, &dir, PR).unwrap_err().to_string().contains("gh auth login --hostname github.com"));
            std::fs::remove_dir_all(&dir).unwrap();
        }

        #[test]
        fn holds_no_more_of_an_answer_than_asked() {
            let (dir, gh) = setup("bounded", "head -c 200000 /dev/zero | tr '\\0' a; echo end");
            let read = |keep| run_network_bounded(&gh, &dir, &[], keep).unwrap().1;
            assert_eq!(read(Keep::First(1000)), vec![b'a'; 1000]);
            let last = read(Keep::Last(1000));
            assert!(last.len() == 1000 && last.ends_with(b"aend\n"));
            assert_eq!(read(Keep::All).len(), 200_004);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }
}
