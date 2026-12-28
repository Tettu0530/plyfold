//! Long prompts handed over as a file. A prompt that `delegate`, `plyfold.agent` or `plyfold.reply` sends is checked
//! here (shared with the workflow dry run), and one longer than [`MAX_INLINE_PROMPT`] is written whole to a Markdown
//! file the session can read, while the agent gets a short prompt that points to it, with the start of the file as a
//! preview.
//!
//! Where the file goes depends on the session's folder:
//! - its own worktree: `.plyfold/prompts/<n>.md` inside it, kept out of git through the repository's `info/exclude`,
//!   so it never shows in diffs, combines or commits; it goes with the worktree;
//! - a workflow's empty folder (workspace "none"): `.plyfold/prompts/<n>.md` inside it;
//! - any other folder (a workflow's shared, read-only folder, or the repository of a delegated session without a
//!   worktree): never into the person's files, but under Plyfold's state directory, `prompts/<session>/<n>.md`. The
//!   permission policy lets a workflow's or delegated session read that folder at every access level.

use std::io;
use std::path::{Path, PathBuf};

use plyfold_store::SessionRecord;
pub(crate) use plyfold_worktree::plain_canonical;

/// The longest prompt sent to an agent as it is
pub const MAX_INLINE_PROMPT: usize = 60_000;
/// The longest prompt accepted at all (delegate and workflows); longer ones are refused
pub const MAX_PROMPT: usize = 4 * 1024 * 1024;
/// How much of the file the short prompt shows, in characters
const PREVIEW_CHARS: usize = 2_000;
/// Where prompt files go inside a session's own folder, and the line that keeps them out of git
const PROMPTS_DIR: [&str; 2] = [".plyfold", "prompts"];
const EXCLUDE_PATTERN: &str = "/.plyfold/prompts/";
/// The same for files handed to a session (see [`put_file`])
const FILES_DIR: [&str; 2] = [".plyfold", "files"];
const EXCLUDE_FILES: &str = "/.plyfold/files/";

/// The checks on a prompt that need nothing written: shared by the real calls and the workflow dry run
pub(crate) fn check_prompt(prompt: &str) -> Result<(), String> {
    if prompt.trim().is_empty() {
        return Err("The prompt is empty.".into());
    }
    if prompt.len() > MAX_PROMPT {
        return Err(format!(
            "The prompt is {} bytes, over the limit of {MAX_PROMPT} bytes ({} MiB), so it was not sent. Write the material to files in the repository and point to them in the prompt, or pass a summary instead.",
            prompt.len(),
            MAX_PROMPT / (1024 * 1024)
        ));
    }
    Ok(())
}

/// Where a session's prompt files go
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Place {
    /// The session's own git worktree: the folder, kept out of git
    Worktree(PathBuf),
    /// A workflow's empty folder
    Folder(PathBuf),
    /// Plyfold's state directory, for a session whose folder is the person's
    State(PathBuf),
}

impl Place {
    fn dir(&self) -> PathBuf {
        match self {
            Place::Worktree(root) | Place::Folder(root) => PROMPTS_DIR.iter().fold(root.clone(), |p, c| p.join(c)),
            Place::State(dir) => dir.clone(),
        }
    }

    fn files_dir(&self) -> PathBuf {
        match self {
            Place::Worktree(root) | Place::Folder(root) => FILES_DIR.iter().fold(root.clone(), |p, c| p.join(c)),
            // Inside the folder of its prompts, which it may read
            Place::State(dir) => dir.join("files"),
        }
    }
}

/// The folder under the state directory that holds a session's prompt files when its own folder is the person's
pub(crate) fn state_prompts(state_dir: &Path, session: &str) -> PathBuf {
    state_dir.join("prompts").join(session)
}

/// The folder a workflow's sessions with workspace "none" share
pub(crate) fn empty_folder(state_dir: &Path, workflow: &str) -> PathBuf {
    state_dir.join("superweave").join(workflow)
}

fn same_dir(a: &Path, b: &Path) -> bool {
    let canonical = |p: &Path| plain_canonical(p).unwrap_or_else(|| p.to_path_buf());
    canonical(a) == canonical(b)
}

/// Where the prompt files of the session `rec` go (see the module notes)
pub(crate) fn place_of(state_dir: &Path, rec: &SessionRecord) -> Place {
    if crate::git::worktree_of(rec).is_some()
        && let Some(wt) = &rec.worktree_path
    {
        return Place::Worktree(PathBuf::from(wt));
    }
    if let Some(repo) = rec.repo_path.as_deref().map(Path::new)
        && repo.parent().is_some_and(|parent| same_dir(parent, &state_dir.join("superweave")))
    {
        return Place::Folder(repo.to_path_buf());
    }
    Place::State(state_prompts(state_dir, &rec.id))
}

/// What to send the agent for `prompt`: the prompt itself when it is short, else the short prompt pointing to the
/// file it was written to. Blocking (file writes, and git for the exclusion): call it off the async workers
pub(crate) fn deliverable(place: &Place, prompt: &str) -> io::Result<String> {
    if prompt.len() <= MAX_INLINE_PROMPT {
        return Ok(prompt.to_string());
    }
    let path = write(place, prompt)?;
    Ok(short_prompt(&path, prompt))
}

/// Write a long text (an Ultra Workflow task's answer) where a long prompt to that session would go, so it can read
/// the whole of it; the file's absolute path. Blocking
pub(crate) fn write_text(place: &Place, text: &str) -> io::Result<PathBuf> {
    write(place, text)
}

/// Make the folder `dir` in the worktree `root`. The repository may hold a link of that name, which would lead what is
/// written there elsewhere
fn folder_inside(root: &Path, dir: &Path) -> io::Result<()> {
    if !plyfold_worktree::stays_inside(root, dir) {
        return Err(io::Error::other(format!("{} leads out of the worktree", dir.display())));
    }
    std::fs::create_dir_all(dir)
}

/// Write `prompt` to the next free `<n>.md` of the place's folder; the file's absolute path
fn write(place: &Place, prompt: &str) -> io::Result<PathBuf> {
    let dir = place.dir();
    match place {
        Place::Worktree(root) => folder_inside(root, &dir)?,
        Place::Folder(_) | Place::State(_) => crate::mailbox::private_dir(&dir)?,
    }
    if let Place::Worktree(root) = place {
        // Before the file exists, so no diff ever lists it
        plyfold_worktree::exclude(root, EXCLUDE_PATTERN).map_err(io::Error::other)?;
    }
    let dir = plain_canonical(&dir).unwrap_or(dir);
    loop {
        let n = next_number(&dir)?;
        let path = dir.join(format!("{n}.md"));
        // Sessions sharing an empty folder may write at once: a name taken meanwhile moves on to the next
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut file) => {
                use std::io::Write;
                file.write_all(prompt.as_bytes())?;
                return Ok(path);
            }
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e),
        }
    }
}

fn prepare_files_dir(place: &Place) -> io::Result<PathBuf> {
    let dir = place.files_dir();
    match place {
        Place::Worktree(root) => {
            folder_inside(root, &dir)?;
            plyfold_worktree::exclude(root, EXCLUDE_FILES).map_err(io::Error::other)?;
        }
        Place::Folder(_) | Place::State(_) => crate::mailbox::private_dir(&dir)?,
    }
    Ok(plain_canonical(&dir).unwrap_or(dir))
}

fn read_chunk(file: &mut std::fs::File, buf: &mut [u8]) -> io::Result<usize> {
    use std::io::Read as _;
    let mut total = 0;
    while total < buf.len() {
        match file.read(&mut buf[total..]) {
            Ok(0) => break,
            Ok(n) => total += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    Ok(total)
}

fn same_contents(a: &Path, b: &Path) -> io::Result<bool> {
    const BUF: usize = 64 * 1024;
    let (mut fa, mut fb) = (std::fs::File::open(a)?, std::fs::File::open(b)?);
    let (mut ba, mut bb) = (vec![0u8; BUF], vec![0u8; BUF]);
    loop {
        let na = read_chunk(&mut fa, &mut ba)?;
        let nb = read_chunk(&mut fb, &mut bb)?;
        if na != nb || ba[..na] != bb[..nb] {
            return Ok(false);
        }
        if na == 0 {
            return Ok(true);
        }
    }
}

fn put_file_into(dir: &Path, place: &Place, source: &Path, name: &str) -> io::Result<PathBuf> {
    let path = dir.join(name);
    let src_len = std::fs::metadata(source)?.len();
    if let Ok(there) = std::fs::symlink_metadata(&path) {
        if there.is_file() && there.len() == src_len && same_contents(source, &path)? {
            return Ok(path);
        }
        std::fs::remove_file(&path)?;
    }
    let mut from = std::fs::File::open(source)?;
    // Created, never opened: nothing put at the path meanwhile is written through
    let mut file = match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
        Ok(file) => file,
        // Sessions sharing an empty folder may be handed the same file at once
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists && matches!(place, Place::Folder(_)) => return Ok(path),
        Err(e) => return Err(e),
    };
    io::copy(&mut from, &mut file)?;
    Ok(path)
}

/// Put a copy of `source` where the session can read it, as `name` (one plain component), and out of git as a long
/// prompt is; its absolute path. A copy that is there already is kept if it is the same, else replaced. Blocking
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn put_file(place: &Place, source: &Path, name: &str) -> io::Result<PathBuf> {
    let dir = prepare_files_dir(place)?;
    put_file_into(&dir, place, source, name)
}

/// Put copies of several files from `from_dir` into `place`, preparing and excluding the folder once for the batch.
/// Blocking
pub(crate) fn put_files(place: &Place, from_dir: &Path, names: &[String]) -> io::Result<Vec<PathBuf>> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    let dir = prepare_files_dir(place)?;
    names.iter().map(|name| put_file_into(&dir, place, &from_dir.join(name), name)).collect()
}

fn next_number(dir: &Path) -> io::Result<u64> {
    let mut highest = 0;
    for entry in std::fs::read_dir(dir)? {
        let name = entry?.file_name();
        if let Some(n) = name.to_str().and_then(|n| n.strip_suffix(".md")).and_then(|n| n.parse::<u64>().ok()) {
            highest = highest.max(n);
        }
    }
    Ok(highest + 1)
}

/// The prompt the agent gets instead of a long one: where the whole of it is, and its start
fn short_prompt(path: &Path, prompt: &str) -> String {
    let preview: String = prompt.chars().take(PREVIEW_CHARS).collect();
    let kb = prompt.len().div_ceil(1024);
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("the file");
    format!(
        "Your full instructions are in {} ({kb} KB). Read the whole file before you start; it is part of this message.\n\n\
         Only the start of that file follows, so its title and first lines show here. It is not the whole task.\n\n\
         --- start of {name} ---\n{preview}\n--- the rest is in {name} ---",
        path.display()
    )
}

impl crate::Engine {
    /// What to send the session `id` for `prompt` (see [`deliverable`]): the file is written where that session's
    /// folder calls for
    pub(crate) async fn prompt_to_send(&self, id: &str, prompt: &str) -> Result<String, crate::CoreError> {
        if prompt.len() <= MAX_INLINE_PROMPT {
            return Ok(prompt.to_string());
        }
        let place = place_of(&self.inner.state_dir, &self.store().get_session(id)?);
        let prompt = prompt.to_string();
        tokio::task::spawn_blocking(move || deliverable(&place, &prompt))
            .await
            .map_err(io::Error::other)?
            .map_err(|e| crate::CoreError::SessionMessage(format!("Cannot write the long prompt to a file: {e}")))
    }
}

/// Remove the prompt files a session has under the state directory
pub(crate) fn forget(state_dir: &Path, session: &str) {
    let _ = std::fs::remove_dir_all(state_prompts(state_dir, session));
}

/// Remove the prompt files of a workflow's empty folder
pub(crate) fn forget_workflow(state_dir: &Path, workflow: &str) {
    for dir in [PROMPTS_DIR, FILES_DIR] {
        let _ = std::fs::remove_dir_all(dir.iter().fold(empty_folder(state_dir, workflow), |p, c| p.join(c)));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn a_file_is_not_put_through_a_link_in_the_repository() {
        let root = tmp("put-file");
        let (wt, outside, source) = (root.join("wt"), root.join("outside"), root.join("spec.md"));
        std::fs::create_dir_all(wt.join(".plyfold")).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(&source, "new").unwrap();
        std::os::unix::fs::symlink(&outside, wt.join(".plyfold/files")).unwrap();
        assert!(put_file(&Place::Worktree(wt), &source, "spec.md").is_err());
        assert!(!outside.join("spec.md").exists());
        // A link at the file's own name is replaced, and what it points at stays
        let place = Place::State(root.join("state"));
        std::fs::create_dir_all(place.files_dir()).unwrap();
        std::fs::write(outside.join("keep"), "keep").unwrap();
        std::os::unix::fs::symlink(outside.join("keep"), place.files_dir().join("spec.md")).unwrap();
        let put = put_file(&place, &source, "spec.md").unwrap();
        assert_eq!(std::fs::read_to_string(put).unwrap(), "new");
        assert_eq!(std::fs::read_to_string(outside.join("keep")).unwrap(), "keep");
    }

    #[cfg(unix)]
    #[test]
    fn a_prompt_is_not_written_through_a_link_in_the_repository() {
        use std::os::unix::fs::symlink;
        let root = tmp("write-link");
        let outside = root.join("outside");
        for (name, link, target) in [("a", ".plyfold", ""), ("b", ".plyfold/prompts", ""), ("c", ".plyfold", "missing")] {
            let wt = root.join(name);
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::create_dir_all(wt.join(link).parent().unwrap()).unwrap();
            git(&wt, &["init", "-q"]);
            symlink(outside.join(target), wt.join(link)).unwrap();
            let source = root.join("spec.md");
            std::fs::write(&source, "new").unwrap();
            let place = Place::Worktree(wt);
            assert!(write_text(&place, "text").is_err(), "{name}");
            // Not even a folder is made there
            assert_eq!(put_file(&place, &source, "spec.md").is_err(), link == ".plyfold", "{name}");
            assert_eq!(std::fs::read_dir(&outside).unwrap().count(), 0, "{name}");
        }
    }

    fn tmp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("plyfold-prompt-file-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        super::plain_canonical(&dir).unwrap()
    }

    fn git(dir: &Path, args: &[&str]) -> String {
        let out = std::process::Command::new("git").args(args).current_dir(dir).output().unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).into_owned()
    }

    /// A prompt longer than the inline limit, in Japanese (3 bytes a character), with a title line
    fn long_prompt() -> String {
        format!("# 調査の続き\n\n{}", "前のセッションの答え。".repeat(3_000))
    }

    #[test]
    fn a_short_prompt_is_sent_as_it_is() {
        let dir = tmp("short");
        let prompt = "あ".repeat(MAX_INLINE_PROMPT / 3);
        assert_eq!(prompt.len(), MAX_INLINE_PROMPT);
        assert_eq!(deliverable(&Place::State(dir.join("prompts")), &prompt).unwrap(), prompt);
        assert!(!dir.join("prompts").exists(), "nothing is written for a short prompt");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_long_prompt_goes_to_a_file_the_short_prompt_points_to() {
        let dir = tmp("long");
        let state = dir.join("state").join("prompts").join("s1");
        let prompt = long_prompt();
        assert!(prompt.len() > MAX_INLINE_PROMPT);
        let sent = deliverable(&Place::State(state.clone()), &prompt).unwrap();
        let file = state.join("1.md");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), prompt, "the file holds the whole prompt as it was");
        assert!(sent.starts_with(&format!("Your full instructions are in {} ({} KB).", file.display(), prompt.len().div_ceil(1024))), "{sent}");
        assert!(sent.contains("Read the whole file before you start"));
        // The preview: the start of the prompt, marked as such
        let preview: String = prompt.chars().take(PREVIEW_CHARS).collect();
        assert!(sent.contains(&format!("--- start of 1.md ---\n{preview}\n--- the rest is in 1.md ---")), "{sent}");
        assert!(sent.contains("# 調査の続き"));
        assert!(sent.len() < MAX_INLINE_PROMPT);
        // The next prompt gets the next number
        deliverable(&Place::State(state.clone()), &prompt).unwrap();
        assert!(state.join("2.md").exists());
        forget(&dir.join("state"), "s1");
        assert!(!state.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_file_in_a_worktree_is_kept_out_of_git() {
        let dir = tmp("worktree");
        git(&dir, &["init", "-q"]);
        std::fs::write(dir.join("a.txt"), "a").unwrap();
        git(&dir, &["add", "-A"]);
        git(&dir, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "first"]);
        let wt = dir.join("wt");
        git(&dir, &["worktree", "add", "-q", "-b", "child", &wt.display().to_string()]);

        let sent = deliverable(&Place::Worktree(wt.clone()), &long_prompt()).unwrap();
        let file = wt.join(".plyfold").join("prompts").join("1.md");
        assert!(sent.contains(&file.display().to_string()), "{sent}");
        assert_eq!(std::fs::read_to_string(&file).unwrap(), long_prompt());
        // The exclusion is in the repository's own info/exclude, shared by its worktrees
        let common = PathBuf::from(git(&wt, &["rev-parse", "--git-common-dir"]).trim());
        let exclude = std::fs::read_to_string(wt.join(common).join("info").join("exclude")).unwrap();
        assert_eq!(exclude.lines().filter(|l| *l == EXCLUDE_PATTERN).count(), 1);
        assert_eq!(git(&wt, &["status", "--porcelain", "--untracked-files=all"]), "", "git sees nothing new");
        git(&wt, &["add", "-A"]);
        assert_eq!(git(&wt, &["diff", "--cached", "--name-only"]), "");
        // A second file adds no second line
        deliverable(&Place::Worktree(wt.clone()), &long_prompt()).unwrap();
        let exclude = std::fs::read_to_string(dir.join(".git").join("info").join("exclude")).unwrap();
        assert_eq!(exclude.lines().filter(|l| *l == EXCLUDE_PATTERN).count(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_place_follows_the_sessions_folder() {
        let state = tmp("place");
        let rec = |repo: Option<&Path>, wt: Option<&str>| {
            let mut r: SessionRecord = serde_json::from_value(serde_json::json!({
                "id": "s9", "title": "t", "profile": "p", "agent": "a", "status": "idle", "created_at": 0, "updated_at": 0,
            }))
            .unwrap();
            r.repo_path = repo.map(|p| p.display().to_string());
            r.worktree_path = wt.map(str::to_string);
            r.branch = wt.map(|_| "plyfold/s9".into());
            r.base_ref = wt.map(|_| "abc".into());
            r
        };
        let repo = state.join("repo");
        assert_eq!(place_of(&state, &rec(Some(&repo), Some("/wt"))), Place::Worktree("/wt".into()));
        let empty = empty_folder(&state, "w1");
        std::fs::create_dir_all(&empty).unwrap();
        assert_eq!(place_of(&state, &rec(Some(&empty), None)), Place::Folder(empty.clone()));
        // The person's folder (shared, or a repository without a worktree): the state directory
        assert_eq!(place_of(&state, &rec(Some(&repo), None)), Place::State(state_prompts(&state, "s9")));
        // The empty folder's files go with the workflow's record
        deliverable(&Place::Folder(empty.clone()), &long_prompt()).unwrap();
        assert!(empty.join(".plyfold/prompts/1.md").exists());
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&empty.join(".plyfold/prompts").metadata().unwrap().permissions()) & 0o777, 0o700);
        forget_workflow(&state, "w1");
        assert!(!empty.join(".plyfold/prompts").exists());
        let _ = std::fs::remove_dir_all(&state);
    }

    #[test]
    fn put_files_streams_copies_and_skips_unchanged_destinations() {
        let root = tmp("put-files-batch");
        let src = root.join("src");
        std::fs::create_dir_all(&src).unwrap();
        let big = vec![b'z'; 150_000];
        std::fs::write(src.join("a.bin"), &big).unwrap();
        std::fs::write(src.join("b.txt"), "hello").unwrap();

        let place = Place::State(root.join("state"));
        let names = vec!["a.bin".into(), "b.txt".into()];
        let out = put_files(&place, &src, &names).unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(std::fs::read(&out[0]).unwrap(), big);
        assert_eq!(std::fs::read_to_string(&out[1]).unwrap(), "hello");

        // Identical files are kept as-is; modified ones are replaced
        let before_meta = std::fs::metadata(&out[0]).unwrap();
        std::fs::write(src.join("b.txt"), "world").unwrap();
        let out2 = put_files(&place, &src, &names).unwrap();
        assert_eq!(std::fs::read_to_string(&out2[1]).unwrap(), "world");
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            assert_eq!(std::fs::metadata(&out2[0]).unwrap().ino(), before_meta.ino());
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_prompt_over_the_cap_is_refused_with_what_to_do() {
        assert!(check_prompt(&"a".repeat(MAX_PROMPT)).is_ok());
        assert!(check_prompt(&"x".repeat(MAX_INLINE_PROMPT + 1)).is_ok(), "long prompts are no longer refused");
        let error = check_prompt(&"a".repeat(MAX_PROMPT + 1)).unwrap_err();
        assert!(error.contains(&format!("{} bytes", MAX_PROMPT + 1)) && error.contains(&format!("limit of {MAX_PROMPT} bytes")), "{error}");
        assert!(error.contains("files in the repository") && error.contains("summary"), "{error}");
        assert_eq!(check_prompt(" \n").unwrap_err(), "The prompt is empty.");
    }
}
