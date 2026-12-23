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
command = '{}'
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
    let src = eng.start_session(StartSession { profile: "mock".into(), title: "notes".into(), repo: repo.clone(), worktree: true }).await.unwrap();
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
    let src = eng.start_session(StartSession { profile: "mock".into(), title: "notes".into(), repo: repo.clone(), worktree: true }).await.unwrap();
    let src_wt = PathBuf::from(src.worktree_path.clone().unwrap());
    std::fs::write(src_wt.join("a.txt"), "uncommitted\n").unwrap();
    let rewound = eng.rewind_session(&src.id, &[], None, false).await.unwrap();
    let wt = PathBuf::from(rewound.worktree_path.clone().unwrap());
    assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "uncommitted\n");

    // Files rewind only in a worktree; a folder used directly is shared only while no agent runs there
    let in_place = eng.start_session(StartSession { profile: "mock".into(), title: "here".into(), repo: repo.clone(), worktree: false }).await.unwrap();
    assert!(matches!(eng.rewind_session(&in_place.id, &[], None, true).await, Err(CoreError::RewindNeedsWorktree)));
    assert!(matches!(eng.rewind_session(&in_place.id, &[], None, false).await, Err(CoreError::RewindSharedWorkspace(_))));
    eng.close_session(&in_place.id).await.unwrap();
    let shared = eng.rewind_session(&in_place.id, &[], None, false).await.unwrap();
    assert_eq!(shared.worktree_path, None);
    assert_eq!(shared.repo_path, in_place.repo_path);
}
