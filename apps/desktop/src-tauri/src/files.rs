//! File search for @-mentions in the composer: lists the files under a session's working directory and
//! ranks them against what the user typed after `@`.
//!
//! - In a git repository the list comes from `git ls-files` (tracked plus untracked, minus ignored files),
//!   so build output and dependencies stay out. Elsewhere it walks the directory, skipping hidden entries
//!   and common dependency/build folders, up to a file limit
//! - Lists are cached per directory for a few seconds, so typing doesn't re-run git on every keystroke
//! - Matching is a fuzzy subsequence match; matches in the file name, at word starts and consecutive runs score higher

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

const CACHE_FOR: Duration = Duration::from_secs(5);
const WALK_LIMIT: usize = 20_000;
/// The most paths read from git. Git lists only what belongs to the project, so it may go further than a walk, but a
/// monorepo's listing is still capped rather than held whole (each path is kept twice, as typed and lowercased)
const GIT_LIMIT: usize = 200_000;
const SKIP_DIRS: &[&str] = &["node_modules", "target", "dist", "build", ".git", ".next", "vendor", "__pycache__"];

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct FileHit {
    /// Path as displayed in the mention
    pub path: String,
    /// Absolute path (what gets attached)
    pub abs: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub directory: bool,
}

/// Resolve a file named explicitly, including ignored files and paths outside the index.
fn absolute_path(root: Option<&Path>, path: &Path) -> Option<PathBuf> {
    let path = if path.is_absolute() {
        path.to_path_buf()
    } else {
        // A rooted or drive-relative Windows path does not resolve against the session folder.
        if path.has_root() || matches!(path.components().next(), Some(std::path::Component::Prefix(_))) {
            return None;
        }
        let root = root?;
        if !root.is_dir() {
            return None;
        }
        std::path::absolute(root.join(path)).ok()?
    };
    Some(path)
}

pub fn path_candidates(root: Option<&Path>, path: &Path, display: &str, complete: bool, limit: usize) -> Vec<FileHit> {
    let Some(path) = absolute_path(root, path) else { return Vec::new() };
    if path.is_file() {
        return vec![FileHit { path: display.to_owned(), abs: path.to_string_lossy().into_owned(), directory: false }];
    }
    let separator = |ch: char| ch == '/' || (cfg!(windows) && ch == '\\');
    let (directory, display_prefix, needle) = if path.is_dir() {
        let prefix = if display.ends_with(separator) { display.to_owned() } else { format!("{display}/") };
        (path.as_path(), prefix, String::new())
    } else if complete {
        let Some(parent) = path.parent() else { return Vec::new() };
        let Some(name) = path.file_name() else { return Vec::new() };
        let prefix = display.rfind(separator).map_or("", |i| &display[..=i]);
        (parent, prefix.to_owned(), name.to_string_lossy().to_lowercase())
    } else {
        return Vec::new();
    };

    let Ok(entries) = std::fs::read_dir(directory) else { return Vec::new() };
    let mut hits = Vec::new();
    for entry in entries.filter_map(Result::ok).take(WALK_LIMIT) {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !name.to_lowercase().starts_with(&needle) || (name.starts_with('.') && !needle.starts_with('.')) {
            continue;
        }
        let path = entry.path();
        let Ok(metadata) = std::fs::metadata(&path) else { continue };
        let directory = metadata.is_dir();
        if directory || metadata.is_file() {
            hits.push(FileHit { path: format!("{display_prefix}{name}"), abs: path.to_string_lossy().into_owned(), directory });
        }
    }
    hits.sort_by(|a, b| b.directory.cmp(&a.directory).then(a.path.cmp(&b.path)));
    hits.truncate(limit);
    hits
}

const MAX_CACHED_ROOTS: usize = 16;

/// A directory's file list (original path, lowercased path) and when it was read
type Listing = (Instant, std::sync::Arc<Vec<(String, String)>>);

#[derive(Default)]
pub struct FileIndex {
    cache: std::sync::Arc<Mutex<HashMap<PathBuf, Listing>>>,
    /// One read per root at a time: searches that miss the cache together wait for the first one's list
    reading: Mutex<HashMap<PathBuf, std::sync::Arc<Mutex<()>>>>,
}

/// The app's one index, for the window and paired phones
pub static INDEX: std::sync::LazyLock<FileIndex> = std::sync::LazyLock::new(FileIndex::default);

impl FileIndex {
    /// Up to `limit` files under `root` matching `query`, best first. An empty query lists files in path order
    pub fn search(&self, root: &Path, query: &str, limit: usize) -> Vec<FileHit> {
        if limit == 0 {
            return Vec::new();
        }
        let files = self.files(root);
        let q = query.trim().to_lowercase();
        let mut scored: Vec<(i64, &String)> = files.iter().filter_map(|(orig, lower)| score_lower(lower, &q).map(|s| (s, orig))).collect();
        // Higher score first; ties go to shorter paths, then alphabetical
        let cmp = |a: &(i64, &String), b: &(i64, &String)| b.0.cmp(&a.0).then(a.1.len().cmp(&b.1.len())).then(a.1.cmp(b.1));
        if scored.len() > limit {
            scored.select_nth_unstable_by(limit, cmp);
            scored.truncate(limit);
        }
        scored.sort_by(cmp);
        scored
            .into_iter()
            .map(|(_, p)| {
                let abs = if cfg!(windows) { root.join(p.split('/').collect::<PathBuf>()) } else { root.join(p) };
                FileHit { path: p.clone(), abs: abs.to_string_lossy().into_owned(), directory: false }
            })
            .collect()
    }

    fn cached(&self, root: &Path) -> Option<std::sync::Arc<Vec<(String, String)>>> {
        let cache = self.cache.lock().unwrap();
        cache.get(root).filter(|(at, _)| at.elapsed() < CACHE_FOR).map(|(_, list)| list.clone())
    }

    fn files(&self, root: &Path) -> std::sync::Arc<Vec<(String, String)>> {
        if let Some(list) = self.cached(root) {
            return list;
        }
        let gate = self.reading.lock().unwrap().entry(root.to_path_buf()).or_default().clone();
        let _reading = gate.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        // Another search read it while this one waited
        if let Some(list) = self.cached(root) {
            return list;
        }
        let list = self.read(root);
        let mut reading = self.reading.lock().unwrap();
        if reading.get(root).is_some_and(|current| std::sync::Arc::ptr_eq(current, &gate)) {
            reading.remove(root);
        }
        list
    }

    fn read(&self, root: &Path) -> std::sync::Arc<Vec<(String, String)>> {
        // Populate outside the cache's mutex so concurrent searches on other workspaces are never blocked by git/walk
        let raw = git_files(root).unwrap_or_else(|| walk(root));
        let entries: Vec<(String, String)> = raw
            .into_iter()
            .map(|p| {
                let lower = p.to_lowercase();
                (p, lower)
            })
            .collect();
        let list = std::sync::Arc::new(entries);
        let mut cache = self.cache.lock().unwrap();
        if cache.len() >= MAX_CACHED_ROOTS
            && !cache.contains_key(root)
            && let Some(oldest) = cache.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone())
        {
            cache.remove(&oldest);
        }
        let at = Instant::now();
        cache.insert(root.to_path_buf(), (at, list.clone()));
        drop(cache);
        self.release_later(root.to_path_buf(), at);
        list
    }

    /// Drop a list once it has expired, instead of holding a large repository's paths until the next search. A root is
    /// read again only once its list has expired, so at most one of these waits per cached root (MAX_CACHED_ROOTS)
    fn release_later(&self, root: PathBuf, at: Instant) {
        let cache = std::sync::Arc::downgrade(&self.cache);
        let spawned = std::thread::Builder::new().name("file-index-release".into()).spawn(move || {
            std::thread::sleep(CACHE_FOR);
            if let Some(cache) = cache.upgrade() {
                release_expired(&cache, &root, at);
            }
        });
        // Without a thread the list stays until the next search replaces it, as before
        drop(spawned);
    }
}

/// Remove `root`'s list if it is still the one read at `at` (a newer list has its own release)
fn release_expired(cache: &Mutex<HashMap<PathBuf, Listing>>, root: &Path, at: Instant) {
    let mut cache = cache.lock().unwrap();
    if cache.get(root).is_some_and(|(read, _)| *read == at) {
        cache.remove(root);
    }
}

fn git_files(root: &Path) -> Option<Vec<String>> {
    git_files_up_to(root, GIT_LIMIT)
}

/// The first `limit` paths git lists; past that, git is stopped rather than read to the end
fn git_files_up_to(root: &Path, limit: usize) -> Option<Vec<String>> {
    use std::io::BufRead as _;
    let mut child = plyfold_worktree::git_command()
        .args(["ls-files", "--cached", "--others", "--exclude-standard", "-z"])
        .current_dir(root)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = std::io::BufReader::new(child.stdout.take()?);
    let mut files = Vec::new();
    let mut entry = Vec::new();
    let mut cut = false;
    loop {
        entry.clear();
        match stdout.read_until(0, &mut entry) {
            Ok(0) => break,
            Ok(_) => {}
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
        let path = entry.strip_suffix(&[0]).unwrap_or(&entry);
        if !path.is_empty() {
            if files.len() == limit {
                cut = true;
                break;
            }
            files.push(String::from_utf8_lossy(path).into_owned());
        }
    }
    drop(stdout);
    if cut {
        let _ = child.kill();
        let _ = child.wait();
    } else if !child.wait().ok()?.success() {
        return None;
    }
    files.sort();
    files.dedup();
    Some(files)
}

fn walk(root: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(read) = std::fs::read_dir(&dir) else { continue };
        for e in read.filter_map(Result::ok) {
            let name = e.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let path = e.path();
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                if !SKIP_DIRS.contains(&name.as_str()) {
                    stack.push(path);
                }
            } else if let Ok(rel) = path.strip_prefix(root) {
                out.push(rel.to_string_lossy().replace('\\', "/"));
                if out.len() >= WALK_LIMIT {
                    out.sort();
                    return out;
                }
            }
        }
    }
    out.sort();
    out
}

/// Fuzzy score of `path` against the lowercase query, or None if the query is not a subsequence of the path
#[cfg(test)]
pub fn score(path: &str, q: &str) -> Option<i64> {
    if q.is_empty() {
        return Some(0);
    }
    score_lower(&path.to_lowercase(), q)
}

fn score_lower(lower: &str, q: &str) -> Option<i64> {
    if q.is_empty() {
        return Some(0);
    }
    let name_start = lower.rfind('/').map_or(0, |i| i + 1);
    let name = &lower[name_start..];
    let mut s: i64 = 0;
    // Strong bonuses for the file name itself
    let stem = name.rsplit_once('.').map_or(name, |(stem, _)| stem);
    if name == q {
        s += 1000;
    } else if stem == q {
        s += 900;
    } else if name.starts_with(q) {
        s += 600;
    } else if name.contains(q) {
        s += 400;
    } else if lower.contains(q) {
        s += 200;
    }
    // Subsequence match over the whole path without allocating a Vec<char>
    let mut chars = lower.chars().enumerate();
    let mut prev_idx: Option<usize> = None;
    let mut prev_ch: Option<char> = None;
    for qc in q.chars() {
        let mut found = None;
        for (idx, ch) in chars.by_ref() {
            if ch == qc {
                found = Some((idx, prev_ch));
                prev_ch = Some(ch);
                break;
            }
            prev_ch = Some(ch);
        }
        let (at, before) = found?;
        // Consecutive characters and characters at word starts count more
        if prev_idx.is_some_and(|p| p + 1 == at) {
            s += 15;
        }
        if at == 0 || matches!(before, Some('/' | '_' | '-' | '.' | ' ')) {
            s += 10;
        }
        prev_idx = Some(at);
    }
    // Prefer shallow paths a little
    s -= lower.as_bytes().iter().filter(|&&b| b == b'/').count() as i64 * 2;
    Some(s)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_file_name_matches_first() {
        let q = "lib";
        let mut paths = ["docs/library-notes.md", "src/lib.rs", "crates/x/src/lib.rs", "apps/a/bundle/l_i_b.txt"];
        paths.sort_by_key(|p| std::cmp::Reverse(score(p, q).unwrap_or(i64::MIN)));
        assert_eq!(paths[0], "src/lib.rs");
        assert_eq!(paths[1], "crates/x/src/lib.rs");
        assert!(score("src/main.rs", "lib").is_none());
    }

    #[test]
    fn matches_subsequences_across_folders() {
        assert!(score("apps/desktop/src/components/pane/Composer.tsx", "pcomp").is_some());
        assert!(score("apps/desktop/src/components/pane/Composer.tsx", "xyz").is_none());
        // Word starts beat scattered letters
        assert!(score("src/file_index.rs", "fi").unwrap() > score("src/conflict.rs", "fi").unwrap());
    }

    #[test]
    fn lists_this_repository_through_git() {
        // The crate lives inside the Plyfold repository, so git ls-files works here (also in CI)
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let hits = FileIndex::default().search(&root, "composer", 10);
        // Exact name matches come first (the i18n composer.ts dictionaries tie with Composer.tsx)
        assert!(hits.iter().any(|h| h.path == "apps/desktop/src/components/pane/Composer.tsx"), "{hits:?}");
        assert!(hits.iter().take(7).all(|h| h.path.to_lowercase().contains("composer")), "{hits:?}");
        // Ignored build output never shows up
        assert!(FileIndex::default().search(&root, "target/debug", 50).iter().all(|h| !h.path.starts_with("target/")));
    }

    #[test]
    fn stops_reading_git_at_the_limit() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let all = git_files_up_to(&root, usize::MAX).unwrap();
        assert!(all.len() > 10);
        let some = git_files_up_to(&root, 10).unwrap();
        assert_eq!(some.len(), 10);
        assert!(some.iter().all(|p| all.contains(p)));
    }

    #[test]
    fn searches_that_miss_together_share_one_read() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
        let index = FileIndex::default();
        let lists: Vec<_> = std::thread::scope(|s| {
            let readers: Vec<_> = (0..4).map(|_| s.spawn(|| index.files(&root))).collect();
            readers.into_iter().map(|r| r.join().unwrap()).collect()
        });
        assert!(lists.iter().all(|l| std::sync::Arc::ptr_eq(l, &lists[0])), "one list, read once");
        assert!(index.reading.lock().unwrap().is_empty());
    }

    #[test]
    fn an_expired_list_is_released_unless_a_newer_one_replaced_it() {
        let cache = Mutex::new(HashMap::new());
        let (root, other) = (PathBuf::from("/a"), PathBuf::from("/b"));
        let first = Instant::now();
        cache.lock().unwrap().insert(root.clone(), (first, std::sync::Arc::new(vec![])));
        release_expired(&cache, &root, first);
        assert!(cache.lock().unwrap().is_empty());
        let newer = first + Duration::from_millis(1);
        cache.lock().unwrap().insert(other.clone(), (newer, std::sync::Arc::new(vec![])));
        release_expired(&cache, &other, first);
        assert!(cache.lock().unwrap().contains_key(&other), "a newer list waits for its own release");
    }

    #[test]
    fn resolves_literal_paths_without_the_index() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let path = Path::new("../Cargo.toml");
        let hit = path_candidates(Some(&root), path, "../Cargo.toml", false, 50).pop().unwrap();
        assert_eq!(hit.path, "../Cargo.toml");
        assert!(Path::new(&hit.abs).is_absolute());
        assert_eq!(path_candidates(None, Path::new(&hit.abs), &hit.abs, true, 50).len(), 1);
        assert!(path_candidates(None, path, "../Cargo.toml", true, 50).is_empty());
        let hits = path_candidates(Some(&root), Path::new(".."), "..", true, 50);
        assert!(hits.iter().any(|hit| hit.directory && hit.path == "../src"));
        assert!(hits.iter().any(|hit| !hit.directory && hit.path == "../Cargo.toml"));
    }

    #[test]
    fn walks_plain_folders_without_hidden_or_dependency_dirs() {
        let d = std::env::temp_dir().join(format!(
            "plyfold-files-{}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos(),
            {
                // The clock is only microsecond-precise on macOS, so tests running in parallel need a counter too
                static N: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
                N.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            }
        ));
        for p in ["src/main.rs", "node_modules/x/index.js", ".hidden/a.txt", "README.md"] {
            let f = d.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, "x").unwrap();
        }
        assert_eq!(walk(&d), vec!["README.md".to_string(), "src/main.rs".to_string()]);
        let hits = FileIndex::default().search(&d, "main", 10);
        assert_eq!(hits[0].path, "src/main.rs");
        assert!(Path::new(&hits[0].abs).ends_with(Path::new("src").join("main.rs")), "{}", hits[0].abs);
    }
}
