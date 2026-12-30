//! Which repositories git may run in.
//!
//! A repository can name programs in its own Git settings and hold hooks (see plyfold_worktree::trust), and most git
//! commands run some of them. So before Plyfold runs git in a repository that brings any, the person is asked. A
//! repository is trusted for good once the person said so, or once they started a session in it while it brought none:
//! what is set up in it later (husky, say) is their own work. That holds for the git directory it had: with another one
//! in its place, the repository is looked at anew.
//!
//! Every way in checks here: starting, reopening and moving sessions, delegated sessions and workflows, the file
//! explorer, the start screen's branches, and a session's Git. Only [`Engine::trust_repo`], which the window calls when
//! the person confirms, trusts one that brings programs.

use std::path::{Path, PathBuf};

use plyfold_store::Trusted;
use plyfold_worktree::WorktreeError;
use plyfold_worktree::explore::{DirEntry, FileState};
use plyfold_worktree::start::StartBranches;
use plyfold_worktree::trust::{self, OwnProgram};
use serde::{Deserialize, Serialize};

use crate::prompt_file::plain_canonical;
use crate::{CoreError, Engine, Inner};

/// A repository that is not trusted, for the person to decide
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UntrustedRepo {
    /// The main repository's folder
    pub path: String,
    /// What it would have git run
    pub programs: Vec<OwnProgram>,
    /// Its settings could not be read, so there may be more
    pub unreadable: bool,
}

/// What a folder counts as
enum Place {
    /// Not in a repository: git runs nothing there. The folder, when it exists
    Plain(Option<String>),
    /// In a repository, known by its main folder, then by its git directory when that is kept elsewhere
    Repo { names: Vec<String>, readable: bool, elsewhere: Option<PathBuf>, git_dir: Option<String> },
}

fn place(dir: &Path) -> Place {
    let name = |path: PathBuf| path.to_string_lossy().into_owned();
    match trust::main_repository(dir) {
        Ok(Some(main)) => {
            let git_dir = trust::identity(&main.git_dir);
            Place::Repo { names: [Some(main.path), main.store].into_iter().flatten().map(name).collect(), readable: true, elsewhere: main.elsewhere, git_dir }
        }
        Ok(None) => Place::Plain(plain_canonical(dir).map(name)),
        Err(WorktreeError::Unreadable(folder)) => Place::Repo { names: vec![name(folder)], readable: false, elsewhere: None, git_dir: None },
        Err(_) => Place::Repo { names: vec![name(plain_canonical(dir).unwrap_or_else(|| dir.to_path_buf()))], readable: false, elsewhere: None, git_dir: None },
    }
}

/// The repositories git runs in for `dir`: the one around it, then the one its settings lead to, if they do, and so on.
/// Each with the folder it was found from
fn places(dir: &Path) -> Vec<(PathBuf, Place)> {
    let mut found: Vec<(PathBuf, Place)> = Vec::new();
    let mut next = Some(dir.to_path_buf());
    while let Some(dir) = next.filter(|dir| found.iter().all(|(seen, _)| seen != dir)) {
        let place = place(&dir);
        next = if let Place::Repo { elsewhere, .. } = &place { elsewhere.clone() } else { None };
        found.push((dir, place));
    }
    found
}

impl Inner {
    /// Whether the repository `name`, found from `dir`, is trusted with the git directory it has now
    fn is_trusted(&self, dir: &Path, name: &String, git_dir: Option<&String>) -> Result<bool, CoreError> {
        if !self.is_name_trusted(name)? {
            return Ok(false);
        }
        match self.store.trusted_repo(name)?.flatten() {
            Some(known) => Ok(git_dir == Some(&known)),
            // From before git directories were told apart, or before there was one
            None => {
                let Some(git_dir) = git_dir else { return Ok(true) };
                if trust::settings_may_change(dir).unwrap_or(true) {
                    return Ok(false);
                }
                self.store.trust_repos(&[(name.clone(), Some(git_dir.clone()))])?;
                Ok(true)
            }
        }
    }

    fn is_name_trusted(&self, name: &String) -> Result<bool, CoreError> {
        if self.store.is_repo_trusted(name)? {
            return Ok(true);
        }
        // Folders from before repositories were trusted are looked up when they may matter. One that is not there now
        // (an external disk) or cannot be read waits for the next time
        for folder in self.store.unresolved_trusted_repos()? {
            let names = match place(Path::new(&folder)) {
                Place::Repo { names, readable: true, .. } => names.into_iter().map(|n| (n, None)).collect(),
                Place::Repo { names, readable: false, .. } if names.contains(name) => return Ok(true),
                Place::Plain(Some(folder)) => vec![(folder, None)],
                _ => continue,
            };
            self.store.resolve_trusted_repo(&folder, &names)?;
        }
        Ok(self.store.is_repo_trusted(name)?)
    }

    /// What the person must decide about the repository around `dir`, with the names to remember it by. No decision is
    /// needed outside a repository, in a trusted one, and in one that brings no program. One whose settings lead git to
    /// another repository is decided about together with that one
    fn undecided(&self, dir: &Path) -> Result<(Option<UntrustedRepo>, Vec<Trusted>), CoreError> {
        let mut asked: Option<UntrustedRepo> = None;
        let mut all = Vec::new();
        for (dir, place) in places(dir) {
            let (names, readable, git_dir) = match place {
                // Remembered too: a repository made here later is the person's own
                Place::Plain(folder) => {
                    all.extend(folder.map(|f| (f, None)));
                    continue;
                }
                Place::Repo { names, readable, git_dir, .. } => (names, readable, git_dir),
            };
            if !self.is_trusted(&dir, &names[0], git_dir.as_ref())? {
                let programs = if readable { trust::own_programs(&dir).ok() } else { None };
                if programs.as_ref().is_none_or(|p| !p.is_empty()) {
                    let repo = asked.get_or_insert_with(|| UntrustedRepo { path: names[0].clone(), programs: Vec::new(), unreadable: false });
                    repo.unreadable |= programs.is_none();
                    repo.programs.extend(programs.unwrap_or_default());
                }
            }
            all.extend(names.into_iter().map(|n| (n, git_dir.clone())));
        }
        Ok((asked, all))
    }

    /// Refuse a folder in a repository that brings programs of its own and is not trusted. Before any git runs there
    pub(crate) fn check_repo(&self, dir: &Path) -> Result<(), CoreError> {
        match self.undecided(dir)?.0 {
            Some(repo) => Err(CoreError::UntrustedRepo(repo.path)),
            None => Ok(()),
        }
    }

    /// check_repo for a session the person starts: a repository that passes is trusted from now on
    fn admit_repo(&self, dir: &Path) -> Result<(), CoreError> {
        let (undecided, names) = self.undecided(dir)?;
        if let Some(repo) = undecided {
            return Err(CoreError::UntrustedRepo(repo.path));
        }
        Ok(self.store.trust_repos(&names)?)
    }

    /// A folder Plyfold made for a session without a repository (a conversation, a workflow's empty folder). Git is not
    /// run there to start it, even when a folder far above is a repository
    pub(crate) fn is_own_folder(&self, dir: &Path) -> bool {
        dir.starts_with(self.data_dir.join("chats")) || dir.starts_with(crate::prompt_file::empty_folder(&self.state_dir, ""))
    }
}

impl Engine {
    /// Refuse a folder in a repository that is not trusted (see [`Engine::untrusted_repo`])
    pub fn check_repo(&self, dir: &Path) -> Result<(), CoreError> {
        self.inner.check_repo(dir)
    }

    /// What the repository around `dir` would have git run, when the person has to decide about it. None: it can be used
    pub fn untrusted_repo(&self, dir: &Path) -> Result<Option<UntrustedRepo>, CoreError> {
        Ok(self.inner.undecided(dir)?.0)
    }

    /// The person trusts the repository around `dir`. Not for agents: nothing they can call leads here
    pub fn trust_repo(&self, dir: &Path) -> Result<(), CoreError> {
        let names: Vec<Trusted> = places(dir)
            .into_iter()
            .flat_map(|(_, place)| match place {
                Place::Repo { names, git_dir, .. } => names.into_iter().map(|n| (n, git_dir.clone())).collect(),
                Place::Plain(_) => Vec::new(),
            })
            .collect();
        Ok(self.inner.store.trust_repos(&names)?)
    }

    /// The branches a new session in a folder can start from (see plyfold_worktree::start)
    pub fn start_branches(&self, dir: &Path, fetch: bool) -> Result<StartBranches, CoreError> {
        self.check_repo(dir)?;
        Ok(plyfold_worktree::start::start_branches(dir, fetch)?)
    }

    /// Make a folder a repository. One that is a repository without a commit already gets its first
    pub fn init_repo(&self, dir: &Path) -> Result<(), CoreError> {
        self.check_repo(dir)?;
        Ok(plyfold_worktree::init(dir)?)
    }

    /// One folder's entries, for the file explorer
    pub fn list_dir(&self, root: &Path, rel: &str) -> Result<Vec<DirEntry>, CoreError> {
        self.check_repo(root)?;
        Ok(plyfold_worktree::explore::list_dir(root, rel)?)
    }

    /// What git thinks of each changed or new file. A worktree whose .git was changed shows no marks
    pub fn file_states(&self, root: &Path) -> Result<Vec<FileState>, CoreError> {
        self.check_repo(root)?;
        Ok(crate::git::verify_worktree_folder(&self.inner, root).map(|()| plyfold_worktree::explore::file_states(root)).unwrap_or_default())
    }

    /// One file's change against the last commit
    pub fn file_patch(&self, root: &Path, rel: &str) -> Result<String, CoreError> {
        self.verify_folder(root)?;
        Ok(plyfold_worktree::explore::file_patch(root, rel)?)
    }

    pub(crate) async fn check_repo_async(&self, dir: &Path) -> Result<(), CoreError> {
        let (inner, dir) = (self.inner.clone(), dir.to_path_buf());
        off_workers(move || if inner.is_own_folder(&dir) { Ok(()) } else { inner.check_repo(&dir) }).await
    }

    pub(crate) async fn admit_repo_async(&self, dir: &Path) -> Result<(), CoreError> {
        let (inner, dir) = (self.inner.clone(), dir.to_path_buf());
        off_workers(move || inner.admit_repo(&dir)).await
    }
}

/// git runs off the async workers
async fn off_workers(work: impl FnOnce() -> Result<(), CoreError> + Send + 'static) -> Result<(), CoreError> {
    tokio::task::spawn_blocking(work).await.map_err(std::io::Error::other)?
}
