//! Search the contents of a working folder, as the file explorer's "Contents" search does: every file git does not
//! ignore (hidden files too, `.git` left out), line by line, up to a number of matches.

use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use grep_matcher::Matcher as _;
use grep_regex::RegexMatcherBuilder;
use grep_searcher::{BinaryDetection, SearcherBuilder, sinks::Lossy};
use ignore::{WalkBuilder, WalkState};
use serde::Serialize;

use crate::WorktreeError;

/// Files larger than this are not searched (generated bundles, data dumps)
const MAX_FILE_BYTES: u64 = 4 * 1024 * 1024;
/// A line is shown up to this many characters, starting a little before its first match
const MAX_LINE_CHARS: usize = 240;
/// Characters kept before the first match when a long line is cut
const LEAD_CHARS: usize = 40;

#[derive(Debug, Clone, Copy)]
pub struct SearchOptions {
    /// The query is a regular expression (otherwise a literal string)
    pub regex: bool,
    pub case_sensitive: bool,
    /// Matches returned at most
    pub max_matches: usize,
}

/// One matching line
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ContentMatch {
    /// Relative to the folder, with `/`
    pub path: String,
    /// 1-based
    pub line: u64,
    /// The line, without leading white space, cut around its first match when long
    pub text: String,
    /// Where the matches are in `text`, as UTF-16 offsets (start, end) so the page can slice the string as is
    pub ranges: Vec<(u32, u32)>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ContentSearch {
    /// By path, then line
    pub matches: Vec<ContentMatch>,
    /// More lines matched than were returned
    pub capped: bool,
}

/// Search the files under `root` for `query`. Stops early (with what it found so far) once `cancel` is set
pub fn search_contents(root: &Path, query: &str, opts: SearchOptions, cancel: &AtomicBool) -> Result<ContentSearch, WorktreeError> {
    if query.is_empty() || opts.max_matches == 0 {
        return Ok(ContentSearch { matches: Vec::new(), capped: false });
    }
    let matcher = RegexMatcherBuilder::new()
        .case_insensitive(!opts.case_sensitive)
        .fixed_strings(!opts.regex)
        .line_terminator(Some(b'\n'))
        .build(query)
        .map_err(|e| WorktreeError::Op(e.to_string()))?;

    let found = AtomicUsize::new(0);
    let capped = AtomicBool::new(false);
    let out: Mutex<Vec<ContentMatch>> = Mutex::new(Vec::new());
    let walker =
        WalkBuilder::new(root).hidden(false).require_git(false).max_filesize(Some(MAX_FILE_BYTES)).filter_entry(|e| e.file_name() != ".git").build_parallel();
    walker.run(|| {
        let matcher = matcher.clone();
        let mut searcher = SearcherBuilder::new().binary_detection(BinaryDetection::quit(0)).line_number(true).build();
        let (found, capped, out) = (&found, &capped, &out);
        Box::new(move |entry| {
            if cancel.load(Ordering::Relaxed) || capped.load(Ordering::Relaxed) {
                return WalkState::Quit;
            }
            let Ok(entry) = entry else { return WalkState::Continue };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                return WalkState::Continue;
            }
            let path = entry.path();
            let Some(rel) = rel_path(root, path) else { return WalkState::Continue };
            let mut local = Vec::new();
            // A file that cannot be read (gone, no permission) is skipped
            let _ = searcher.search_path(
                &matcher,
                path,
                Lossy(|line_number, line| {
                    if cancel.load(Ordering::Relaxed) {
                        return Ok(false);
                    }
                    if found.fetch_add(1, Ordering::Relaxed) >= opts.max_matches {
                        capped.store(true, Ordering::Relaxed);
                        return Ok(false);
                    }
                    let mut spans = Vec::new();
                    let _ = matcher.find_iter(line.as_bytes(), |m| {
                        if m.start() < m.end() {
                            spans.push((m.start(), m.end()));
                        }
                        true
                    });
                    let (text, ranges) = excerpt(line, &spans);
                    local.push(ContentMatch { path: rel.clone(), line: line_number, text, ranges });
                    Ok(true)
                }),
            );
            if !local.is_empty() {
                out.lock().unwrap_or_else(std::sync::PoisonError::into_inner).extend(local);
            }
            if capped.load(Ordering::Relaxed) { WalkState::Quit } else { WalkState::Continue }
        })
    });

    let mut matches = out.into_inner().unwrap_or_else(std::sync::PoisonError::into_inner);
    matches.sort_by(|a, b| a.path.cmp(&b.path).then(a.line.cmp(&b.line)));
    Ok(ContentSearch { matches, capped: capped.load(Ordering::Relaxed) })
}

fn rel_path(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// The part of `line` to show, and where `spans` (byte ranges in `line`) fall in it as UTF-16 offsets. Leading white
/// space and the line ending are dropped; a long line is cut to start a little before its first match, marked with `…`
fn excerpt(line: &str, spans: &[(usize, usize)]) -> (String, Vec<(u32, u32)>) {
    let line = line.trim_end_matches(['\n', '\r']);
    let lead = line.len() - line.trim_start().len();
    let mut start = lead;
    let first = spans.first().map_or(lead, |s| s.0);
    if line[lead..].chars().count() > MAX_LINE_CHARS && first > lead {
        // Back off a few characters from the first match, but not into the leading white space
        let before = &line[lead..first.min(line.len())];
        let skip = before.chars().count().saturating_sub(LEAD_CHARS);
        start = lead + before.char_indices().nth(skip).map_or(before.len(), |(i, _)| i);
    }
    let rest = &line[start..];
    let end = start + rest.char_indices().nth(MAX_LINE_CHARS).map_or(rest.len(), |(i, _)| i);
    let prefix = if start > lead { "…" } else { "" };
    let text = format!("{prefix}{}", &line[start..end]);
    let shift = prefix.encode_utf16().count();
    let utf16 = |byte: usize| -> u32 {
        let b = byte.clamp(start, end);
        let b = (start..=b).rev().find(|&i| line.is_char_boundary(i)).unwrap_or(start);
        u32::try_from(shift + line[start..b].encode_utf16().count()).unwrap_or(u32::MAX)
    };
    let ranges = spans.iter().map(|&(s, e)| (utf16(s), utf16(e))).filter(|(s, e)| s < e).collect();
    (text, ranges)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn folder() -> std::path::PathBuf {
        static N: AtomicUsize = AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!("plyfold-search-{}-{}", std::process::id(), N.fetch_add(1, Ordering::Relaxed)));
        let _ = std::fs::remove_dir_all(&dir);
        for (p, text) in [
            ("src/a.rs", "fn main() {\n    let Needle = 1;\n}\n"),
            ("src/b.rs", "// needle here\nnothing\nneedle again needle\n"),
            ("target/out.rs", "needle in build output\n"),
            (".github/ci.yml", "run: needle\n"),
            (".gitignore", "target/\n"),
        ] {
            let f = dir.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, text).unwrap();
        }
        std::fs::write(dir.join("blob.bin"), b"needle\0\x01\x02").unwrap();
        dir
    }

    fn opts(regex: bool, case_sensitive: bool, max_matches: usize) -> SearchOptions {
        SearchOptions { regex, case_sensitive, max_matches }
    }

    fn found(r: &ContentSearch) -> Vec<(&str, u64)> {
        r.matches.iter().map(|m| (m.path.as_str(), m.line)).collect()
    }

    #[test]
    fn finds_lines_in_files_git_does_not_ignore() {
        let dir = folder();
        let none = AtomicBool::new(false);
        let r = search_contents(&dir, "needle", opts(false, false, 500), &none).unwrap();
        assert_eq!(found(&r), [(".github/ci.yml", 1), ("src/a.rs", 2), ("src/b.rs", 1), ("src/b.rs", 3)]);
        assert!(!r.capped);
        let a = &r.matches[1];
        assert_eq!(a.text, "let Needle = 1;");
        assert_eq!(a.ranges, [(4, 10)]);
        assert_eq!(r.matches[3].ranges, [(0, 6), (13, 19)]);

        let exact = search_contents(&dir, "Needle", opts(false, true, 500), &none).unwrap();
        assert_eq!(found(&exact), [("src/a.rs", 2)]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn regex_and_literal_queries() {
        let dir = folder();
        let none = AtomicBool::new(false);
        let r = search_contents(&dir, r"needle\s+again", opts(true, false, 500), &none).unwrap();
        assert_eq!(found(&r), [("src/b.rs", 3)]);
        // As a literal, the same text matches nothing
        assert!(search_contents(&dir, r"needle\s+again", opts(false, false, 500), &none).unwrap().matches.is_empty());
        assert!(search_contents(&dir, "fn (", opts(false, false, 500), &none).unwrap().matches.is_empty());
        assert!(search_contents(&dir, "fn (", opts(true, false, 500), &none).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stops_at_the_cap_and_says_so() {
        let dir = folder();
        let none = AtomicBool::new(false);
        let r = search_contents(&dir, "needle", opts(false, false, 2), &none).unwrap();
        assert_eq!(r.matches.len(), 2);
        assert!(r.capped);
        let cancelled = AtomicBool::new(true);
        assert!(search_contents(&dir, "needle", opts(false, false, 500), &cancelled).unwrap().matches.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn long_lines_are_cut_around_the_first_match() {
        let line = format!("{}needle{}", "a".repeat(300), "b".repeat(300));
        let (text, ranges) = excerpt(&line, &[(300, 306)]);
        assert!(text.starts_with('…'));
        assert_eq!(text.chars().count(), MAX_LINE_CHARS + 1);
        let (s, e) = ranges[0];
        let units: Vec<u16> = text.encode_utf16().collect();
        assert_eq!(String::from_utf16(&units[s as usize..e as usize]).unwrap(), "needle");

        // Offsets count UTF-16 units, so characters outside the BMP take two
        let (text, ranges) = excerpt("  😀 needle\r\n", &[(7, 13)]);
        assert_eq!(text, "😀 needle");
        assert_eq!(ranges, [(3, 9)]);
    }
}
