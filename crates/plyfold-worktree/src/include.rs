//! `.worktreeinclude`: untracked files copied from the repository folder into each new worktree
//!
//! The file uses gitignore syntax: `#` comments, `!` to take a pattern back, a trailing `/` for folders only, a `/`
//! inside the pattern to anchor it at the repository root, and `*`, `?`, `[...]` and `**` wildcards. A file is copied
//! when it is not tracked by git and the patterns include it (or a folder it is in). Tracked files are already in the
//! worktree, so they are never copied.

use std::path::Path;

use crate::{WorktreeError, git_in};

/// The file's name, at the repository root
pub const FILE_NAME: &str = ".worktreeinclude";

#[derive(Debug, Clone, PartialEq, Eq)]
struct Rule {
    /// The pattern as matched against a path relative to the root (anchored; `**/` added for unanchored ones)
    glob: Vec<char>,
    negated: bool,
    dir_only: bool,
}

/// Parsed `.worktreeinclude` patterns
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct IncludeRules {
    rules: Vec<Rule>,
}

impl IncludeRules {
    /// Parse gitignore-style patterns. Lines that cannot be patterns (blank, comments) are skipped
    pub fn parse(text: &str) -> Self {
        let rules = text.lines().filter_map(|line| rule(line.strip_suffix('\r').unwrap_or(line))).collect();
        Self { rules }
    }

    /// Read `.worktreeinclude` at `root`. None when there is no such file (or it has no patterns)
    pub fn load(root: &Path) -> Option<Self> {
        let text = std::fs::read_to_string(root.join(FILE_NAME)).ok()?;
        let rules = Self::parse(&text);
        (!rules.is_empty()).then_some(rules)
    }

    pub fn is_empty(&self) -> bool {
        self.rules.is_empty()
    }

    /// Whether the file at `path` (relative to the root, `/`-separated) is included: a folder it is in is included, or
    /// the last pattern that matches the file itself includes it. As in gitignore, a file inside an included folder
    /// cannot be taken back by a later pattern
    pub fn includes(&self, path: &str) -> bool {
        let path = path.trim_start_matches("./").trim_matches('/');
        if path.is_empty() {
            return false;
        }
        let mut end = 0;
        while let Some(slash) = path[end..].find('/') {
            let dir = &path[..end + slash];
            if self.verdict(dir, true) == Some(true) {
                return true;
            }
            end += slash + 1;
        }
        self.verdict(path, false) == Some(true)
    }

    /// The last matching rule's verdict for one path: Some(true) included, Some(false) taken back, None no match
    fn verdict(&self, path: &str, is_dir: bool) -> Option<bool> {
        let path: Vec<char> = path.chars().collect();
        self.rules.iter().rev().find(|r| (is_dir || !r.dir_only) && glob(&r.glob, &path)).map(|r| !r.negated)
    }
}

fn rule(line: &str) -> Option<Rule> {
    if line.starts_with('#') {
        return None;
    }
    // Trailing spaces are dropped unless escaped with a backslash
    let mut text = line.trim_end_matches([' ', '\t']).to_string();
    if text.ends_with('\\') && line.len() > text.len() {
        text.push(' ');
    }
    let (negated, mut text) = match text.strip_prefix('!') {
        Some(rest) => (true, rest.to_string()),
        None => (false, text.strip_prefix('\\').filter(|r| r.starts_with(['!', '#'])).map(str::to_string).unwrap_or(text)),
    };
    let dir_only = text.ends_with('/');
    while text.ends_with('/') {
        text.pop();
    }
    if text.is_empty() {
        return None;
    }
    // A slash at the start or in the middle anchors the pattern at the root; otherwise it matches at any depth
    let anchored = text.contains('/');
    let text = text.trim_start_matches('/');
    let glob = if anchored { text.to_string() } else { format!("**/{text}") };
    Some(Rule { glob: glob.chars().collect(), negated, dir_only })
}

/// gitignore wildcard matching of a whole relative path: `*` and `?` stay within one path segment, `**/` matches any
/// number of folders, a trailing `/**` everything inside
fn glob(p: &[char], s: &[char]) -> bool {
    match p.first() {
        None => s.is_empty(),
        Some('*') if p.get(1) == Some(&'*') => {
            match p.get(2) {
                // "**/rest": zero or more whole folders, then rest
                Some('/') => {
                    let rest = &p[3..];
                    if glob(rest, s) {
                        return true;
                    }
                    s.iter().enumerate().any(|(i, c)| *c == '/' && glob(rest, &s[i + 1..]))
                }
                // "**" at the end: everything
                None => true,
                // "**x" is two single stars
                _ => glob(&p[1..], s),
            }
        }
        Some('*') => {
            let rest = &p[1..];
            for i in 0..=s.len() {
                if glob(rest, &s[i..]) {
                    return true;
                }
                if s.get(i) == Some(&'/') {
                    break;
                }
            }
            false
        }
        Some('?') => s.first().is_some_and(|c| *c != '/') && glob(&p[1..], &s[1..]),
        Some('[') => match class(&p[1..]) {
            Some((matches, len)) => s.first().is_some_and(|c| *c != '/' && matches(*c)) && glob(&p[1 + len..], &s[1..]),
            None => s.first() == Some(&'[') && glob(&p[1..], &s[1..]),
        },
        Some('\\') if p.len() > 1 => s.first() == Some(&p[1]) && glob(&p[2..], &s[1..]),
        Some(c) => s.first() == Some(c) && glob(&p[1..], &s[1..]),
    }
}

/// A `[...]` class after its `[`: a matcher and the characters it takes up (through `]`). None when it never closes
fn class(p: &[char]) -> Option<(impl Fn(char) -> bool, usize)> {
    let mut i = 0;
    let negated = matches!(p.first(), Some('!' | '^'));
    if negated {
        i += 1;
    }
    let mut ranges: Vec<(char, char)> = Vec::new();
    let mut first = true;
    loop {
        let c = *p.get(i)?;
        if c == ']' && !first {
            break;
        }
        first = false;
        let (lo, step) = if c == '\\' { (*p.get(i + 1)?, 2) } else { (c, 1) };
        i += step;
        if p.get(i) == Some(&'-') && p.get(i + 1).is_some_and(|n| *n != ']') {
            let hi = *p.get(i + 1)?;
            ranges.push((lo, hi));
            i += 2;
        } else {
            ranges.push((lo, lo));
        }
    }
    Some((move |c: char| ranges.iter().any(|(lo, hi)| (*lo..=*hi).contains(&c)) != negated, i + 1))
}

/// Untracked files under `root` that `.worktreeinclude` includes, relative to the root (`/`-separated). Empty without
/// the file. git lists the untracked files (all of them, ignored ones too), so this stays as fast as `git ls-files`
pub fn included_files(root: &Path) -> Result<Vec<String>, WorktreeError> {
    let Some(rules) = IncludeRules::load(root) else { return Ok(Vec::new()) };
    let out = git_in(root).args(["ls-files", "--others", "-z"]).output()?;
    if !out.status.success() {
        return Err(WorktreeError::Git { args: "ls-files --others".into(), stderr: String::from_utf8_lossy(&out.stderr).trim().to_string() });
    }
    let mut files: Vec<String> = out
        .stdout
        .split(|b| *b == 0)
        .filter(|p| !p.is_empty())
        .filter_map(|p| std::str::from_utf8(p).ok())
        .filter(|p| rules.includes(p))
        .map(str::to_string)
        .collect();
    files.sort();
    Ok(files)
}

/// What [`copy_included`] did
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Copied {
    /// Files copied, relative to the root
    pub copied: Vec<String>,
    /// Files the worktree already had, left alone
    pub skipped: Vec<String>,
    /// Files that could not be copied, with the reason
    pub failed: Vec<String>,
}

/// Copy the untracked files `.worktreeinclude` includes from `source` into `worktree`. Files the worktree already has
/// are left alone; symbolic links are copied as links
pub fn copy_included(source: &Path, worktree: &Path) -> Result<Copied, WorktreeError> {
    let mut result = Copied::default();
    for rel in included_files(source)? {
        let (from, to) = (source.join(&rel), worktree.join(&rel));
        if to.symlink_metadata().is_ok() {
            result.skipped.push(rel);
            continue;
        }
        if !crate::stays_inside(worktree, &to) {
            result.failed.push(format!("{rel}: a link leads out of the worktree"));
            continue;
        }
        match copy_one(&from, &to) {
            Ok(()) => result.copied.push(rel),
            Err(e) => result.failed.push(format!("{rel}: {e}")),
        }
    }
    Ok(result)
}

fn copy_one(from: &Path, to: &Path) -> std::io::Result<()> {
    if let Some(dir) = to.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let meta = from.symlink_metadata()?;
    #[cfg(unix)]
    if meta.file_type().is_symlink() {
        return std::os::unix::fs::symlink(std::fs::read_link(from)?, to);
    }
    if !meta.is_file() && !meta.file_type().is_symlink() {
        return Err(std::io::Error::other("not a regular file"));
    }
    std::fs::copy(from, to).map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn includes(patterns: &str, path: &str) -> bool {
        IncludeRules::parse(patterns).includes(path)
    }

    #[test]
    fn a_plain_name_matches_at_any_depth() {
        assert!(includes(".env.local", ".env.local"));
        assert!(includes(".env.local", "apps/web/.env.local"));
        assert!(!includes(".env.local", ".env.local.bak"));
        assert!(!includes(".env.local", "x.env.local"));
    }

    #[test]
    fn a_slash_anchors_at_the_root() {
        assert!(includes("/.env", ".env"));
        assert!(!includes("/.env", "sub/.env"));
        assert!(includes("config/local.toml", "config/local.toml"));
        assert!(!includes("config/local.toml", "x/config/local.toml"));
    }

    #[test]
    fn wildcards() {
        assert!(includes("*.pem", "certs/dev.pem"));
        assert!(!includes("certs/*.pem", "certs/a/dev.pem"));
        assert!(includes("certs/**/*.pem", "certs/a/b/dev.pem"));
        assert!(includes("certs/**/*.pem", "certs/dev.pem"));
        assert!(includes("**/secrets/*.json", "secrets/a.json"));
        assert!(includes("**/secrets/*.json", "deep/down/secrets/a.json"));
        assert!(includes(".env.?", ".env.1"));
        assert!(!includes(".env.?", ".env.12"));
        assert!(includes(".env.[ab]", ".env.b"));
        assert!(!includes(".env.[!ab]", ".env.b"));
        assert!(includes("key[0-9].txt", "key7.txt"));
        assert!(includes("weird[", "weird["));
        assert!(includes("\\#hash", "#hash"));
        assert!(includes("\\!bang", "!bang"));
    }

    #[test]
    fn folders_include_what_is_inside() {
        assert!(includes("local/", "local/a/b.txt"));
        assert!(!includes("local/", "local"), "a folder-only pattern does not match a file");
        assert!(includes("/data/**", "data/x/y"));
        assert!(!includes("/data/**", "other/data/x"));
        assert!(includes("dev-certs", "dev-certs/a.pem"));
    }

    #[test]
    fn later_patterns_take_files_back_but_not_folders() {
        let rules = ".env*\n!.env.example\n";
        assert!(includes(rules, ".env.local"));
        assert!(!includes(rules, ".env.example"));
        // Inside an included folder a file cannot be taken back (as in gitignore)
        assert!(includes("local/\n!local/keep.txt\n", "local/keep.txt"));
        // But the folder itself can be
        assert!(!includes("local/\n!local/\n", "local/a.txt"));
    }

    #[test]
    fn comments_blank_lines_and_spaces() {
        let rules = IncludeRules::parse("# secrets\n\n.env   \r\n   \n");
        assert!(rules.includes(".env"));
        assert!(!rules.includes("# secrets"));
        assert!(IncludeRules::parse("# only a comment\n\n").is_empty());
        assert!(includes("trailing\\ ", "trailing "));
    }

    fn repo() -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        let run = |args: &[&str]| assert!(git_in(dir.path()).args(args).output().unwrap().status.success());
        run(&["init", "-q"]);
        run(&["config", "user.email", "t@example.com"]);
        run(&["config", "user.name", "t"]);
        std::fs::write(dir.path().join(".gitignore"), ".env*\nnode_modules/\n").unwrap();
        std::fs::write(dir.path().join("tracked.env.local"), "tracked").unwrap();
        run(&["add", "-f", ".gitignore", "tracked.env.local"]);
        run(&["commit", "-qm", "init"]);
        dir
    }

    #[test]
    fn copies_untracked_included_files_only() {
        let source = repo();
        let root = source.path();
        std::fs::write(root.join(FILE_NAME), ".env.local\n*.env.local\nnode_modules/\n!node_modules/\n").unwrap();
        std::fs::write(root.join(".env.local"), "A=1").unwrap();
        std::fs::create_dir_all(root.join("apps/web")).unwrap();
        std::fs::write(root.join("apps/web/.env.local"), "B=2").unwrap();
        std::fs::write(root.join(".env"), "not listed").unwrap();
        std::fs::create_dir_all(root.join("node_modules/x")).unwrap();
        std::fs::write(root.join("node_modules/x/index.js"), "").unwrap();
        // Tracked files are left to git, even when a pattern matches them
        assert_eq!(included_files(root).unwrap(), [".env.local", "apps/web/.env.local"]);

        let worktree = tempfile::tempdir().unwrap();
        std::fs::write(worktree.path().join(".env.local"), "mine").unwrap();
        let done = copy_included(root, worktree.path()).unwrap();
        assert_eq!(done.copied, ["apps/web/.env.local"]);
        assert_eq!(done.skipped, [".env.local"]);
        assert!(done.failed.is_empty());
        assert_eq!(std::fs::read_to_string(worktree.path().join("apps/web/.env.local")).unwrap(), "B=2");
        assert_eq!(std::fs::read_to_string(worktree.path().join(".env.local")).unwrap(), "mine");
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_folder_of_the_branch_does_not_lead_a_copy_elsewhere() {
        let source = repo();
        let root = source.path();
        std::fs::write(root.join(FILE_NAME), ".env.local\n").unwrap();
        std::fs::create_dir_all(root.join("apps/web")).unwrap();
        std::fs::write(root.join("apps/web/.env.local"), "B=2").unwrap();
        let (worktree, outside) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
        std::os::unix::fs::symlink(outside.path(), worktree.path().join("apps")).unwrap();
        let done = copy_included(root, worktree.path()).unwrap();
        assert_eq!((done.copied.len(), done.failed.len()), (0, 1), "{done:?}");
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
    }

    #[test]
    fn without_the_file_nothing_is_copied() {
        let source = repo();
        std::fs::write(source.path().join(".env.local"), "A=1").unwrap();
        assert!(included_files(source.path()).unwrap().is_empty());
    }
}
