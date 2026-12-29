//! Sessions on a branch someone else wrote: what it holds must not run, or lead a file elsewhere, before the person says

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use plyfold_core::repos::RepoSettings;
use plyfold_core::setup::SetupProgress;
use plyfold_core::{CoreError, Engine, EngineEvent, EngineOptions, StartSession};
use plyfold_profile::{Config, MemoryStore};
use plyfold_store::SessionRecord;

/// Build the mock agent binary once and return its path
fn mock_agent() -> PathBuf {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        let ok = Command::new(env!("CARGO")).args(["build", "-q", "-p", "plyfold-acp", "--bin", "plyfold-mock-agent"]).status().unwrap().success();
        assert!(ok, "failed to build the mock agent");
        let target = std::env::var("CARGO_TARGET_DIR").map(PathBuf::from).unwrap_or_else(|_| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target"));
        target.join(format!("debug/plyfold-mock-agent{}", std::env::consts::EXE_SUFFIX))
    })
    .clone()
}

fn engine(state: &Path) -> Engine {
    let toml = format!("[agents.mock]\ncommand = '{}'\n", mock_agent().display());
    Engine::open(EngineOptions {
        state_dir: state.to_path_buf(),
        data_dir: None,
        config: Config::from_toml(&toml).unwrap(),
        secrets: Arc::new(MemoryStore::default()),
        stall_after: Duration::from_secs(60),
    })
    .unwrap()
}

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

/// A clone whose remote has pull request 3, from a fork, with a `prepare.sh` of its own
fn clone_with_pull(root: &Path) -> PathBuf {
    let (upstream, clone) = (root.join("upstream"), root.join("clone"));
    std::fs::create_dir_all(&upstream).unwrap();
    git(&upstream, &["init", "-q", "-b", "main"]);
    std::fs::write(upstream.join("prepare.sh"), "echo ours > prepared.txt\n").unwrap();
    git(&upstream, &["add", "."]);
    git(&upstream, &["commit", "-qm", "first"]);
    git(&upstream, &["checkout", "-qb", "fork"]);
    std::fs::write(upstream.join("prepare.sh"), "echo theirs > prepared.txt\n").unwrap();
    git(&upstream, &["commit", "-qam", "theirs"]);
    git(&upstream, &["update-ref", "refs/pull/3/head", "HEAD"]);
    git(&upstream, &["checkout", "-q", "main"]);
    git(&upstream, &["branch", "-qD", "fork"]);
    git(root, &["clone", "-q", &upstream.display().to_string(), "clone"]);
    let link = plyfold_worktree::github::parse_link("https://github.com/octo/hello/pull/3").unwrap();
    assert_eq!(plyfold_worktree::github::start_from(&clone, &link, None).unwrap().as_deref(), Some("pull/3"));
    clone.canonicalize().unwrap()
}

fn start(eng: &Engine, repo: &Path, base: Option<&str>) -> tokio::task::JoinHandle<SessionRecord> {
    let req =
        StartSession { profile: "mock".into(), title: "t".into(), repo: repo.into(), worktree: true, base: base.map(str::to_string), ..Default::default() };
    let eng = eng.clone();
    tokio::spawn(async move { eng.start_session(req).await.unwrap() })
}

fn prepared(s: &SessionRecord) -> Option<String> {
    std::fs::read_to_string(Path::new(s.worktree_path.as_ref().unwrap()).join("prepared.txt")).ok().map(|t| t.trim().to_string())
}

/// The commands the next session that waits for an answer shows, and its id
async fn asked(eng: &Engine) -> (String, Vec<String>) {
    for _ in 0..200 {
        for s in eng.store().list_sessions().unwrap() {
            if let Some(SetupProgress::Asking { commands, .. }) = eng.setup_progress(&s.id) {
                return (s.id, commands);
            }
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("no session asked");
}

#[cfg(unix)]
#[tokio::test]
async fn setup_runs_in_a_forks_pull_request_only_once_the_person_allows_it_there() {
    let root = tempfile::tempdir().unwrap();
    let clone = clone_with_pull(root.path());
    let eng = engine(&root.path().join("state"));
    let key = clone.display().to_string();
    // Set up by the person, and a list of the repository's allowed for its own branches
    eng.set_repo_settings(&key, RepoSettings { setup: "sh prepare.sh".into(), ..Default::default() }).unwrap();
    std::fs::write(clone.join(".plyfold.yaml"), "setup: sh prepare.sh >> log.txt\n").unwrap();
    let first = start(&eng, &clone, None);
    let (id, commands) = asked(&eng).await;
    assert_eq!(commands, ["sh prepare.sh >> log.txt"]);
    eng.answer_setup(&id, true).unwrap();
    assert_eq!(prepared(&first.await.unwrap()).as_deref(), Some("ours"));
    // Its own branches go on without a question
    assert_eq!(prepared(&start(&eng, &clone, None).await.unwrap()).as_deref(), Some("ours"));

    // Everything that would run is asked about, each time, and skipped with a no
    let all = ["sh prepare.sh", "sh prepare.sh >> log.txt"];
    for allow in [false, true, false] {
        let session = start(&eng, &clone, Some("pull/3"));
        let (id, commands) = asked(&eng).await;
        assert_eq!(commands, all);
        assert_eq!(prepared(&eng.store().get_session(&id).unwrap()), None, "ran before the answer");
        eng.answer_setup(&id, allow).unwrap();
        let session = session.await.unwrap();
        assert_eq!(prepared(&session).as_deref(), allow.then_some("theirs"));
        eng.close_session(&session.id).await.unwrap();
    }
}

/// Where nobody has the session's window open, a phone is shown the question with the permissions
#[cfg(unix)]
#[tokio::test]
async fn setup_commands_are_allowed_from_outside_for_one_time() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join(".plyfold.yaml"), "setup:\n  - echo ours > prepared.txt\n  - true\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "a"]);
    let eng = engine(&root.path().join("state"));
    // Not remembered: each session asks
    for allow in [true, false] {
        let session = start(&eng, &repo, None);
        let (id, commands) = asked(&eng).await;
        let [w] = eng.waiting().try_into().unwrap();
        assert_eq!((w.session_id.as_str(), w.kind, w.id.as_str()), (id.as_str(), "permission", plyfold_core::setup::question_id(&commands).as_str()));
        assert_eq!(w.tool_call.unwrap()["rawInput"]["command"], "echo ours > prepared.txt\ntrue");
        let other = plyfold_core::setup::question_id(&["rm -rf x".into()]);
        assert!(eng.respond_permission(&id, &other, Some("allow")).await.is_err(), "another list than the one shown");
        eng.respond_permission(&id, &w.id, Some(if allow { "allow" } else { "skip" })).await.unwrap();
        let session = session.await.unwrap();
        assert_eq!(prepared(&session).as_deref(), allow.then_some("ours"));
        assert!(eng.waiting().is_empty());
        assert!(eng.respond_permission(&id, &w.id, Some("allow")).await.is_err(), "answered already");
        eng.close_session(&session.id).await.unwrap();
    }
}

#[tokio::test]
async fn setup_does_not_run_on_the_work_of_a_session_that_may_run_nothing() {
    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    // What the setup makes is not part of a session's work
    std::fs::write(repo.join(".gitignore"), "prepared.txt\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "first"]);
    let eng = engine(&root.path().join("state"));
    let settings = RepoSettings { setup: "echo ours > prepared.txt".into(), ..Default::default() };
    eng.set_repo_settings(&repo.canonicalize().unwrap().display().to_string(), settings).unwrap();
    let lead = start(&eng, &repo, None).await.unwrap();
    let script = r#"
        const first = await plyfold.agent({ prompt: "permission edit" });
        const next = await plyfold.agent({ prompt: "hi", from: first.session });
        return [first.session, next.session];
    "#;
    for (access, runs) in [("workspace_write", false), ("full_access", true)] {
        let mut rx = eng.subscribe();
        let req = serde_json::from_value(serde_json::json!({ "script": script, "title": "t", "profile": "mock", "access": access })).unwrap();
        let w = eng.request_workflow(&lead.id, req).await.unwrap();
        eng.approve_workflow(&w.id, None).unwrap();
        let done = tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                if let Ok(EngineEvent::Workflow { workflow }) = rx.recv().await
                    && workflow.id == w.id
                    && workflow.status.finished()
                {
                    break workflow;
                }
            }
        })
        .await
        .expect("the workflow did not finish");
        let ids: Vec<String> = serde_json::from_value(done.result.clone().unwrap()).unwrap();
        let [first, next] = [0, 1].map(|i| prepared(&eng.store().get_session(&ids[i]).unwrap()));
        assert_eq!(first.as_deref(), Some("ours"), "the repository's own files");
        assert_eq!(next.is_some(), runs, "{access}");
    }
    eng.close_session(&lead.id).await.unwrap();
}

/// A repository with a bare origin that has its first commit on main
fn repo_with_origin(root: &Path) -> (PathBuf, PathBuf) {
    let (origin, repo) = (root.join("origin.git"), root.join("repo"));
    std::fs::create_dir_all(&repo).unwrap();
    git(root, &["init", "-q", "--bare", "-b", "main", "origin.git"]);
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("a.txt"), "a\n").unwrap();
    git(&repo, &["add", "."]);
    git(&repo, &["commit", "-qm", "first"]);
    git(&repo, &["remote", "add", "origin", &origin.display().to_string()]);
    git(&repo, &["push", "-q", "-u", "origin", "main"]);
    (origin, repo.canonicalize().unwrap())
}

fn refs(origin: &Path) -> String {
    let out = Command::new("git").args(["for-each-ref", "--format=%(refname:short) %(contents:subject)"]).current_dir(origin).output().unwrap();
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[tokio::test]
async fn a_push_asked_for_from_a_phone_is_of_the_branch_it_showed_and_not_mid_turn() {
    let root = tempfile::tempdir().unwrap();
    let (origin, repo) = repo_with_origin(root.path());
    let eng = engine(&root.path().join("state"));
    let s = eng.start_session(StartSession { profile: "mock".into(), repo: repo.clone(), title: "t".into(), ..Default::default() }).await.unwrap();
    git(&repo, &["checkout", "-qb", "other"]);
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "second"]);
    assert!(eng.git_push_shown(&s.id, "main").unwrap_err().to_string().contains("other"));
    assert!(eng.git_sync(&s.id, Some("main")).is_err());
    eng.prompt(&s.id, "hang").await.unwrap();
    assert!(matches!(eng.git_push_shown(&s.id, "other"), Err(CoreError::Busy(_))));
    assert!(matches!(eng.git_sync(&s.id, Some("other")), Err(CoreError::Busy(_))));
    assert_eq!(refs(&origin), "main first\n");
    eng.close_session(&s.id).await.unwrap();
    assert_eq!(eng.git_push_shown(&s.id, "other").unwrap(), "origin/other");
    assert_eq!(refs(&origin), "main first\nother second\n");
}

#[tokio::test]
async fn a_branch_is_pushed_under_its_own_name_only() {
    let root = tempfile::tempdir().unwrap();
    let (origin, repo) = repo_with_origin(root.path());
    let eng = engine(&root.path().join("state"));
    let s = eng.start_session(StartSession { profile: "mock".into(), repo: repo.clone(), title: "t".into(), ..Default::default() }).await.unwrap();
    git(&repo, &["commit", "-q", "--amend", "-m", "rewritten"]);
    git(&repo, &["checkout", "-qb", "+main"]);
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "second"]);
    assert_eq!(eng.git_push(&s.id).unwrap(), "origin/+main");
    assert_eq!(refs(&origin), "+main second\nmain first\n");
}
