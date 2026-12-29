//! Repositories that bring programs of their own: git runs none of them until the person trusts the repository. The
//! program here only writes a marker file
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use plyfold_core::delegate::DelegateRequest;
use plyfold_core::{CoreError, DiffView, Engine, EngineOptions, StartSession};
use plyfold_profile::{Config, MemoryStore};
use plyfold_store::{NewSession, Store};

fn mock_agent() -> PathBuf {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        let ok = Command::new(env!("CARGO")).args(["build", "-q", "-p", "plyfold-acp", "--bin", "plyfold-mock-agent"]).status().unwrap().success();
        assert!(ok, "failed to build the mock agent");
        let target = std::env::var("CARGO_TARGET_DIR").map(PathBuf::from).unwrap_or_else(|_| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target"));
        target.join("debug/plyfold-mock-agent").canonicalize().unwrap()
    })
    .clone()
}

fn engine(state: &Path) -> Engine {
    Engine::open(EngineOptions {
        state_dir: state.to_path_buf(),
        data_dir: None,
        config: Config::from_toml(&format!("[agents.mock]\ncommand = '{}'\n", mock_agent().display())).unwrap(),
        secrets: Arc::new(MemoryStore::default()),
        stall_after: Duration::from_secs(60),
    })
    .unwrap()
}

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

struct Place {
    _tmp: tempfile::TempDir,
    root: PathBuf,
    repo: PathBuf,
    marker: PathBuf,
}

/// A repository with one commit, and no hooks from a template of the person's
fn plain() -> Place {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let repo = root.join("repo");
    std::fs::create_dir_all(repo.join("src")).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    let _ = std::fs::remove_dir_all(repo.join(".git/hooks"));
    std::fs::write(repo.join("a.txt"), "one\n").unwrap();
    git(&repo, &["add", "-A"]);
    git(&repo, &["commit", "-q", "-m", "init"]);
    Place { _tmp: tmp, marker: root.join("ran"), root, repo }
}

impl Place {
    /// Give it a filter, a fetch and hooks that leave the marker
    fn bring_programs(&self) {
        let script = self.root.join("program.sh");
        std::fs::write(&script, format!("#!/bin/sh\necho ran >> '{}'\n[ \"$1\" = filter ] && cat\nexit 0\n", self.marker.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let program = script.display().to_string();
        for (key, value) in [
            ("filter.f.clean", format!("'{program}' filter")),
            ("filter.f.smudge", format!("'{program}' filter")),
            ("core.sshCommand", program.clone()),
            ("remote.origin.url", "ssh://example.invalid/repo.git".into()),
            ("remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*".into()),
        ] {
            git(&self.repo, &["config", key, &value]);
        }
        std::fs::write(self.repo.join(".git/info/attributes"), "* filter=f\n").unwrap();
        std::fs::create_dir_all(self.repo.join(".git/hooks")).unwrap();
        for hook in ["post-index-change", "post-checkout"] {
            std::fs::copy(&script, self.repo.join(".git/hooks").join(hook)).unwrap();
        }
        // Same size, another time: git has to read it, through the filter
        std::fs::write(self.repo.join("a.txt"), "two\n").unwrap();
    }

    fn ran(&self) -> bool {
        std::fs::remove_file(&self.marker).is_ok()
    }
}

fn start(repo: &Path, worktree: bool) -> StartSession {
    StartSession { profile: "mock".into(), title: "work".into(), repo: repo.to_path_buf(), worktree, ..Default::default() }
}

fn refused<T: std::fmt::Debug>(result: Result<T, CoreError>, repo: &Path) {
    match result {
        Err(CoreError::UntrustedRepo(path)) => assert_eq!(Path::new(&path), repo),
        other => panic!("not refused: {other:?}"),
    }
}

#[tokio::test]
async fn nothing_a_repository_brings_runs_until_the_person_trusts_it() {
    let place = plain();
    place.bring_programs();
    let (repo, e) = (&place.repo, engine(&place.root.join("state")));

    for dir in [repo.clone(), repo.join("src")] {
        refused(e.start_branches(&dir, true), repo);
        refused(e.list_dir(&dir, ""), repo);
        refused(e.file_states(&dir), repo);
        refused(e.file_patch(&dir, "a.txt"), repo);
        refused(e.init_repo(&dir), repo);
        refused(e.verify_folder(&dir), repo);
        refused(e.start_session(start(&dir, true)).await, repo);
        refused(e.start_session(start(&dir, false)).await, repo);
        refused(e.list_cli_sessions("mock", &dir).await, repo);
        refused(e.adopt_session("mock", &dir, "conversation", "", true).await, repo);
    }
    // Refused before there is a session, and before anything ran
    assert_eq!(e.store().list_sessions().unwrap().len(), 0);
    assert!(!place.ran());

    let asked = e.untrusted_repo(&repo.join("src")).unwrap().unwrap();
    assert_eq!((Path::new(&asked.path), asked.unreadable), (repo.as_path(), false));
    let found = serde_json::to_string(&asked.programs).unwrap();
    for name in ["filter.f.clean", "filter.f.smudge", "core.sshcommand", "post-index-change", "post-checkout"] {
        assert!(found.contains(name), "{name}: {found}");
    }
    assert!(!place.ran());

    // From a subfolder or the top, it is the one repository
    e.trust_repo(&repo.join("src")).unwrap();
    assert_eq!(e.untrusted_repo(repo).unwrap(), None);
    assert_eq!(e.file_states(repo).unwrap().len(), 1);
    assert!(place.ran(), "after trust the filter works as before");
    e.start_branches(repo, true).unwrap();
    assert!(place.ran(), "after trust the fetch works as before");
    let session = e.start_session(start(repo, true)).await.unwrap();
    assert!(place.ran(), "after trust the checkout hook works as before");
    assert!(e.verify_folder(Path::new(session.worktree_path.as_deref().unwrap())).is_ok());

    // Remembered after a restart
    drop(e);
    assert_eq!(engine(&place.root.join("state")).untrusted_repo(repo).unwrap(), None);
}

#[tokio::test]
async fn a_repository_that_was_clean_when_a_session_started_stays_trusted() {
    let place = plain();
    let e = engine(&place.root.join("state"));
    // Looking at it is not starting in it
    e.start_branches(&place.repo, false).unwrap();
    place.bring_programs();
    refused(e.start_branches(&place.repo, false), &place.repo);

    let place = plain();
    let session = e.start_session(start(&place.repo, false)).await.unwrap();
    place.bring_programs();
    e.view_diff(&session.id, DiffView::Working, Default::default()).unwrap();
    assert_eq!(e.untrusted_repo(&place.repo).unwrap(), None);
}

/// The git directory is what is trusted, not whatever lies in its place later
#[tokio::test]
async fn another_git_directory_in_a_trusted_repository_is_looked_at_anew() {
    let place = plain();
    let state = place.root.join("state");
    let e = engine(&state);
    let session = e.start_session(start(&place.repo, false)).await.unwrap();
    let git_dir = place.repo.join(".git");
    let swap_in_a_copy = || {
        let copy = place.root.join("copy");
        assert!(std::process::Command::new("cp").arg("-R").args([&git_dir, &copy]).status().unwrap().success());
        std::fs::remove_dir_all(&git_dir).unwrap();
        std::fs::rename(&copy, &git_dir).unwrap();
    };

    // One that brings nothing goes on without a question
    swap_in_a_copy();
    e.view_diff(&session.id, DiffView::Working, Default::default()).unwrap();

    place.bring_programs();
    swap_in_a_copy();
    refused(e.view_diff(&session.id, DiffView::Working, Default::default()), &place.repo);
    refused(e.view_diff(&session.id, DiffView::All, Default::default()), &place.repo);
    refused(e.file_states(&place.repo), &place.repo);
    refused(e.commit(&session.id, "x"), &place.repo);
    e.close_session(&session.id).await.unwrap();
    // Nor does it pass after a restart
    let e = engine(&state);
    refused(e.file_states(&place.repo), &place.repo);
    refused(e.reopen_session(&session.id).await, &place.repo);
    assert!(!place.ran());

    e.trust_repo(&place.repo).unwrap();
    e.file_states(&place.repo).unwrap();
    assert!(place.ran(), "the person trusts this one too");
}

/// Settings that are one of the repository's files may name a program after the next pull
#[tokio::test]
async fn settings_among_the_files_are_asked_about_even_while_they_name_nothing() {
    let place = plain();
    let state = place.root.join("state");
    let e = engine(&state);
    let config = place.repo.join(".git/config");
    std::fs::rename(&config, place.repo.join("cfg")).unwrap();
    std::os::unix::fs::symlink("../cfg", &config).unwrap();
    refused(e.start_session(start(&place.repo, false)).await.map(|_| ()), &place.repo);

    // Trusted by an earlier version, which did not look at that
    e.store().trust_repos(&[(place.repo.display().to_string(), None)]).unwrap();
    refused(e.file_states(&place.repo), &place.repo);
    e.trust_repo(&place.repo).unwrap();
    e.file_states(&place.repo).unwrap();
}

/// One trusted by an earlier version stays so, and from then on it is that git directory
#[test]
fn a_repository_trusted_before_git_directories_were_kept_stays_trusted() {
    let place = plain();
    let e = engine(&place.root.join("state"));
    let name = place.repo.display().to_string();
    e.store().trust_repos(&[(name.clone(), None)]).unwrap();
    place.bring_programs();
    assert_eq!(e.untrusted_repo(&place.repo).unwrap(), None);
    assert!(e.store().trusted_repo(&name).unwrap().flatten().is_some());
}

#[tokio::test]
async fn agents_cannot_trust_a_repository_or_work_in_an_untrusted_one() {
    let place = plain();
    let e = engine(&place.root.join("state"));
    // A session whose record names the repository, without the person having started it there
    let asker = e.store().create_session(NewSession { title: "asker".into(), profile: "mock".into(), agent: "mock".into(), ..Default::default() }).unwrap();
    e.store().set_workspace(&asker.id, Some(&place.repo.display().to_string()), None, None, None).unwrap();
    let request = || -> DelegateRequest { serde_json::from_value(serde_json::json!({ "profile": "mock", "prompt": "x", "access": "read_only" })).unwrap() };

    // It may work in a clean one, but that does not make it trusted
    let _ = e.delegate(&asker.id, request()).await.unwrap();
    place.bring_programs();
    refused(e.delegate(&asker.id, request()).await.map(|_| ()), &place.repo);
    refused(e.reopen_session(&asker.id).await, &place.repo);
    refused(e.view_diff(&asker.id, DiffView::Working, Default::default()).map(|_| ()), &place.repo);
    refused(e.git_info(&asker.id).map(|_| ()), &place.repo);
    refused(e.git_original_info(&asker.id).map(|_| ()), &place.repo);
    refused(e.git_fetch(&asker.id), &place.repo);
    assert!(!place.ran());
}

#[tokio::test]
async fn moving_a_session_does_not_enter_an_untrusted_repository() {
    let (from, to) = (plain(), plain());
    to.bring_programs();
    let e = engine(&from.root.join("state"));
    let session = e.start_session(start(&from.repo, false)).await.unwrap();
    refused(e.change_folder(&session.id, &to.repo.display().to_string()).await, &to.repo);
    assert_eq!(e.store().get_session(&session.id).unwrap().repo_path, session.repo_path);
    assert!(!to.ran());
}

#[test]
fn settings_that_cannot_be_read_are_not_trusted() {
    let place = plain();
    std::fs::write(place.repo.join(".git/config"), "[core\n").unwrap();
    let e = engine(&place.root.join("state"));
    refused(e.list_dir(&place.repo, ""), &place.repo);
    let asked = e.untrusted_repo(&place.repo).unwrap().unwrap();
    assert!(asked.unreadable && asked.programs.is_empty());
    e.trust_repo(&place.repo).unwrap();
    assert!(e.list_dir(&place.repo, "").is_ok());
}

/// A database from before repositories were trusted, with a session in a subfolder of the repository
#[test]
fn repositories_that_had_sessions_stay_usable_after_an_upgrade() {
    let place = plain();
    place.bring_programs();
    let state = place.root.join("state");
    let db = state.join("plyfold.db");
    {
        let store = Store::open(&db).unwrap();
        for folder in [place.repo.join("src"), place.root.join("gone")] {
            let old = store.create_session(NewSession { title: "old".into(), profile: "mock".into(), agent: "mock".into(), ..Default::default() }).unwrap();
            store.set_workspace(&old.id, Some(&folder.display().to_string()), None, None, None).unwrap();
        }
    }
    let old = rusqlite::Connection::open(&db).unwrap();
    old.execute_batch("DROP TABLE trusted_repos; PRAGMA user_version = 2;").unwrap();
    drop(old);

    let e = engine(&state);
    assert_eq!(e.untrusted_repo(&place.repo).unwrap(), None);
    assert!(e.start_branches(&place.repo, false).is_ok());
    // One that is away (an external disk) is trusted when it is back
    assert_eq!(e.store().unresolved_trusted_repos().unwrap(), [place.root.join("gone").display().to_string()]);
    let other = plain();
    other.bring_programs();
    refused(e.start_branches(&other.repo, false), &other.repo);
    std::fs::rename(&other.repo, place.root.join("gone")).unwrap();
    assert_eq!(e.untrusted_repo(&place.root.join("gone")).unwrap(), None);
}

/// Settings of a repository can make git work in another folder, with that folder's own repository
#[tokio::test]
async fn a_repository_that_leads_to_another_is_asked_about_as_both() {
    let place = plain();
    place.bring_programs();
    let other = &place.repo;
    let dir = place.root.join("clean");
    std::fs::create_dir_all(&dir).unwrap();
    git(&dir, &["init", "-q", "-b", "main"]);
    let _ = std::fs::remove_dir_all(dir.join(".git/hooks"));
    git(&dir, &["config", "core.worktree", "../../repo"]);
    let e = engine(&place.root.join("state"));

    refused(e.start_branches(&dir, true), other);
    refused(e.file_states(&dir), other);
    refused(e.start_session(start(&dir, true)).await, other);
    assert!(!place.ran());
    let asked = e.untrusted_repo(&dir).unwrap().unwrap();
    assert_eq!((Path::new(&asked.path), asked.programs.is_empty()), (other.as_path(), false));

    // The answer is for what was asked about
    e.trust_repo(&dir).unwrap();
    assert_eq!(e.untrusted_repo(&dir).unwrap(), None);
    assert_eq!(e.untrusted_repo(other).unwrap(), None);
    e.start_branches(&dir, true).unwrap();
    assert!(place.ran());
}

/// A loop of such settings ends
#[test]
fn repositories_that_lead_to_each_other_can_be_checked() {
    let (tmp, state) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    for (name, to) in [("a", "../../b"), ("b", "../../a")] {
        let dir = tmp.path().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "-q"]);
        let _ = std::fs::remove_dir_all(dir.join(".git/hooks"));
        git(&dir, &["config", "core.worktree", to]);
    }
    assert_eq!(engine(state.path()).untrusted_repo(&tmp.path().join("a")).unwrap(), None);
}

/// None of these is looked at by its place: a hooks folder that is a link, a module kept for a worktree, a repository
/// that is not a submodule yet
#[tokio::test]
async fn programs_in_less_usual_places_do_not_run_either() {
    let place = plain();
    let e = engine(&place.root.join("state"));
    let script = place.root.join("h/post-index-change");
    std::fs::create_dir_all(place.root.join("h")).unwrap();
    std::fs::write(&script, format!("#!/bin/sh\necho ran >> '{}'\n", place.marker.display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();

    let hooks = place.repo.join(".git/hooks");
    std::os::unix::fs::symlink("../../h", &hooks).unwrap();
    refused(e.file_states(&place.repo), &place.repo);
    refused(e.start_session(start(&place.repo, true)).await, &place.repo);
    std::fs::remove_file(&hooks).unwrap();
    assert!(e.file_states(&place.repo).is_ok());

    let wt = place.root.join("wt");
    git(&place.repo, &["worktree", "add", "-q", &wt.display().to_string()]);
    let module = place.repo.join(".git/worktrees/wt/modules/sub");
    std::fs::create_dir_all(&module).unwrap();
    git(&module, &["init", "-q", "--bare"]);
    git(&module, &["config", "core.sshCommand", &script.display().to_string()]);
    refused(e.start_branches(&wt, true), &place.repo);
    std::fs::remove_dir_all(&module).unwrap();

    let nested = place.repo.join("nested");
    std::fs::create_dir_all(&nested).unwrap();
    git(&nested, &["init", "-q"]);
    git(&nested, &["config", "filter.f.clean", &script.display().to_string()]);
    refused(e.start_session(start(&place.repo, false)).await, &place.repo);
    assert!(!place.ran());
}

#[tokio::test]
async fn what_an_agent_writes_in_its_worktree_runs_nothing_when_plyfold_uses_git_there() {
    let place = plain();
    let e = engine(&place.root.join("state"));
    let origin = place.root.join("origin.git");
    git(&place.root, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
    git(&place.repo, &["remote", "add", "origin", &origin.display().to_string()]);
    // Plyfold's own commit below needs an author, which not every computer has set
    git(&place.repo, &["config", "user.name", "t"]);
    git(&place.repo, &["config", "user.email", "t@example.invalid"]);
    git(&place.repo, &["push", "-q", "-u", "origin", "main"]);
    let session = e.start_session(start(&place.repo, true)).await.unwrap();
    let (id, wt) = (session.id.as_str(), PathBuf::from(session.worktree_path.as_ref().unwrap()));

    // A repository in the worktree with programs in its settings and hooks, which the branch names as a submodule
    let sub = wt.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    git(&sub, &["init", "-q", "-b", "main"]);
    std::fs::write(sub.join("b.txt"), "one\n").unwrap();
    git(&sub, &["add", "-A"]);
    git(&sub, &["commit", "-q", "-m", "init"]);
    git(&wt, &["-c", "advice.addEmbeddedRepo=false", "add", "sub"]);
    std::fs::write(wt.join(".gitmodules"), "[submodule \"sub\"]\n\tpath = sub\n\turl = ./sub\n\tupdate = !touch ran\n\tignore = none\n").unwrap();
    let script = place.root.join("program.sh");
    std::fs::write(&script, format!("#!/bin/sh\necho \"$0 $*\" >> '{}'\nexit 0\n", place.marker.display())).unwrap();
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
    let program = script.display().to_string();
    let keys = ["core.fsmonitor", "filter.f.clean", "filter.f.process", "diff.f.command", "diff.f.textconv", "diff.external", "core.sshCommand", "gpg.program"];
    for key in keys {
        git(&sub, &["config", key, &program]);
    }
    std::fs::create_dir_all(sub.join(".git/hooks")).unwrap();
    for hook in ["pre-commit", "post-commit", "pre-push", "post-index-change", "post-checkout", "reference-transaction"] {
        std::fs::copy(&script, sub.join(".git/hooks").join(hook)).unwrap();
    }
    for dir in [&wt, &sub] {
        std::fs::write(dir.join(".gitattributes"), "* filter=f diff=f merge=f\n").unwrap();
    }
    std::fs::write(sub.join("b.txt"), "two\n").unwrap();
    // Names that read as options, or hold what a line or a page is made of
    for name in ["--output=x", "-rf", "a\nb", "<img src=x onerror=alert(1)>", "\u{202e}txt.exe"] {
        std::fs::write(wt.join(name), "x\n").unwrap();
    }
    std::os::unix::fs::symlink("/etc/hosts", wt.join("link")).unwrap();
    let _ = place.ran();

    // Nothing is asked of git while that repository is there
    assert!(e.diff(id).is_err() && e.git_info(id).is_err() && e.worktree_status(id).is_err() && e.commit(id, "x").is_err());
    assert!(e.git_push(id).is_err() && e.git_sync(id, None).is_err() && e.merge(id, None).is_err());
    let _ = (e.file_states(&wt), e.list_dir(&wt, ""), e.file_patch(&wt, "sub/b.txt"));
    assert!(!place.ran());

    // Another repository in place of the worktree's
    let own = std::fs::read(wt.join(".git")).unwrap();
    std::fs::remove_file(wt.join(".git")).unwrap();
    std::fs::rename(sub.join(".git"), wt.join(".git")).unwrap();
    assert!(e.diff(id).is_err() && e.git_info(id).is_err() && e.commit(id, "x").is_err() && e.git_push(id).is_err());
    let _ = (e.file_states(&wt), e.list_dir(&wt, ""), e.file_patch(&wt, "a.txt"));
    assert!(!place.ran());

    // Without it, the odd names are files like any other
    std::fs::remove_dir_all(wt.join(".git")).unwrap();
    std::fs::write(wt.join(".git"), own).unwrap();
    std::fs::remove_dir_all(&sub).unwrap();
    std::fs::remove_file(wt.join(".gitmodules")).unwrap();
    git(&wt, &["rm", "-q", "--cached", "sub"]);
    let diff = e.diff(id).unwrap();
    assert!(!diff.patch.contains("localhost"), "a link's target is not read");
    assert_eq!(diff.files.len(), 7, "{:?}", diff.files);
    let branch = e.git_info(id).unwrap().branch.unwrap();
    e.commit(id, "work").unwrap();
    e.git_push_shown(id, &branch).unwrap();
    e.merge(id, Some("main")).unwrap();
    assert!(!wt.join("x").exists() && !place.ran());
}
