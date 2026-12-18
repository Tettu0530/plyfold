//! Everyday conversations: no repository, a folder of their own, looking things up allowed, edits declined

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use plyfold_core::{Engine, EngineEvent, EngineOptions};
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
    let d = std::env::temp_dir().join(format!("plyfold-chat-{name}-{}", std::process::id()));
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
async fn a_conversation_auto_allows_safe_ops_and_confirms_commands_and_external_files() {
    let base = tmp("chat");
    let state = base.join("state");
    let eng = engine(&state);
    let mut rx = eng.subscribe();
    let c = eng.start_chat("mock", "Talk").await.unwrap();
    assert!(c.chat);
    assert_eq!(c.worktree_path, None);
    let dir = PathBuf::from(c.repo_path.clone().unwrap());
    assert!(dir.starts_with(&state) && dir.is_dir(), "its own folder under the state directory");
    assert_eq!(eng.approval_mode(&c.id), plyfold_core::ApprovalMode::Ask);

    // Starts in default mode, and raw ACP mode stays locked (the user switches between Ask and Auto instead)
    let info = eng.session_info(&c.id).unwrap();
    assert_eq!(info.option(plyfold_core::Category::Mode).and_then(|o| o.current.as_deref()), Some("default"));
    assert!(matches!(eng.set_by_category(&c.id, plyfold_core::Category::Mode, "plan").await, Err(plyfold_core::CoreError::ModeLocked)));

    // Default Ask mode: even safe requests wait for confirmation; switching to Auto approves them immediately
    eng.prompt(&c.id, "permission parallel reads").await.unwrap();
    let mut pending = Vec::new();
    for _ in 0..2 {
        if let EngineEvent::PermissionRequested { permission_id, .. } =
            wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if session_id == &c.id)).await
        {
            pending.push(permission_id);
        }
    }
    assert_ne!(pending[0], pending[1]);
    eng.set_approval_mode(&c.id, plyfold_core::ApprovalMode::Auto).await.unwrap();
    assert_eq!(eng.approval_mode(&c.id), plyfold_core::ApprovalMode::Auto);
    for _ in 0..2 {
        if let EngineEvent::PermissionResolved { permission_id, option_id, .. } =
            wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionResolved { session_id, .. } if session_id == &c.id)).await
        {
            assert_eq!(option_id.as_deref(), Some("allow"));
            pending.retain(|id| *id != permission_id);
        }
    }
    assert!(pending.is_empty());
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &c.id)).await;

    // Auto mode: fetch, chat-folder read/edit, skills, and Open Artifact MCP tools are auto-allowed
    for (prompt, needle) in [
        ("permission fetch", "fetched the page"),
        ("permission please", "wrote mock-output.txt"),
        ("permission read", "read the notes"),
        ("permission skill", "loaded the skill"),
        ("permission artifact", "created artifact"),
        // The request leaves out the kind and the tool name (Claude Code does): taken from the tool call's announcement
        ("permission fetch bare-request", "fetched the page"),
        ("permission skill bare-request", "loaded the skill"),
    ] {
        let before = eng.store().events(&c.id, None, 100_000).unwrap().len();
        eng.prompt(&c.id, prompt).await.unwrap();
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &c.id)).await;
        let events = eng.store().events(&c.id, None, 100_000).unwrap();
        let turn = &events[before..];
        assert!(turn.iter().any(|e| e.payload.contains(needle)), "{prompt}: missing {needle}");
        assert!(
            !turn.iter().any(|e| e.kind == plyfold_store::EventKind::Status && e.payload == "awaiting_permission"),
            "{prompt}: should auto-allow without prompting"
        );
    }
    assert!(dir.join("mock-output.txt").exists());

    let before = eng.store().events(&c.id, None, 100_000).unwrap().len();
    eng.prompt(&c.id, "permission parallel reads").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &c.id)).await;
    let events = eng.store().events(&c.id, None, 100_000).unwrap();
    let turn = &events[before..];
    assert_eq!(turn.iter().filter(|e| e.payload.contains("read the notes")).count(), 2);
    assert!(!turn.iter().any(|e| e.kind == plyfold_store::EventKind::Status && e.payload == "awaiting_permission"));

    // Commands, files outside the chat/artifact folders, and always-only requests ask the user instead of auto-declining
    for (prompt, allow_opt, needle) in [
        ("permission read with-command", Some("allow"), "read the notes"),
        ("permission read outside", Some("reject"), "permission rejected"),
        ("permission read outside input-path", Some("reject"), "permission rejected"),
        ("permission run-test", Some("allow"), "ran cargo test"),
        ("permission fetch always-only", Some("reject"), "permission rejected"),
    ] {
        let before = eng.store().events(&c.id, None, 100_000).unwrap().len();
        eng.prompt(&c.id, prompt).await.unwrap();
        let pid = match wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if session_id == &c.id)).await {
            EngineEvent::PermissionRequested { permission_id, .. } => permission_id,
            _ => unreachable!(),
        };
        eng.respond_permission(&c.id, &pid, allow_opt).await.unwrap();
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &c.id)).await;
        let events = eng.store().events(&c.id, None, 100_000).unwrap();
        let turn = &events[before..];
        assert!(turn.iter().any(|e| e.payload.contains(needle)), "{prompt}: missing {needle}");
        assert!(
            !turn.iter().any(|e| e.payload.contains("\"selected\"") && e.payload.contains("\"optionId\":\"always\"")),
            "{prompt}: must never auto-select always"
        );
    }

    // Reopening works even if the folder went missing; deleting removes it
    eng.close_session(&c.id).await.unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    eng.reopen_session(&c.id).await.unwrap();
    assert!(dir.is_dir());
    eng.delete_session(&c.id, false).await.unwrap();
    assert!(!dir.exists());
}

/// A conversation has no repository, so there is no Git view to build for it. Without this check, git walked up from
/// the conversation's folder and reported the repository around it (the state directory can sit inside one), which is
/// how the pane's Git button came to work on a conversation
#[tokio::test]
async fn a_conversation_has_no_git_view() {
    let base = tmp("chat-git");
    // A repository around the whole state directory, as a user's home may be one
    for args in
        [vec!["init", "-q", "-b", "main"], vec!["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]]
    {
        assert!(Command::new("git").args(&args).current_dir(&base).status().unwrap().success());
    }
    let state = base.join("state");
    let eng = engine(&state);
    let c = eng.start_chat("mock", "Talk").await.unwrap();
    assert!(matches!(eng.diff(&c.id), Err(plyfold_core::CoreError::NoWorkspace(_))));
    assert!(matches!(eng.git_info(&c.id), Err(plyfold_core::CoreError::NoWorkspace(_))));
    assert!(matches!(eng.worktree_status(&c.id), Err(plyfold_core::CoreError::NoWorkspace(_))));
}
