//! Rewinding a session to one of its messages: a new session, its files back to before that turn when asked, and the
//! conversation so far carried in its first prompt

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use plyfold_core::rewind::{REWIND_CONTEXT_TAG, RewindTurn};
use plyfold_core::{CoreError, Engine, EngineEvent, EngineOptions, StartSession, Status};
use plyfold_profile::{Config, MemoryStore};
use plyfold_store::EventKind;
use tokio::sync::broadcast::Receiver;

fn mock_agent() -> PathBuf {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        let ok = Command::new(env!("CARGO")).args(["build", "-q", "-p", "plyfold-acp", "--bin", "plyfold-mock-agent"]).status().unwrap().success();
        assert!(ok, "failed to build the mock agent");
        let target = std::env::var("CARGO_TARGET_DIR").map(PathBuf::from).unwrap_or_else(|_| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target"));
        let exe = target.join(format!("debug/plyfold-mock-agent{}", std::env::consts::EXE_SUFFIX));
        real(&exe)
    })
    .clone()
}

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("plyfold-rewind-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    real(&d)
}

fn real(p: &Path) -> PathBuf {
    assert!(p.exists(), "{} is missing", p.display());
    if cfg!(windows) { p.to_path_buf() } else { p.canonicalize().unwrap() }
}

fn git(dir: &Path, args: &[&str]) {
    let ok = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).status().unwrap().success();
    assert!(ok, "git {args:?}");
}

fn engine(state: &Path) -> Engine {
    let toml = format!(
        r#"
[agents.mock]
command = '{0}'

[agents.other]
command = '{0}'
"#,
        mock_agent().display()
    );
    Engine::open(EngineOptions {
        state_dir: state.to_path_buf(),
        data_dir: None,
        config: Config::from_toml(&toml).unwrap(),
        secrets: Arc::new(MemoryStore::default()),
        stall_after: Duration::from_secs(60),
    })
    .unwrap()
}

async fn wait_for<F: Fn(&EngineEvent) -> bool>(rx: &mut Receiver<EngineEvent>, f: F) -> EngineEvent {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let e = rx.recv().await.unwrap();
            if f(&e) {
                return e;
            }
        }
    })
    .await
    .expect("no event arrived")
}

fn repo(base: &Path) -> PathBuf {
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    // Files come back from git byte for byte on every platform (Windows runners convert to CRLF by default)
    git(&repo, &["config", "core.autocrlf", "false"]);
    std::fs::write(repo.join("a.txt"), "one\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-qm", "init"]);
    repo
}

#[tokio::test]
async fn rewinding_with_files_starts_a_session_on_the_folder_before_that_turn() {
    let base = tmp("files");
    let repo = repo(&base);
    let eng = engine(&base.join("state"));
    let mut rx = eng.subscribe();
    let src = eng
        .start_session(StartSession { profile: "mock".into(), title: "notes".into(), repo: repo.clone(), worktree: true, ..Default::default() })
        .await
        .unwrap();
    let src_wt = PathBuf::from(src.worktree_path.clone().unwrap());

    // The folder before a turn, then the turn's edits
    std::fs::write(src_wt.join("a.txt"), "before\n").unwrap();
    let before = plyfold_worktree::turns::tree(&src_wt).unwrap();
    eng.prompt(&src.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { status: Status::Idle, .. })).await;
    std::fs::write(src_wt.join("a.txt"), "after\n").unwrap();
    std::fs::write(src_wt.join("new.txt"), "x\n").unwrap();

    let turns = [RewindTurn { user: "earlier question".into(), agent: "earlier answer".into() }];
    let rewound = eng.rewind_session(&src.id, &turns, Some(&before), true).await.unwrap();
    assert_ne!(rewound.id, src.id);
    assert_eq!(rewound.rewound_from.as_deref(), Some(src.id.as_str()));
    let wt = PathBuf::from(rewound.worktree_path.clone().unwrap());
    assert_ne!(Some(wt.display().to_string()), src.worktree_path);
    assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "before\n");
    assert!(!wt.join("new.txt").exists());
    // The source is left as it was
    assert_eq!(std::fs::read_to_string(src_wt.join("a.txt")).unwrap(), "after\n");
    assert!(src_wt.join("new.txt").exists());
    assert!(eng.store().get_session(&src.id).unwrap().rewound_from.is_none());

    // The first prompt carries the conversation so far ahead of the person's message, once
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { session_id, status: Status::Idle } if *session_id == rewound.id)).await;
    eng.prompt(&rewound.id, "try again").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if *session_id == rewound.id)).await;
    let prompts: Vec<_> = eng
        .store()
        .events(&rewound.id, None, 10_000)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == EventKind::FrameOut && e.payload.contains("\"session/prompt\""))
        .map(|e| e.payload)
        .collect();
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].contains(REWIND_CONTEXT_TAG) && prompts[0].contains("earlier answer") && prompts[0].contains("try again"));
    assert_eq!(eng.store().rewind_context(&rewound.id).unwrap(), None);
}

#[tokio::test]
async fn rewinding_without_files_keeps_the_folder_as_it_is_now() {
    let base = tmp("conversation");
    let repo = repo(&base);
    let eng = engine(&base.join("state"));
    let src = eng
        .start_session(StartSession { profile: "mock".into(), title: "notes".into(), repo: repo.clone(), worktree: true, ..Default::default() })
        .await
        .unwrap();
    let src_wt = PathBuf::from(src.worktree_path.clone().unwrap());
    std::fs::write(src_wt.join("a.txt"), "uncommitted\n").unwrap();
    let rewound = eng.rewind_session(&src.id, &[], None, false).await.unwrap();
    let wt = PathBuf::from(rewound.worktree_path.clone().unwrap());
    assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "uncommitted\n");

    // Files rewind only in a worktree; a folder used directly is shared only while no agent runs there
    let in_place = eng
        .start_session(StartSession { profile: "mock".into(), title: "here".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    assert!(matches!(eng.rewind_session(&in_place.id, &[], None, true).await, Err(CoreError::RewindNeedsWorktree)));
    assert!(matches!(eng.rewind_session(&in_place.id, &[], None, false).await, Err(CoreError::RewindSharedWorkspace(_))));
    eng.close_session(&in_place.id).await.unwrap();
    let shared = eng.rewind_session(&in_place.id, &[], None, false).await.unwrap();
    assert_eq!(shared.worktree_path, None);
    assert_eq!(shared.repo_path, in_place.repo_path);
}

#[tokio::test]
async fn forking_at_a_reply_starts_a_worktree_on_the_folder_after_that_turn_on_any_profile() {
    let base = tmp("fork");
    let repo = repo(&base);
    let eng = engine(&base.join("state"));
    let mut rx = eng.subscribe();
    let src = eng
        .start_session(StartSession { profile: "mock".into(), title: "notes".into(), repo: repo.clone(), worktree: true, ..Default::default() })
        .await
        .unwrap();
    let src_wt = PathBuf::from(src.worktree_path.clone().unwrap());

    // The folder after the reply's turn, then later edits the fork should not see
    std::fs::write(src_wt.join("a.txt"), "after the reply\n").unwrap();
    let after = plyfold_worktree::turns::tree(&src_wt).unwrap();
    std::fs::write(src_wt.join("a.txt"), "later\n").unwrap();
    std::fs::write(src_wt.join("later.txt"), "x\n").unwrap();

    let turns = [RewindTurn { user: "question".into(), agent: "the reply".into() }];
    let fork = eng.fork_session_at(&src.id, &turns, Some(&after), None).await.unwrap();
    assert_eq!(fork.forked_from.as_deref(), Some(src.id.as_str()));
    assert_eq!(fork.rewound_from, None);
    assert_eq!(fork.profile, "mock");
    let wt = PathBuf::from(fork.worktree_path.clone().unwrap());
    assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "after the reply\n");
    assert!(!wt.join("later.txt").exists());
    assert_eq!(std::fs::read_to_string(src_wt.join("a.txt")).unwrap(), "later\n");
    assert!(eng.store().rewind_context(&fork.id).unwrap().is_some_and(|c| c.contains(REWIND_CONTEXT_TAG) && c.contains("the reply")));

    // Another profile runs its own agent from the same point, in a worktree of its own
    let other = eng.fork_session_at(&src.id, &turns, Some(&after), Some("other")).await.unwrap();
    assert_eq!(other.profile, "other");
    assert_eq!(other.forked_from.as_deref(), Some(src.id.as_str()));
    assert_ne!(other.worktree_path, fork.worktree_path);
    assert_eq!(std::fs::read_to_string(PathBuf::from(other.worktree_path.clone().unwrap()).join("a.txt")).unwrap(), "after the reply\n");
    assert!(eng.fork_session_at(&src.id, &turns, None, Some("missing")).await.is_err());

    // A session working in a folder directly forks into a worktree too, holding the folder as it is now
    let in_place = eng
        .start_session(StartSession { profile: "mock".into(), title: "here".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    std::fs::write(repo.join("a.txt"), "in place\n").unwrap();
    let from_folder = eng.fork_session_at(&in_place.id, &[], None, None).await.unwrap();
    let folder_wt = PathBuf::from(from_folder.worktree_path.clone().unwrap());
    assert_ne!(folder_wt, repo);
    assert_eq!(std::fs::read_to_string(folder_wt.join("a.txt")).unwrap(), "in place\n");
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { session_id, status: Status::Idle } if *session_id == from_folder.id)).await;
}
