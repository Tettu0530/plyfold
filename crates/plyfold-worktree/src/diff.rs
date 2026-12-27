//! What changed in a working tree: file counts and unified patches, untracked files included

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::{Worktree, WorktreeError, combine, git, git_diff_ok, head, on_session_branch, ops, verify};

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
pub(super) const MAX_UNTRACKED_TEXT: u64 = 16 * 1024 * 1024;

/// Read an untracked file as an added one. With `patch_out`, its patch is appended there; without, only the counts
/// are read, a buffer at a time
pub(super) fn read_untracked_file(dir: &Path, rel: &str, patch_out: Option<&mut String>) -> Result<FileStat, WorktreeError> {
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

pub(super) fn diff_from(dir: &Path, base: &str, head: Option<&str>, include_patch: bool, options: DiffOptions) -> Result<Diff, WorktreeError> {
    let mut out = Diff::default();
    // A submodule as its commits only: shown inline, its patch would be made with the settings of its own .git
    let mut args = vec!["diff", "--no-ext-diff", "--no-textconv", "--submodule=short"];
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
