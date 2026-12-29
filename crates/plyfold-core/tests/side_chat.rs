//! Side chats: a read-only fork beside a session, opened even while it works, deleted when closed

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use plyfold_core::{Category, CoreError, Engine, EngineEvent, EngineOptions, StartSession, Status};
use plyfold_profile::{Config, MemoryStore};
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
    let d = std::env::temp_dir().join(format!("plyfold-side-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    real(&d)
}

/// The path with symlinks resolved on macOS (/var → /private/var); Windows paths are used as they are, since
/// canonicalizing there adds a \\?\ prefix that git and the agents don't expect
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
# A literal string, so Windows backslashes stay as they are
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
    // Generous: Windows runners are slow to start git, which each turn does twice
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

#[tokio::test]
async fn side_chat_reads_beside_a_working_session_and_leaves_no_trace() {
    let base = tmp("side");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("a.txt"), "one\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-qm", "init"]);

    let eng = engine(&base.join("state"));
    let mut rx = eng.subscribe();
    let main = eng
        .start_session(StartSession { profile: "mock".into(), title: "main".into(), repo: repo.clone(), worktree: true, ..Default::default() })
        .await
        .unwrap();
    eng.prompt(&main.id, "hello main").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { status: Status::Idle, .. })).await;

    // Opened while the main session is in a turn, in the same worktree
    eng.prompt(&main.id, "hang").await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let side = eng.open_side_chat(&main.id).await.unwrap();
    assert_eq!(side.side_of.as_deref(), Some(main.id.as_str()));
    assert_eq!(side.worktree_path, main.worktree_path);
    assert_ne!(side.acp_session_id, main.acp_session_id);
    let info = eng.session_info(&side.id).unwrap();
    assert_eq!(info.option(Category::Mode).and_then(|o| o.current.as_deref()), Some("plan"), "a read-only mode is chosen");
    assert!(matches!(eng.set_by_category(&side.id, Category::Mode, "auto").await, Err(CoreError::ModeLocked)), "side chat mode stays locked");
    // Agents that take a list of tools to leave out (Claude Code) are asked to leave out the edit tools
    let fork = eng.store().events(&side.id, None, 10_000).unwrap().into_iter().find(|e| e.payload.contains("\"session/fork\"")).expect("fork request");
    let fork: serde_json::Value = serde_json::from_str(&fork.payload).unwrap();
    let left_out = &fork["params"]["_meta"]["claudeCode"]["options"]["disallowedTools"];
    assert!(["Edit", "Write", "MultiEdit", "NotebookEdit"].iter().all(|t| left_out.as_array().unwrap().iter().any(|v| v == t)));
    assert!(matches!(eng.open_side_chat(&side.id).await, Err(CoreError::NoConversation(_))), "no side chat of a side chat");

    // Workspace edits are always declined without asking; the main conversation does not see the side question
    eng.prompt(&side.id, "permission please").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &side.id)).await;
    let wt = PathBuf::from(side.worktree_path.clone().unwrap());
    assert!(!wt.join("mock-output.txt").exists(), "the side chat must not write");
    let side_events = eng.store().events(&side.id, None, 10_000).unwrap();
    assert!(side_events.iter().any(|e| e.payload.contains("permission rejected")));
    assert!(side_events.iter().any(|e| e.payload.contains("サイドチャットでは作業フォルダーのファイルを変更しないため")));
    assert!(!eng.store().events(&main.id, None, 10_000).unwrap().iter().any(|e| e.payload.contains("permission please")));

    // A queued command still needs confirmation when switching to Auto.
    assert_eq!(eng.approval_mode(&side.id), plyfold_core::ApprovalMode::Ask);
    eng.prompt(&side.id, "permission git-status").await.unwrap();
    let event = wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if session_id == &side.id)).await;
    let EngineEvent::PermissionRequested { permission_id, .. } = event else { unreachable!() };
    eng.set_approval_mode(&side.id, plyfold_core::ApprovalMode::Auto).await.unwrap();
    assert_eq!(eng.approval_mode(&side.id), plyfold_core::ApprovalMode::Auto);
    eng.respond_permission(&side.id, &permission_id, Some("reject")).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &side.id)).await;
    assert!(!eng.store().events(&side.id, None, 10_000).unwrap().iter().any(|e| e.payload.contains("ran git status")));

    // Auto mode still allows file reads, fetches, and Open Artifact tools.
    for (prompt, needle) in [("permission read", "read the notes"), ("permission fetch", "fetched the page"), ("permission artifact", "created artifact")] {
        let before = eng.store().events(&side.id, None, 100_000).unwrap().len();
        eng.prompt(&side.id, prompt).await.unwrap();
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &side.id)).await;
        let events = eng.store().events(&side.id, None, 100_000).unwrap();
        let turn = &events[before..];
        assert!(turn.iter().any(|e| e.payload.contains(needle)), "{prompt}: missing {needle}");
        assert!(
            !turn.iter().any(|e| e.kind == plyfold_store::EventKind::Status && e.payload == "awaiting_permission"),
            "{prompt}: should auto-allow in side chat Auto mode"
        );
    }

    // All new commands still ask for confirmation in Auto, including read-only commands.
    for (prompt, output) in [("permission git-status", "ran git status"), ("permission run-test", "ran cargo test")] {
        eng.prompt(&side.id, prompt).await.unwrap();
        let event = wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if session_id == &side.id)).await;
        let EngineEvent::PermissionRequested { permission_id, .. } = event else { unreachable!() };
        eng.respond_permission(&side.id, &permission_id, Some("allow")).await.unwrap();
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &side.id)).await;
        assert!(eng.store().events(&side.id, None, 100_000).unwrap().iter().any(|e| e.payload.contains(output)));
    }

    // A read-only side chat does not block discarding the main worktree's changes
    eng.cancel(&main.id).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &main.id)).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { session_id, status: Status::Idle } if session_id == &main.id)).await;
    eng.discard(&main.id).unwrap();

    // Closing deletes it, and its conversation is not offered as a CLI conversation
    let side_acp = side.acp_session_id.clone().unwrap();
    eng.close_side_chat(&side.id).await.unwrap();
    assert!(eng.store().get_session(&side.id).is_err());
    assert!(eng.store().dismissed_conversations().unwrap().contains(&side_acp));
    assert!(matches!(eng.close_side_chat(&main.id).await, Err(CoreError::NoConversation(_))), "only side chats close this way");

    // Deleting the main session takes its side chats with it
    let side2 = eng.open_side_chat(&main.id).await.unwrap();
    eng.delete_session(&main.id, true).await.unwrap();
    assert!(eng.store().get_session(&side2.id).is_err());
    assert!(!wt.exists());
}

#[tokio::test]
async fn side_chats_survive_app_restart() {
    let base = tmp("restart");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("a.txt"), "one\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-qm", "init"]);

    let side = {
        let eng = engine(&base.join("state"));
        let mut rx = eng.subscribe();
        let main = eng
            .start_session(StartSession { profile: "mock".into(), title: "main".into(), repo: repo.clone(), worktree: false, ..Default::default() })
            .await
            .unwrap();
        eng.prompt(&main.id, "hello").await.unwrap();
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
        let side = eng.open_side_chat(&main.id).await.unwrap();
        eng.close_session(&side.id).await.unwrap();
        eng.close_session(&main.id).await.unwrap();
        side
    };
    let eng = engine(&base.join("state"));
    let saved = eng.store().get_session(&side.id).unwrap();
    assert_eq!(saved.status, Status::Closed);
    assert_eq!(saved.side_of, side.side_of);
    assert!(!eng.store().dismissed_conversations().unwrap().contains(side.acp_session_id.as_ref().unwrap()));
    assert_eq!(eng.store().list_sessions().unwrap().len(), 2);
    let mut rx = eng.subscribe();
    eng.reopen_session(&side.id).await.unwrap();
    eng.prompt(&side.id, "permission please").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &side.id)).await;
    assert!(eng.store().events(&side.id, None, 10_000).unwrap().iter().any(|e| e.payload.contains("permission rejected")));
    eng.close_side_chat(&side.id).await.unwrap();
    assert!(eng.store().get_session(&side.id).is_err());
}

#[tokio::test]
async fn a_copy_does_not_start_working_before_its_first_prompt() {
    let base = tmp("side-wakes");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("a.txt"), "one\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-qm", "init"]);

    let eng = engine(&base.join("state"));
    let mut rx = eng.subscribe();
    let main = eng
        .start_session(StartSession { profile: "mock".into(), title: "main".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    eng.prompt(&main.id, "wake the copy").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { status: Status::Idle, .. })).await;

    let side = eng.open_side_chat(&main.id).await.unwrap();
    let mut rx = eng.subscribe();
    // The agent starts a turn in the copy, is told to stop, and ends it
    let log = || eng.store().events(&side.id, None, 10_000).unwrap();
    let has = |text: &str| log().iter().any(|e| e.payload.contains(text));
    for _ in 0..500 {
        if has("\"stopped\"") && log().last().is_some_and(|e| e.payload == plyfold_core::REPLAY_END) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(has("autonomous-turn-copy"), "the agent started a turn by itself");
    assert!(has("session/cancel"), "it was told to stop");
    assert!(has("\"stopped\""), "it stopped");
    // Nothing of it reached the window, and the saved history marks it as not to be shown
    while let Ok(e) = rx.try_recv() {
        assert!(!matches!(&e, EngineEvent::Status { status: Status::Working, .. }), "not shown as working");
        assert!(!matches!(&e, EngineEvent::Update { update, .. } if update.to_string().contains("nobody asked")), "its text is not shown");
    }
    assert_eq!(log().last().unwrap().payload, plyfold_core::REPLAY_END);
    assert_eq!(eng.store().get_session(&side.id).unwrap().status, Status::Idle);

    // The first prompt works as usual
    eng.prompt(&side.id, "a question").await.unwrap();
    let ended = wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    assert!(matches!(ended, EngineEvent::TurnEnded { stop_reason: Some(ref r), error: None, .. } if r == "end_turn"));
    eng.close_side_chat(&side.id).await.unwrap();
    eng.close_session(&main.id).await.unwrap();
}
