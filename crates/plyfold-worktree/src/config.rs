//! `.plyfold.yaml`: what a repository asks of a new worktree, kept in the repository itself
//!
//! ```yaml
//! setup:
//!   - npm ci
//!   - cp .env.example .env.local
//! start_branch: origin/main
//! checks:
//!   - npm test
//!   - npx tsc --noEmit
//! ```
//!
//! The schema is small on purpose, and so is the YAML read here: top-level keys with a plain or quoted scalar, a block
//! list of scalars (`- item`), or a flow list (`[a, b]`). Anything else is an error that names the line. Unknown keys
//! are reported as warnings and ignored, so a newer file still loads in an older Plyfold.
//! See `docs/repository-setup.md`.

use std::path::Path;

use serde::{Deserialize, Serialize};

/// The file's name, at the repository root
pub const FILE_NAME: &str = ".plyfold.yaml";

/// What `.plyfold.yaml` declares. Every field is optional
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoConfig {
    /// Shell commands run one after another in each new worktree, once it is created. They only run after the person
    /// allowed them for this repository; a changed list is asked about again
    pub setup: Vec<String>,
    /// The branch a new session starts from when none is picked ("main", "origin/main")
    pub start_branch: Option<String>,
    /// Commands a comparison runs in every candidate (used when the repository's settings in Plyfold list none)
    pub checks: Vec<String>,
}

/// A parsed file and what was ignored in it
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Parsed {
    pub config: RepoConfig,
    /// Keys that were not understood, by line ("line 4: unknown key `env`")
    pub warnings: Vec<String>,
}

enum Value {
    Scalar(String),
    List(Vec<String>),
}

/// Read `.plyfold.yaml` at `root`. None when there is no such file
pub fn load(root: &Path) -> Option<Result<Parsed, String>> {
    let path = root.join(FILE_NAME);
    let text = match crate::read_settings(&path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => return Some(Err(format!("{FILE_NAME}: {e}"))),
    };
    Some(parse(&text).map_err(|e| format!("{FILE_NAME}: {e}")))
}

/// The file's start branch, when the file exists, parses and names one
pub fn start_branch(root: &Path) -> Option<String> {
    load(root)?.ok()?.config.start_branch
}

/// Parse the text of a `.plyfold.yaml`
pub fn parse(text: &str) -> Result<Parsed, String> {
    let mut parsed = Parsed::default();
    let lines: Vec<(usize, &str)> = text.lines().enumerate().map(|(i, l)| (i + 1, l.strip_suffix('\r').unwrap_or(l))).collect();
    let mut i = 0;
    while i < lines.len() {
        let (no, raw) = lines[i];
        i += 1;
        let line = strip_comment(raw);
        if line.trim().is_empty() || (no == 1 && line.trim() == "---") {
            continue;
        }
        if line.starts_with([' ', '\t']) {
            return Err(format!("line {no}: unexpected indentation"));
        }
        let Some((key, rest)) = line.split_once(':') else {
            return Err(format!("line {no}: expected `key: value`"));
        };
        let key = key.trim();
        if !rest.is_empty() && !rest.starts_with([' ', '\t']) {
            return Err(format!("line {no}: expected a space after `{key}:`"));
        }
        let rest = rest.trim();
        let value = if rest.is_empty() {
            // A block list on the following, indented lines (or nothing: an empty value)
            let mut items = Vec::new();
            while i < lines.len() {
                let (item_no, item_raw) = lines[i];
                let item = strip_comment(item_raw);
                if item.trim().is_empty() {
                    i += 1;
                    continue;
                }
                if !item.starts_with([' ', '\t']) {
                    break;
                }
                let item = item.trim_start();
                let Some(after) = item.strip_prefix('-').filter(|a| a.is_empty() || a.starts_with([' ', '\t'])) else {
                    return Err(format!("line {item_no}: expected a list item (`- ...`) under `{key}`"));
                };
                items.push(scalar(after.trim(), item_no)?);
                i += 1;
            }
            Value::List(items)
        } else if let Some(inner) = rest.strip_prefix('[') {
            let Some(inner) = inner.strip_suffix(']') else {
                return Err(format!("line {no}: a list that starts with `[` must end with `]` on the same line"));
            };
            Value::List(flow_items(inner, no)?)
        } else if rest.starts_with(['|', '>', '{', '&', '*', '!']) {
            return Err(format!("line {no}: `{key}` uses YAML that {FILE_NAME} does not support; write a plain value or a list"));
        } else {
            Value::Scalar(scalar(rest, no)?)
        };
        match key {
            "setup" | "checks" => {
                let list = match value {
                    Value::List(items) => items,
                    Value::Scalar(s) => vec![s],
                };
                let list: Vec<String> = list.into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
                if key == "setup" {
                    parsed.config.setup = list;
                } else {
                    parsed.config.checks = list;
                }
            }
            "start_branch" => match value {
                Value::Scalar(s) => parsed.config.start_branch = Some(s.trim().to_string()).filter(|s| !s.is_empty()),
                // `start_branch:` with nothing after it
                Value::List(items) if items.is_empty() => parsed.config.start_branch = None,
                Value::List(_) => return Err(format!("line {no}: `start_branch` takes one branch name, not a list")),
            },
            other => parsed.warnings.push(format!("line {no}: unknown key `{other}`")),
        }
    }
    Ok(parsed)
}

/// The line without a trailing comment: `#` at the start or after whitespace, outside quotes
fn strip_comment(line: &str) -> &str {
    let (mut single, mut double, mut prev_space) = (false, false, true);
    let mut escaped = false;
    for (i, c) in line.char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' if double => escaped = true,
            '\'' if !double => single = !single,
            '"' if !single => double = !double,
            '#' if !single && !double && prev_space => return line[..i].trim_end(),
            _ => {}
        }
        prev_space = c == ' ' || c == '\t';
    }
    line.trim_end()
}

/// A plain, single-quoted or double-quoted scalar
fn scalar(text: &str, no: usize) -> Result<String, String> {
    let text = text.trim();
    if let Some(inner) = text.strip_prefix('\'') {
        let Some(inner) = inner.strip_suffix('\'') else {
            return Err(format!("line {no}: unterminated quote"));
        };
        return Ok(inner.replace("''", "'"));
    }
    if let Some(inner) = text.strip_prefix('"') {
        let Some(inner) = inner.strip_suffix('"').filter(|i| !i.ends_with('\\') || i.ends_with("\\\\")) else {
            return Err(format!("line {no}: unterminated quote"));
        };
        let mut out = String::new();
        let mut chars = inner.chars();
        while let Some(c) = chars.next() {
            if c != '\\' {
                out.push(c);
                continue;
            }
            match chars.next() {
                Some('n') => out.push('\n'),
                Some('t') => out.push('\t'),
                Some('"') => out.push('"'),
                Some('\\') => out.push('\\'),
                Some(other) => return Err(format!("line {no}: unsupported escape `\\{other}`")),
                None => return Err(format!("line {no}: unterminated quote")),
            }
        }
        return Ok(out);
    }
    Ok(text.to_string())
}

/// The items of a one-line flow list (`a, "b, c", 'd'`)
fn flow_items(inner: &str, no: usize) -> Result<Vec<String>, String> {
    let mut items = Vec::new();
    let (mut start, mut single, mut double, mut escaped) = (0, false, false, false);
    for (i, c) in inner.char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' if double => escaped = true,
            '\'' if !double => single = !single,
            '"' if !single => double = !double,
            ',' if !single && !double => {
                items.push(scalar(&inner[start..i], no)?);
                start = i + 1;
            }
            '[' | ']' | '{' | '}' if !single && !double => return Err(format!("line {no}: nested lists are not supported")),
            _ => {}
        }
    }
    let last = inner[start..].trim();
    if !last.is_empty() || !items.is_empty() {
        items.push(scalar(last, no)?);
    }
    Ok(items.into_iter().filter(|s| !s.trim().is_empty()).collect())
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;

    #[test]
    fn reads_every_field() {
        let text = "# Plyfold\nsetup:\n  - npm ci   # dependencies\n  - 'cp .env.example .env.local'\n\nstart_branch: origin/main\nchecks: [npm test, \"npx tsc --noEmit\"]\n";
        let parsed = parse(text).unwrap();
        assert_eq!(
            parsed.config,
            RepoConfig {
                setup: vec!["npm ci".into(), "cp .env.example .env.local".into()],
                start_branch: Some("origin/main".into()),
                checks: vec!["npm test".into(), "npx tsc --noEmit".into()],
            }
        );
        assert!(parsed.warnings.is_empty());
    }

    #[test]
    fn a_single_command_and_empty_values_are_fine() {
        let parsed = parse("---\nsetup: make deps\nchecks:\nstart_branch:\n").unwrap();
        assert_eq!(parsed.config.setup, ["make deps"]);
        assert!(parsed.config.checks.is_empty());
        assert_eq!(parsed.config.start_branch, None);
        assert_eq!(parse("").unwrap(), Parsed::default());
        assert_eq!(parse("checks: []").unwrap().config.checks, Vec::<String>::new());
    }

    #[test]
    fn quotes_keep_hashes_and_colons() {
        let parsed = parse("setup:\n  - \"echo '#1: ok' && printf \\\"a\\\\n\\\"\"\n  - echo a#b\n  - 'it''s'\n").unwrap();
        assert_eq!(parsed.config.setup, ["echo '#1: ok' && printf \"a\\n\"", "echo a#b", "it's"]);
    }

    #[test]
    fn unknown_keys_are_warnings() {
        let parsed = parse("version: 2\nchecks:\n  - cargo test\n").unwrap();
        assert_eq!(parsed.config.checks, ["cargo test"]);
        assert_eq!(parsed.warnings, ["line 1: unknown key `version`"]);
    }

    #[test]
    fn unsupported_yaml_names_the_line() {
        assert_eq!(parse("setup: |\n  npm ci\n").unwrap_err(), "line 1: `setup` uses YAML that .plyfold.yaml does not support; write a plain value or a list");
        assert_eq!(parse("setup:\n  npm ci\n").unwrap_err(), "line 2: expected a list item (`- ...`) under `setup`");
        assert_eq!(parse("  setup: x\n").unwrap_err(), "line 1: unexpected indentation");
        assert_eq!(parse("just text\n").unwrap_err(), "line 1: expected `key: value`");
        assert_eq!(parse("start_branch: [a, b]\n").unwrap_err(), "line 1: `start_branch` takes one branch name, not a list");
        assert_eq!(parse("checks: [a, [b]]\n").unwrap_err(), "line 1: nested lists are not supported");
        assert_eq!(parse("setup:\n  - 'open\n").unwrap_err(), "line 2: unterminated quote");
        assert!(parse("checks: [a\n").is_err());
    }

    #[test]
    fn load_reads_the_file_at_the_root() {
        let dir = tempfile::tempdir().unwrap();
        assert!(load(dir.path()).is_none());
        std::fs::write(dir.path().join(FILE_NAME), "start_branch: develop\n").unwrap();
        assert_eq!(start_branch(dir.path()).as_deref(), Some("develop"));
        std::fs::write(dir.path().join(FILE_NAME), "start_branch: [x]\n").unwrap();
        assert!(load(dir.path()).unwrap().unwrap_err().starts_with(".plyfold.yaml: line 1"));
        assert_eq!(start_branch(dir.path()), None);
    }

    #[cfg(unix)]
    #[test]
    fn only_a_file_of_a_sensible_size_is_read() {
        let dir = tempfile::tempdir().unwrap();
        let place = |target: &Path| {
            for name in [FILE_NAME, crate::include::FILE_NAME] {
                let _ = std::fs::remove_file(dir.path().join(name));
                std::os::unix::fs::symlink(target, dir.path().join(name)).unwrap();
            }
        };
        // Reading a pipe that nobody writes to would never end
        let pipe = dir.path().join("pipe");
        assert!(std::process::Command::new("mkfifo").arg(&pipe).status().unwrap().success());
        let large = dir.path().join("large");
        std::fs::write(&large, "# x\n".repeat(300_000)).unwrap();
        for target in [&pipe, &large, &PathBuf::from("/dev/zero")] {
            place(target);
            assert!(load(dir.path()).unwrap().is_err(), "{}", target.display());
            assert!(crate::read_settings(&dir.path().join(crate::include::FILE_NAME)).is_err());
        }
        std::fs::write(dir.path().join("small"), "start_branch: main\n").unwrap();
        place(Path::new("small"));
        assert_eq!(start_branch(dir.path()).as_deref(), Some("main"));
    }
}
