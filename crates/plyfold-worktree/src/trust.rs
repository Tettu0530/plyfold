//! What a repository itself would have git run: programs named in its own settings, and its hooks.
//!
//! A clone carries neither, but a folder that arrives with its `.git` included can have both. Plyfold asks the person
//! before it runs git in such a repository (see plyfold-core's trust). The person's own settings (global, system) are
//! theirs and never listed here.
//!
//! Reading runs nothing from the repository: `rev-parse`, `config --list` and `ls-files` start no program but the file
//! system monitor, which `git_command` turns off, and a missing object is not fetched.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

use crate::{WorktreeError, git_command, plain_canonical};

/// One program a repository brings
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OwnProgram {
    /// A setting of the repository and its value
    Setting { key: String, value: String },
    /// A file in its hooks folder, by name
    Hook { name: String },
}

/// The repository a folder belongs to
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MainRepository {
    /// The resolved folder of the main repository: the same for its worktrees and subfolders
    pub path: PathBuf,
    /// Its git directory, when that is kept away from the folder (a submodule, `--separate-git-dir`). Worktrees made
    /// from such a repository only know this one
    pub store: Option<PathBuf>,
    /// The folder git works in, when its settings lead to one that belongs to another repository. What runs there runs
    /// what that one brings
    pub elsewhere: Option<PathBuf>,
    /// The git directory with its settings, resolved: the same for its worktrees
    pub git_dir: PathBuf,
}

/// The settings of a repository that name something git runs, checked against git-config(1) of git 2.54. Left out are
/// those only a command the person types would use, on a terminal: aliases, pagers, `interactive.diffFilter`, diff,
/// merge and web tools, `git gui` and `git send-email`; and `uploadpack.packObjectsHook`, which git does not take from a
/// repository. `section` and `name` are lowercase, as git lists them
fn runs_program(key: &str, value: &str) -> bool {
    let Some((section, rest)) = key.split_once('.') else { return false };
    let (sub, name) = rest.rsplit_once('.').map_or((None, rest), |(sub, name)| (Some(sub), name));
    // Included only under a condition, such as the branch or folder a worktree gets later: not visible in the list now
    if section == "includeif" || section == "hook" {
        return true;
    }
    // Rewrites addresses into ones a program answers
    if section == "url" && sub.is_some_and(|base| base.starts_with("ext::")) {
        return true;
    }
    // An empty value unsets a program
    if value.is_empty() {
        return false;
    }
    match (section, sub, name) {
        ("core", None, "fsmonitor") => !is_bool(value),
        ("core", None, "sshcommand" | "gitproxy" | "askpass" | "editor" | "hookspath" | "alternaterefscommand") => true,
        ("sequence", None, "editor") | ("gc", None, "recentobjectshook") | ("diff", None, "external") => true,
        ("credential", _, "helper") | ("gpg", _, "program") | ("gpg", Some(_), "defaultkeycommand") => true,
        ("filter", Some(_), "clean" | "smudge" | "process") | ("diff", Some(_), "command" | "textconv") | ("merge", Some(_), "driver") => true,
        ("remote", Some(_), "uploadpack" | "receivepack" | "vcs") => true,
        ("remote", Some(_), "url" | "pushurl") => value.starts_with("ext::"),
        // ext:: addresses are refused unless allowed
        ("protocol", None | Some("ext"), "allow") => !value.eq_ignore_ascii_case("never"),
        ("submodule", Some(_), "update") => value.starts_with('!'),
        // git-lfs, which many people have in their own settings, reads these from the repository
        ("lfs", Some(sub), "path") => sub.starts_with("customtransfer."),
        ("lfs", Some(sub), "clean" | "smudge") => sub.starts_with("extension."),
        _ => false,
    }
}

fn is_bool(value: &str) -> bool {
    matches!(value.to_ascii_lowercase().as_str(), "true" | "yes" | "on" | "false" | "no" | "off") || value.parse::<i64>().is_ok()
}

/// A git call that only reads, and waits for nobody
fn reading(dir: &Path) -> Command {
    let mut c = git_command();
    c.current_dir(dir).env("GIT_NO_LAZY_FETCH", "1").env("GIT_OPTIONAL_LOCKS", "0").env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null());
    c
}

/// `reading` with one git directory, whatever lies in the folder it runs in. `top` is its working folder, if it has one
fn reading_at(git_dir: &Path, top: Option<&Path>) -> Command {
    let folder = top.unwrap_or(git_dir);
    let mut c = reading(folder);
    c.arg("--git-dir").arg(git_dir).arg("--work-tree").arg(folder);
    c
}

fn unreadable(dir: &Path) -> WorktreeError {
    WorktreeError::Unreadable(dir.to_path_buf())
}

fn read(cmd: &mut Command, dir: &Path) -> Result<String, WorktreeError> {
    let out = cmd.output().map_err(|_| unreadable(dir))?;
    if !out.status.success() {
        return Err(unreadable(dir));
    }
    String::from_utf8(out.stdout).map_err(|_| unreadable(dir))
}

/// Where git looks when it runs in a folder
struct Place {
    main: MainRepository,
    /// The folder whose `.git` it found, or the git directory itself when the folder is in that
    holder: PathBuf,
    git_dir: PathBuf,
    common: PathBuf,
    /// The working folder: `holder`, unless the settings name another. None in a bare repository
    top: Option<PathBuf>,
}

/// The folder, `dir` or one above it, git would take for a repository if it could read it
fn seeming_repository(dir: &Path) -> Option<&Path> {
    dir.ancestors().find(|d| std::fs::symlink_metadata(d.join(".git")).is_ok() || (d.join("HEAD").is_file() && d.join("objects").is_dir()))
}

/// The folder a `.git` file points at, resolved
fn pointed_at(dotgit: &Path) -> Option<PathBuf> {
    let text = std::fs::read_to_string(dotgit).ok()?;
    plain_canonical(&dotgit.parent()?.join(text.trim_end().strip_prefix("gitdir:")?.trim_start()))
}

/// The folder whose repository has its settings in `common`: the one around a `.git`, else the git directory itself
fn owner(common: &Path) -> PathBuf {
    common.parent().filter(|_| common.file_name().is_some_and(|n| n == ".git")).unwrap_or(common).to_path_buf()
}

/// The paths git answers with, resolved. None when it refuses, an error when they cannot be told
fn asked_paths<const N: usize>(dir: &Path, what: [&str; N]) -> Result<Option<[PathBuf; N]>, WorktreeError> {
    let out = reading(dir).args(["rev-parse", "--path-format=absolute"]).args(what).output().map_err(|_| unreadable(dir))?;
    if !out.status.success() {
        return Ok(None);
    }
    let text = String::from_utf8(out.stdout).map_err(|_| unreadable(dir))?;
    // One line each, unless a name has a line break in it
    let paths: Option<Vec<PathBuf>> = text.strip_suffix('\n').unwrap_or(&text).split('\n').map(|l| plain_canonical(Path::new(l))).collect();
    paths.and_then(|p| p.try_into().ok()).map(Some).ok_or_else(|| unreadable(dir))
}

/// None outside a repository. An error names the folder of the repository that cannot be read
fn place(dir: &Path) -> Result<Option<Place>, WorktreeError> {
    // A folder that is not there has no repository; what is started in it says so
    let Some(dir) = plain_canonical(dir) else { return Ok(None) };
    let failed = || unreadable(seeming_repository(&dir).unwrap_or(&dir));
    let (git_dir, common, top) = match asked_paths(&dir, ["--git-dir", "--git-common-dir", "--show-toplevel"]).map_err(|_| failed())? {
        Some([git_dir, common, top]) => (git_dir, common, Some(top)),
        // Without a working folder git refuses the last
        None => match asked_paths(&dir, ["--git-dir", "--git-common-dir"]).map_err(|_| failed())? {
            Some([git_dir, common]) => (git_dir, common, None),
            None => return if seeming_repository(&dir).is_some() { Err(failed()) } else { Ok(None) },
        },
    };
    let (main, holder) = main_repository_of(&dir, &git_dir, &common).ok_or_else(failed)?;
    Ok(Some(Place { main, holder, git_dir, common, top }))
}

/// Which repository a folder counts as, and the folder that holds its `.git`. One whose `.git` only points at another
/// repository's git directory is that repository's worktree if the other side knows it, and otherwise a repository of
/// its own: its files, which settings may name as programs, are not the other's
fn main_repository_of(dir: &Path, git_dir: &Path, common: &Path) -> Option<(MainRepository, PathBuf)> {
    let found = |path, store| MainRepository { path, store, elsewhere: None, git_dir: common.to_path_buf() };
    for folder in dir.ancestors() {
        // Inside a git directory (a bare repository, or `.git` itself)
        if folder == git_dir {
            return Some((found(owner(common), None), git_dir.to_path_buf()));
        }
        let dotgit = folder.join(".git");
        let Ok(meta) = std::fs::symlink_metadata(&dotgit) else { continue };
        let target = if meta.is_file() { pointed_at(&dotgit) } else { plain_canonical(&dotgit) };
        if target.as_deref() != Some(git_dir) {
            continue;
        }
        let holder = folder.to_path_buf();
        if git_dir == dotgit {
            return Some((found(holder.clone(), None), holder));
        }
        let points_back = |back: String| plain_canonical(&git_dir.join(back.trim_end())).is_some_and(|b| b == dotgit);
        let known = git_dir.parent() == Some(&common.join("worktrees")) && std::fs::read_to_string(git_dir.join("gitdir")).is_ok_and(points_back);
        if known {
            return Some((found(owner(common), None), holder));
        }
        return Some((found(holder.clone(), (git_dir == common).then(|| common.to_path_buf())), holder));
    }
    None
}

/// The main repository of a folder: a worktree or a subfolder counts as its main repository. None outside a repository,
/// an error when there is one git cannot read
pub fn main_repository(dir: &Path) -> Result<Option<MainRepository>, WorktreeError> {
    let Some(mut place) = place(dir)? else { return Ok(None) };
    if let Some(top) = place.top.filter(|top| *top != place.holder) {
        let same = match self::place(&top) {
            Ok(Some(there)) => there.git_dir == place.git_dir,
            Ok(None) => true,
            // Whoever looks there next is told why
            Err(_) => false,
        };
        place.main.elsewhere = (!same).then_some(top);
    }
    Ok(Some(place.main))
}

/// Which git directory this is, to tell when another one was put in its place. It stays the same while git works in it.
/// None when it cannot be told
pub fn identity(git_dir: &Path) -> Option<String> {
    let meta = std::fs::metadata(git_dir).ok()?;
    let made = meta.created().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|t| t.as_nanos());
    #[cfg(unix)]
    let number = Some(std::os::unix::fs::MetadataExt::ino(&meta));
    #[cfg(not(unix))]
    let number: Option<u64> = None;
    (made.is_some() || number.is_some()).then(|| format!("{}:{}", number.unwrap_or_default(), made.unwrap_or_default()))
}

/// Whether the settings of the repository around `dir` are kept where its own files are, or behind a link: they may
/// name programs later though they do not now
pub fn settings_may_change(dir: &Path) -> Result<bool, WorktreeError> {
    let mut found = Vec::new();
    if let Some(Place { git_dir, common, top, .. }) = place(dir)? {
        loose_settings(&[&git_dir, &common], top.as_deref(), &mut found);
    }
    Ok(!found.is_empty())
}

/// Settings files that anything but git may change: a link that leads out of the git directories, and all of a git
/// directory that lies openly among the files in `top`. Listed as what they are, with where they lead
fn loose_settings(git_dirs: &[&Path], top: Option<&Path>, out: &mut Vec<OwnProgram>) {
    let mut add = |key: &str, path: &Path| out.push(OwnProgram::Setting { key: key.into(), value: path.display().to_string() });
    for dir in git_dirs {
        // One in a folder named .git is not among the files: git never tracks what is in there
        let among = |top: &Path| dir.strip_prefix(top).is_ok_and(|rel| !rel.as_os_str().is_empty() && rel.components().all(|c| c.as_os_str() != ".git"));
        if top.is_some_and(among) {
            add("gitdir", dir);
        }
        for name in ["config", "config.worktree"] {
            let file = dir.join(name);
            if !file.is_symlink() {
                continue;
            }
            match plain_canonical(&file) {
                Some(real) if git_dirs.iter().any(|d| real.starts_with(d)) => {}
                real => add(name, &real.or_else(|| std::fs::read_link(&file).ok()).unwrap_or(file)),
            }
        }
    }
}

/// One setting, as git lists it
struct Setting {
    key: String,
    value: String,
    /// The file it is in, when it is in one
    file: Option<PathBuf>,
    /// Whether the repository has it, not the person's own settings
    own: bool,
}

/// The settings git sees with `cmd`, which runs in `dir`, or only those in `file`. Includes are followed
fn settings(cmd: &mut Command, dir: &Path, file: Option<&Path>) -> Result<Vec<Setting>, WorktreeError> {
    cmd.args(["config", "--includes", "--list", "--show-scope", "--show-origin", "-z"]);
    if let Some(file) = file {
        cmd.arg("--file").arg(file);
    }
    let list = read(cmd, dir)?;
    let mut fields = list.split_terminator('\0');
    let mut found = Vec::new();
    while let Some(scope) = fields.next() {
        let (Some(origin), Some(entry)) = (fields.next(), fields.next()) else { return Err(unreadable(dir)) };
        // A key without "=" has no value, and no line break
        let (key, value) = entry.split_once('\n').unwrap_or((entry, ""));
        found.push(Setting {
            key: key.to_string(),
            value: value.to_string(),
            file: origin.strip_prefix("file:").map(|f| dir.join(f)),
            own: file.is_some() || matches!(scope, "local" | "worktree"),
        });
    }
    Ok(found)
}

/// The folders that are a repository's
struct Folders<'a> {
    git_dirs: &'a [&'a Path],
    /// With its files, which a pull changes
    work: &'a [&'a Path],
}

impl Folders<'_> {
    fn hold(&self, path: &Path) -> bool {
        self.git_dirs.iter().chain(self.work).any(|f| path.starts_with(f))
    }

    /// Whether what is at `path` may be another thing after a pull: it is one of the repository's files, or not there yet
    fn may_change(&self, path: &Path) -> bool {
        plain_canonical(path).is_none_or(|real| self.work.iter().any(|f| real.starts_with(f)) && !self.git_dirs.iter().any(|f| real.starts_with(f)))
    }

    fn programs_in(&self, settings: Vec<Setting>, out: &mut Vec<OwnProgram>) {
        let brings = |s: &Setting| runs_program(&s.key, &s.value) || (s.key == "include.path" && included(s).is_none_or(|file| self.may_change(&file)));
        out.extend(settings.into_iter().filter(|s| s.own && brings(s)).map(|s| OwnProgram::Setting { key: s.key, value: s.value }));
    }

    /// The hooks in `hooks` that are not git's samples
    fn hooks_in(&self, hooks: &Path, out: &mut Vec<OwnProgram>) -> Result<(), WorktreeError> {
        let mut names = Vec::new();
        match std::fs::read_dir(hooks) {
            Ok(entries) => {
                for entry in entries {
                    let entry = entry.map_err(|_| unreadable(hooks))?;
                    let name = entry.file_name().to_string_lossy().into_owned();
                    // git runs a hook by its name, and none starts with a dot. A link counts, wherever it leads
                    if !name.starts_with('.') && !name.ends_with(".sample") && !entry.file_type().is_ok_and(|t| t.is_dir()) {
                        names.push(name);
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(unreadable(hooks)),
        }
        // A link to a folder that hooks may come to
        if names.is_empty() && hooks.is_symlink() && self.may_change(hooks) {
            names.push("hooks".into());
        }
        names.sort();
        out.extend(names.into_iter().map(|name| OwnProgram::Hook { name }));
        Ok(())
    }
}

/// The file an `include.path` leads to. None for a place only git can tell
fn included(s: &Setting) -> Option<PathBuf> {
    if let Some(rest) = s.value.strip_prefix("~/") {
        return Some(std::env::home_dir()?.join(rest));
    }
    if s.value.starts_with('~') || s.value.starts_with("%(") {
        return None;
    }
    Some(s.file.as_ref()?.parent()?.join(&s.value))
}

/// What one git directory brings: its `settings`, and the hooks git would run with it. `git` runs in `dir`, and `common`
/// is where the repository's own hooks are
fn programs_of(
    git: impl Fn() -> Command,
    settings: Vec<Setting>,
    dir: &Path,
    common: &Path,
    folders: &Folders,
    out: &mut Vec<OwnProgram>,
) -> Result<(), WorktreeError> {
    let (own, theirs): (Vec<_>, Vec<_>) = settings.iter().filter(|s| s.key == "core.hookspath").partition(|s| s.own);
    // A hooks folder the repository names is listed as that setting
    let named = own.iter().any(|s| !s.value.is_empty());
    let shared = own.is_empty() && !theirs.is_empty();
    folders.programs_in(settings, out);
    if named {
        return Ok(());
    }
    // The person may keep one hooks folder for all repositories: theirs, unless it leads into this one
    if shared
        && let Ok(path) = read(git().args(["config", "--type=path", "--get", "core.hookspath"]), dir)
        && let path = Path::new(path.strip_suffix('\n').unwrap_or(&path))
        && !path.as_os_str().is_empty()
    {
        let full = dir.join(path);
        let unlinked = full.parent().and_then(plain_canonical).zip(full.file_name()).map(|(parent, name)| parent.join(name));
        if path.is_relative() || [unlinked, plain_canonical(&full)].iter().flatten().any(|p| folders.hold(p)) {
            folders.hooks_in(&full, out)?;
        }
        return Ok(());
    }
    // The repository's own, even when it is a link to somewhere else
    folders.hooks_in(&common.join("hooks"), out)
}

/// More folders than this under the `modules` folders are not walked
const MAX_MODULE_FOLDERS: usize = 10_000;

/// The git directories of submodules in `roots`, at any depth. Fetching reaches these even when the submodule is not
/// checked out
fn module_dirs(roots: Vec<PathBuf>, common: &Path) -> Result<Vec<PathBuf>, WorktreeError> {
    let mut found = Vec::new();
    let mut seen = HashSet::new();
    let mut stack = roots;
    while let Some(dir) = stack.pop() {
        // Links are followed, as git does, but each folder is looked at once
        let Some(real) = plain_canonical(&dir) else { continue };
        if !real.is_dir() || !seen.insert(real.clone()) {
            continue;
        }
        if seen.len() > MAX_MODULE_FOLDERS {
            return Err(unreadable(common));
        }
        // To git a HEAD may also be a link to a branch that is not there. It refuses a module inside another's
        if std::fs::symlink_metadata(real.join("HEAD")).is_ok() {
            stack.push(real.join("modules"));
            found.push(real);
            continue;
        }
        for entry in std::fs::read_dir(&real).map_err(|_| unreadable(&real))? {
            stack.push(entry.map_err(|_| unreadable(&real))?.path());
        }
    }
    Ok(found)
}

/// The repositories in the working folder `top` of `git_dir`: its checked-out submodules, and those that become
/// submodules once everything is committed
fn repositories_inside(git_dir: &Path, top: &Path) -> Result<Vec<PathBuf>, WorktreeError> {
    let files = read(reading_at(git_dir, Some(top)).args(["ls-files", "--stage", "--others", "--exclude-standard", "-z"]), top)?;
    // A repository that is not in the index is listed as a folder; what is in the index never ends so
    let inside = files.split('\0').filter_map(|entry| match entry.strip_suffix('/') {
        Some(folder) => Some(folder),
        None => entry.strip_prefix("160000 ")?.split_once('\t').map(|(_, rel)| rel),
    });
    Ok(inside.map(|rel| top.join(rel)).filter(|sub| std::fs::symlink_metadata(sub.join(".git")).is_ok()).collect())
}

/// What the repository around `dir` would have git run, its worktrees and submodules included. Empty when it brings no
/// program, and outside a repository. An error means that could not be read, which is not the same as nothing
pub fn own_programs(dir: &Path) -> Result<Vec<OwnProgram>, WorktreeError> {
    let mut scan = Scan::default();
    if let Some(place) = place(dir)? {
        scan.repository(&place)?;
    }
    let mut seen = HashSet::new();
    scan.out.retain(|p| seen.insert(p.clone()));
    Ok(scan.out)
}

#[derive(Default)]
struct Scan {
    /// Git directories whose programs are listed
    listed: HashSet<PathBuf>,
    /// Repositories, by their common git directory, whose other checkouts are listed
    shared: HashSet<PathBuf>,
    /// Git directories looked at with their working folders
    checkouts: HashSet<(PathBuf, PathBuf)>,
    out: Vec<OwnProgram>,
}

impl Scan {
    fn repository(&mut self, place: &Place) -> Result<(), WorktreeError> {
        let Place { main, git_dir, common, top, .. } = place;
        let mut work: Vec<&Path> = vec![&main.path];
        work.extend(top.as_deref());
        let folders = Folders { git_dirs: &[common, git_dir], work: &work };
        let git = || reading_at(git_dir, top.as_deref());
        let dir = top.as_deref().unwrap_or(git_dir);
        let mut modules = vec![git_dir.join("modules"), common.join("modules")];
        let all = settings(&mut git(), dir, None)?;
        // Git can be told where a module is kept
        for s in all.iter().filter(|s| s.key.starts_with("submodule.") && s.key.ends_with(".gitdir")) {
            modules.extend([dir.join(&s.value), git_dir.join(&s.value)]);
        }
        loose_settings(&[git_dir, common], top.as_deref(), &mut self.out);
        if self.listed.insert(git_dir.clone()) {
            programs_of(git, all, dir, common, &folders, &mut self.out)?;
        }

        // The other checkouts of the repository, the main one included: their git directories and working folders
        let mut checkouts: Vec<(PathBuf, PathBuf)> = top.iter().map(|top| (git_dir.clone(), top.clone())).collect();
        if self.shared.insert(common.clone()) {
            let main_folder = owner(common);
            if git_dir != common
                && main_folder != *common
                && let Some(Place { git_dir, top: Some(top), .. }) = self::place(&main_folder)?
            {
                checkouts.push((git_dir, top));
            }
            let mut own_files = vec![common.join("config.worktree")];
            for entry in std::fs::read_dir(common.join("worktrees")).into_iter().flatten().filter_map(Result::ok) {
                let Some(entry) = plain_canonical(&entry.path()) else { continue };
                modules.push(entry.join("modules"));
                loose_settings(&[&entry, common], None, &mut self.out);
                let own_file = entry.join("config.worktree");
                let holder = std::fs::read_to_string(entry.join("gitdir")).ok().map(|dotgit| entry.join(dotgit.trim_end()));
                // One that is gone, or that belongs to another repository now, is not used as this one's
                if let Some(holder) = holder.filter(|dotgit| pointed_at(dotgit).as_ref() == Some(&entry)).and_then(|dotgit| plain_canonical(dotgit.parent()?)) {
                    let top = if own_file.exists() { self::place(&holder)?.and_then(|p| p.top) } else { Some(holder) };
                    checkouts.extend(top.map(|top| (entry, top)));
                }
                own_files.push(own_file);
            }
            for file in own_files.iter().filter(|f| f.exists()) {
                folders.programs_in(settings(&mut git(), dir, Some(file))?, &mut self.out);
            }
        }

        for module in module_dirs(modules, common)? {
            if self.listed.insert(module.clone()) {
                loose_settings(&[&module, common], None, &mut self.out);
                // Its own folder may be gone, which its settings still name
                let git = || reading_at(&module, None);
                let kept = read(git().args(["rev-parse", "--path-format=absolute", "--git-common-dir"]), &module)?;
                let kept = PathBuf::from(kept.strip_suffix('\n').unwrap_or(&kept));
                programs_of(git, settings(&mut git(), &module, None)?, &module, &kept, &Folders { git_dirs: &[common, &module], work: &work }, &mut self.out)?;
            }
        }

        for (git_dir, top) in checkouts {
            if !self.checkouts.insert((git_dir.clone(), top.clone())) {
                continue;
            }
            for sub in repositories_inside(&git_dir, &top)? {
                if let Some(inner) = self::place(&sub)? {
                    self.repository(&inner)?;
                }
            }
        }
        Ok(())
    }
}

/// Whether the git directory in `dir` names a program in its own settings, or has the hook git runs when it only
/// refreshed the index, or works in another folder than `dir`, where its own submodules would then be. For a submodule
/// that may be an agent's (see `verify`)
pub(crate) fn names_programs(dir: &Path) -> bool {
    let git = || {
        let mut c = reading(dir);
        c.args(["--git-dir=.git", "--work-tree=."]);
        c
    };
    let Some(real) = plain_canonical(dir) else { return false };
    let mut found = Vec::new();
    if let Ok(settings) = settings(&mut git(), &real, None) {
        Folders { git_dirs: &[&real.join(".git")], work: &[&real] }.programs_in(settings, &mut found);
    }
    !found.is_empty()
        || read(git().args(["rev-parse", "--git-path", "hooks/post-index-change"]), dir).is_ok_and(|hook| dir.join(hook.trim_end()).exists())
        || place(dir).is_ok_and(|p| p.is_some_and(|p| p.holder == real && p.top.is_some_and(|top| top != real)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn g(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always"])
            .args(args)
            .current_dir(dir)
            .output()
            .unwrap();
        assert!(ok.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&ok.stderr));
    }

    fn repo_in(dir: &Path) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        g(dir, &["init", "-q"]);
        // Hooks of a template the person set up are not what is tested here
        let _ = std::fs::remove_dir_all(dir.join(".git/hooks"));
        std::fs::write(dir.join("a.txt"), "one\n").unwrap();
        g(dir, &["add", "-A"]);
        g(dir, &["commit", "-qm", "init"]);
        plain_canonical(dir).unwrap()
    }

    fn keys(dir: &Path) -> Vec<String> {
        let name = |p| match p {
            OwnProgram::Setting { key, .. } => key,
            OwnProgram::Hook { name } => format!("hook file {name}"),
        };
        own_programs(dir).unwrap().into_iter().map(name).collect()
    }

    #[test]
    fn each_setting_that_names_a_program_is_found() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        assert_eq!(own_programs(&repo).unwrap(), []);
        for (key, value) in [
            ("filter.f.clean", "x"),
            ("filter.f.smudge", "x"),
            ("filter.f.process", "x"),
            ("diff.external", "x"),
            ("diff.d.command", "x"),
            ("diff.d.textconv", "x"),
            ("merge.m.driver", "x"),
            ("core.sshcommand", "x"),
            ("core.gitproxy", "x"),
            ("core.askpass", "x"),
            ("core.editor", "x"),
            ("core.hookspath", "tools/hooks"),
            ("core.fsmonitor", "tools/monitor"),
            ("core.alternaterefscommand", "x"),
            ("sequence.editor", "x"),
            ("gc.recentobjectshook", "x"),
            ("credential.helper", "x"),
            ("credential.https://example.invalid.helper", "x"),
            ("gpg.program", "x"),
            ("gpg.ssh.program", "x"),
            ("gpg.ssh.defaultkeycommand", "x"),
            ("remote.origin.uploadpack", "x"),
            ("remote.origin.receivepack", "x"),
            ("remote.origin.vcs", "x"),
            ("remote.origin.url", "ext::x"),
            ("remote.origin.pushurl", "ext::x"),
            ("url.ext::x.insteadof", "https://example.invalid/"),
            ("protocol.ext.allow", "always"),
            ("protocol.allow", "user"),
            ("submodule.s.update", "!x"),
            ("hook.h.command", "x"),
            ("includeif.onbranch:other.path", "other.config"),
            ("lfs.customtransfer.t.path", "x"),
            ("lfs.extension.e.clean", "x"),
        ] {
            g(&repo, &["config", key, value]);
            assert_eq!(own_programs(&repo).unwrap(), [OwnProgram::Setting { key: key.into(), value: value.into() }], "{key}");
            g(&repo, &["config", "--unset", key]);
        }
        for (key, value) in [
            ("remote.origin.url", "https://example.invalid/r.git"),
            ("core.fsmonitor", "true"),
            ("credential.helper", ""),
            ("credential.https://example.invalid.username", "me"),
            ("submodule.s.update", "rebase"),
            ("protocol.ext.allow", "never"),
            ("protocol.file.allow", "always"),
            ("filter.f.required", "true"),
            ("user.name", "me"),
            ("branch.main.remote", "origin"),
        ] {
            g(&repo, &["config", key, value]);
            assert_eq!(own_programs(&repo).unwrap(), [], "{key}");
            g(&repo, &["config", "--unset", key]);
        }
    }

    #[test]
    fn settings_in_an_included_file_are_found() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        std::fs::write(repo.join("more.config"), "[core]\n\tsshCommand = x\n").unwrap();
        g(&repo, &["config", "include.path", "../more.config"]);
        assert_eq!(keys(&repo), ["include.path", "core.sshcommand"]);
    }

    #[cfg(unix)]
    #[test]
    fn settings_kept_among_the_files_are_found() {
        use std::os::unix::fs::symlink;
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let config = repo.join(".git/config");
        let was = std::fs::read(&config).unwrap();
        let outside = plain_canonical(tmp.path()).unwrap().join("shared");
        for target in [repo.join("cfg"), outside] {
            std::fs::write(&target, &was).unwrap();
            std::fs::remove_file(&config).unwrap();
            symlink(&target, &config).unwrap();
            assert_eq!(own_programs(&repo).unwrap(), [OwnProgram::Setting { key: "config".into(), value: target.display().to_string() }]);
            assert!(settings_may_change(&repo).unwrap());
        }
        // Within the git directory nothing but git writes it
        std::fs::write(repo.join(".git/kept"), &was).unwrap();
        std::fs::remove_file(&config).unwrap();
        symlink("kept", &config).unwrap();
        assert_eq!(own_programs(&repo).unwrap(), []);
        std::fs::remove_file(&config).unwrap();
        std::fs::write(&config, &was).unwrap();

        // The settings of one worktree, which git reads when told to
        g(&repo, &["config", "extensions.worktreeConfig", "true"]);
        std::fs::write(repo.join("cfg"), "").unwrap();
        symlink(repo.join("cfg"), repo.join(".git/config.worktree")).unwrap();
        assert_eq!(keys(&repo), ["config.worktree"]);
        std::fs::remove_file(repo.join(".git/config.worktree")).unwrap();

        // A whole git directory among the files
        std::fs::rename(repo.join(".git"), repo.join("data")).unwrap();
        std::fs::write(repo.join(".git"), "gitdir: data\n").unwrap();
        assert_eq!(own_programs(&repo).unwrap(), [OwnProgram::Setting { key: "gitdir".into(), value: repo.join("data").display().to_string() }]);
        assert!(settings_may_change(&repo).unwrap());
    }

    #[test]
    fn worktrees_and_submodules_do_not_keep_their_settings_openly() {
        let tmp = tempfile::tempdir().unwrap();
        let (repo, other) = (repo_in(&tmp.path().join("repo")), repo_in(&tmp.path().join("other")));
        g(&repo, &["submodule", "add", "-q", &other.display().to_string(), "sub"]);
        g(&repo, &["commit", "-qm", "sub"]);
        g(&repo, &["worktree", "add", "-q", "trees/one"]);
        let bare = tmp.path().join("bare");
        g(tmp.path(), &["clone", "-q", "--bare", "repo", "bare"]);
        g(&bare, &["worktree", "add", "-q", "../from-bare"]);
        for dir in [repo.clone(), repo.join("sub"), repo.join("trees/one"), bare, tmp.path().join("from-bare")] {
            assert!(!settings_may_change(&dir).unwrap(), "{}", dir.display());
            assert_eq!(own_programs(&dir).unwrap(), [], "{}", dir.display());
        }
    }

    #[test]
    fn another_git_directory_in_the_same_place_is_told_apart() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let git_dir = repo.join(".git");
        let before = identity(&git_dir).unwrap();
        g(&repo, &["commit", "-q", "--allow-empty", "-m", "more"]);
        g(&repo, &["gc", "-q"]);
        assert_eq!(identity(&git_dir).as_ref(), Some(&before), "git's own work leaves it the same");
        let other = repo_in(&tmp.path().join("other"));
        std::fs::rename(&git_dir, repo.join("old")).unwrap();
        std::fs::rename(other.join(".git"), &git_dir).unwrap();
        assert_ne!(identity(&git_dir), Some(before));
        assert_eq!(identity(&repo.join("none")), None);
    }

    #[test]
    fn hooks_are_found_but_not_samples() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let hooks = repo.join(".git/hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        std::fs::write(hooks.join("pre-commit.sample"), "").unwrap();
        assert_eq!(own_programs(&repo).unwrap(), []);
        std::fs::write(hooks.join("post-index-change"), "").unwrap();
        assert_eq!(own_programs(&repo).unwrap(), [OwnProgram::Hook { name: "post-index-change".into() }]);
    }

    #[test]
    fn the_persons_own_settings_are_not_the_repositorys() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let theirs = tmp.path().join("hooks");
        std::fs::create_dir_all(&theirs).unwrap();
        std::fs::write(theirs.join("pre-commit"), "").unwrap();
        let global = tmp.path().join("gitconfig");
        let list = |hooks: &str| {
            std::fs::write(
                &global,
                format!("[core]\n\thooksPath = \"{hooks}\"\n\tsshCommand = x\n[filter \"lfs\"]\n\tclean = x\n[credential]\n\thelper = x\n"),
            )
            .unwrap();
            let mut out = Vec::new();
            let git = || {
                let mut c = reading(&repo);
                c.env("GIT_CONFIG_GLOBAL", &global);
                c
            };
            let common = repo.join(".git");
            programs_of(git, settings(&mut git(), &repo, None).unwrap(), &repo, &common, &Folders { git_dirs: &[&common], work: &[&repo] }, &mut out).unwrap();
            out
        };
        assert_eq!(list(&theirs.display().to_string().replace('\\', "/")), []);
        // A folder of theirs that is the repository's own brings the repository's files
        std::fs::create_dir_all(repo.join("tools")).unwrap();
        std::fs::write(repo.join("tools/pre-push"), "").unwrap();
        assert_eq!(list(&repo.join("tools").display().to_string().replace('\\', "/")), [OwnProgram::Hook { name: "pre-push".into() }]);
    }

    #[test]
    fn a_worktree_and_a_subfolder_count_as_the_main_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let wt = tmp.path().join("wt");
        g(&repo, &["worktree", "add", "-q", &wt.display().to_string()]);
        std::fs::create_dir_all(repo.join("src/deep")).unwrap();
        let main = Some(MainRepository { path: repo.clone(), store: None, elsewhere: None, git_dir: repo.join(".git") });
        for dir in [&repo, &repo.join("src/deep"), &wt] {
            assert_eq!(main_repository(dir).unwrap(), main, "{}", dir.display());
        }
        // What one of them brings is brought by all
        std::fs::write(repo.join(".git/worktrees/wt/config.worktree"), "[core]\n\tsshCommand = x\n").unwrap();
        assert_eq!(keys(&repo), ["core.sshcommand"]);
        assert_eq!(main_repository(tmp.path()).unwrap(), None);
        assert_eq!(own_programs(tmp.path()).unwrap(), []);
    }

    /// Its files are not the other repository's, whose settings may name programs by relative paths
    #[test]
    fn a_folder_that_only_points_at_another_repository_is_not_it() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let wt = tmp.path().join("wt");
        g(&repo, &["worktree", "add", "-q", &wt.display().to_string()]);
        for target in [repo.join(".git"), repo.join(".git/worktrees/wt")] {
            let other = tmp.path().join("other");
            std::fs::create_dir_all(&other).unwrap();
            std::fs::write(other.join(".git"), format!("gitdir: {}\n", target.display())).unwrap();
            assert_eq!(main_repository(&other).unwrap().unwrap().path, plain_canonical(&other).unwrap());
        }
    }

    #[test]
    fn a_repository_kept_elsewhere_and_a_bare_one_are_found() {
        let tmp = tempfile::tempdir().unwrap();
        let (folder, store) = (tmp.path().join("folder"), tmp.path().join("store"));
        std::fs::create_dir_all(&folder).unwrap();
        g(&folder, &["init", "-q", &format!("--separate-git-dir={}", store.display())]);
        let main = main_repository(&folder).unwrap().unwrap();
        assert_eq!((main.path, main.store), (plain_canonical(&folder).unwrap(), Some(plain_canonical(&store).unwrap())));

        let bare = tmp.path().join("bare");
        g(tmp.path(), &["init", "-q", "--bare", "bare"]);
        let _ = std::fs::remove_dir_all(bare.join("hooks"));
        g(&bare, &["config", "core.sshcommand", "x"]);
        assert_eq!(main_repository(&bare).unwrap().unwrap().path, plain_canonical(&bare).unwrap());
        assert_eq!(keys(&bare), ["core.sshcommand"]);
    }

    #[test]
    fn a_submodule_counts_for_its_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let module = repo_in(&tmp.path().join("module"));
        let repo = repo_in(&tmp.path().join("repo"));
        g(&repo, &["submodule", "--quiet", "add", &module.display().to_string(), "libs/sub"]);
        let kept = repo.join(".git/modules/libs/sub");
        let _ = std::fs::remove_dir_all(kept.join("hooks"));
        assert_eq!(keys(&repo), Vec::<String>::new());
        g(&repo.join("libs/sub"), &["config", "filter.f.clean", "x"]);
        assert_eq!(keys(&repo), ["filter.f.clean"]);
        // Fetching reaches it without its folder too
        std::fs::remove_dir_all(repo.join("libs/sub")).unwrap();
        assert_eq!(keys(&repo), ["filter.f.clean"]);
        std::fs::remove_dir_all(&kept).unwrap();

        // One with a git directory of its own
        g(&repo, &["clone", "-q", &module.display().to_string(), "libs/sub"]);
        let _ = std::fs::remove_dir_all(repo.join("libs/sub/.git/hooks"));
        assert_eq!(keys(&repo), Vec::<String>::new());
        std::fs::create_dir_all(repo.join("libs/sub/.git/hooks")).unwrap();
        std::fs::write(repo.join("libs/sub/.git/hooks/post-index-change"), "").unwrap();
        assert_eq!(keys(&repo), ["hook file post-index-change"]);
    }

    #[test]
    fn settings_that_cannot_be_read_are_not_taken_for_none() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        std::fs::write(repo.join(".git/config"), "[core\n").unwrap();
        std::fs::create_dir_all(repo.join("src")).unwrap();
        for dir in [&repo, &repo.join("src")] {
            assert!(matches!(own_programs(dir), Err(WorktreeError::Unreadable(at)) if at == repo));
            assert!(matches!(main_repository(dir), Err(WorktreeError::Unreadable(at)) if at == repo));
        }
    }

    /// Reading must not start what it reads about
    #[test]
    #[cfg(unix)]
    fn reading_runs_nothing() {
        use std::os::unix::fs::PermissionsExt as _;
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let (marker, script) = (tmp.path().join("ran"), tmp.path().join("program.sh"));
        std::fs::write(&script, format!("#!/bin/sh\necho ran >> '{}'\ncat\n", marker.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let program = script.display().to_string();
        for key in ["core.fsmonitor", "core.sshCommand", "core.pager", "pager.config", "filter.f.clean", "credential.helper", "diff.external"] {
            g(&repo, &["config", key, &program]);
        }
        std::fs::write(repo.join(".git/info/attributes"), "* filter=f\n").unwrap();
        std::fs::create_dir_all(repo.join(".git/hooks")).unwrap();
        std::fs::copy(&script, repo.join(".git/hooks/post-index-change")).unwrap();
        std::fs::write(repo.join("a.txt"), "changed\n").unwrap();
        let _ = std::fs::remove_file(&marker);
        assert_eq!(own_programs(&repo).unwrap().len(), 6);
        assert!(!marker.exists(), "a program of the repository ran");
    }

    /// A hooks folder with one hook in it
    fn hooks_at(dir: &Path) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("post-checkout"), "").unwrap();
    }

    /// The repository `name`, with `sub` in its index as a submodule that has a git directory of its own
    fn with_own_submodule(repo: &Path, sub: &str) -> PathBuf {
        let sub = repo_in(&repo.join(sub));
        g(repo, &["add", "-A"]);
        g(repo, &["commit", "-qm", "sub"]);
        sub
    }

    #[test]
    #[cfg(unix)]
    fn a_hooks_folder_that_is_a_link_is_the_repositorys_own() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        hooks_at(&tmp.path().join("h"));
        std::os::unix::fs::symlink("../../h", repo.join(".git/hooks")).unwrap();
        assert_eq!(keys(&repo), ["hook file post-checkout"]);
        // One that leads nowhere yet may lead somewhere after a pull
        std::fs::remove_dir_all(tmp.path().join("h")).unwrap();
        assert_eq!(keys(&repo), ["hook file hooks"]);
        std::fs::remove_file(repo.join(".git/hooks")).unwrap();
        assert_eq!(keys(&repo), Vec::<String>::new());

        let kept = repo.join(".git/modules/sub");
        std::fs::create_dir_all(&kept).unwrap();
        g(&kept, &["init", "-q", "--bare"]);
        let _ = std::fs::remove_dir_all(kept.join("hooks"));
        assert_eq!(keys(&repo), Vec::<String>::new());
        hooks_at(&tmp.path().join("h"));
        std::os::unix::fs::symlink(tmp.path().join("h"), kept.join("hooks")).unwrap();
        assert_eq!(keys(&repo), ["hook file post-checkout"]);
    }

    /// git takes the submodules from the index of the repository, not from one that lies in its working folder
    #[test]
    fn submodules_are_found_when_the_working_folder_is_another_repository() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let inner = repo_in(&repo.join("inner"));
        let sub = repo_in(&inner.join("sub"));
        std::fs::write(inner.join(".git/info/exclude"), "sub\n").unwrap();
        let head = std::fs::read_to_string(sub.join(".git/refs/heads/main")).unwrap();
        g(&repo, &["update-index", "--add", "--cacheinfo", &format!("160000,{},sub", head.trim())]);
        g(&repo, &["config", "core.worktree", "../inner"]);
        assert_eq!(keys(&repo), Vec::<String>::new());
        g(&sub, &["config", "filter.f.clean", "x"]);
        assert_eq!(keys(&repo), ["filter.f.clean"]);
    }

    #[test]
    fn a_submodule_inside_a_submodule_is_found() {
        let tmp = tempfile::tempdir().unwrap();
        let module = repo_in(&tmp.path().join("module"));
        let repo = repo_in(&tmp.path().join("repo"));
        g(&repo, &["submodule", "--quiet", "add", &module.display().to_string(), "sub"]);
        let _ = std::fs::remove_dir_all(repo.join(".git/modules/sub/hooks"));
        let deep = with_own_submodule(&repo.join("sub"), "deep");
        assert_eq!(keys(&repo), Vec::<String>::new());
        g(&deep, &["config", "filter.f.clean", "x"]);
        assert_eq!(keys(&repo), ["filter.f.clean"]);
    }

    #[test]
    fn modules_are_found_in_each_git_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let module = |git_dir: &Path| {
            let kept = git_dir.join("modules/sub");
            std::fs::create_dir_all(&kept).unwrap();
            g(&kept, &["init", "-q", "--bare"]);
            let _ = std::fs::remove_dir_all(kept.join("hooks"));
            g(&kept, &["config", "core.sshcommand", "x"]);
            kept
        };
        // A worktree's own, seen from the worktree and from the main folder
        let repo = repo_in(&tmp.path().join("repo"));
        let wt = tmp.path().join("wt");
        g(&repo, &["worktree", "add", "-q", &wt.display().to_string()]);
        let kept = module(&repo.join(".git/worktrees/wt"));
        assert_eq!(keys(&wt), ["core.sshcommand"]);
        assert_eq!(keys(&repo), ["core.sshcommand"]);
        std::fs::remove_dir_all(&kept).unwrap();
        assert_eq!(keys(&repo), Vec::<String>::new());

        // A git directory that shares another's store
        let other = tmp.path().join("other");
        std::fs::create_dir_all(other.join(".git")).unwrap();
        std::fs::write(other.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(other.join(".git/commondir"), "../../repo/.git\n").unwrap();
        assert_eq!(keys(&other), Vec::<String>::new());
        module(&other.join(".git"));
        assert_eq!(keys(&other), ["core.sshcommand"]);
    }

    /// git takes a HEAD that is a link to a branch without a commit
    #[test]
    #[cfg(unix)]
    fn a_module_whose_head_is_a_link_is_found() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let kept = repo.join(".git/modules/sub");
        std::fs::create_dir_all(&kept).unwrap();
        g(&kept, &["init", "-q", "--bare"]);
        let _ = std::fs::remove_dir_all(kept.join("hooks"));
        g(&kept, &["config", "core.sshcommand", "x"]);
        std::fs::remove_file(kept.join("HEAD")).unwrap();
        std::os::unix::fs::symlink("refs/heads/main", kept.join("HEAD")).unwrap();
        assert_eq!(keys(&repo), ["core.sshcommand"]);
    }

    /// Committing everything makes it a submodule
    #[test]
    fn a_repository_inside_that_is_not_in_the_index_is_found() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let nested = repo_in(&repo.join("tools/nested"));
        assert_eq!(keys(&repo), Vec::<String>::new());
        g(&nested, &["config", "filter.f.clean", "x"]);
        assert_eq!(keys(&repo), ["filter.f.clean"]);
        // Also from another worktree of the repository
        let wt = tmp.path().join("wt");
        g(&repo, &["worktree", "add", "-q", &wt.display().to_string()]);
        assert_eq!(keys(&wt), ["filter.f.clean"]);
    }

    #[test]
    fn an_included_file_that_can_still_change_is_asked_about() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = repo_in(&tmp.path().join("repo"));
        let include = |path: &str| g(&repo, &["config", "include.path", path]);
        for missing in ["../later.config", "~/plyfold-no-such-file"] {
            include(missing);
            assert_eq!(keys(&repo), ["include.path"], "{missing}");
        }
        // In the working folder, where a pull can change it
        std::fs::write(repo.join("tracked.config"), "[user]\n\tname = x\n").unwrap();
        include("../tracked.config");
        assert_eq!(keys(&repo), ["include.path"]);
        // Read now, and not something a pull reaches
        std::fs::write(repo.join(".git/more.config"), "[user]\n\tname = x\n").unwrap();
        std::fs::write(tmp.path().join("mine.config"), "[user]\n\tname = x\n").unwrap();
        for settled in ["more.config".to_string(), tmp.path().join("mine.config").display().to_string().replace('\\', "/")] {
            include(&settled);
            assert_eq!(keys(&repo), Vec::<String>::new(), "{settled}");
        }
        // One that an included file includes
        std::fs::write(repo.join(".git/more.config"), "[include]\n\tpath = ../later.config\n").unwrap();
        include("more.config");
        assert_eq!(keys(&repo), ["include.path"]);
    }
}
