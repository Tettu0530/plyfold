//! Resetting a session's context: the same session and folder, a new conversation of the agent

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use plyfold_core::{CONTEXT_RESET, Engine, EngineEvent, EngineOptions, StartSession};
use plyfold_profile::{Config, MemoryStore};
use plyfold_store::{EventKind, HistoryCursor, SessionStatus};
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
    let d = std::env::temp_dir().join(format!("plyfold-reset-{name}-{}", std::process::id()));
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
command = '{}'
[profiles.other]
agent = "mock"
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

async fn turn_ended(rx: &mut Receiver<EngineEvent>, id: &str) {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let EngineEvent::TurnEnded { session_id, .. } = rx.recv().await.unwrap()
                && session_id == id
            {
                return;
            }
        }
    })
    .await
    .expect("the turn did not end");
}

fn prompts_to(eng: &Engine, id: &str) -> Vec<String> {
    eng.store()
        .events(id, None, 100_000)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == EventKind::FrameOut && e.payload.contains("\"session/prompt\""))
        .map(|e| e.payload)
        .collect()
}

async fn session(eng: &Engine, base: &Path) -> plyfold_store::SessionRecord {
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    std::fs::write(repo.join("a.txt"), "one\n").unwrap();
    git(&repo, &["add", "a.txt"]);
    git(&repo, &["commit", "-qm", "init"]);
    eng.start_session(StartSession { profile: "mock".into(), title: "Work".into(), repo, worktree: true, ..Default::default() }).await.unwrap()
}

#[tokio::test]
async fn a_reset_starts_a_new_conversation_in_the_same_session() {
    let base = tmp("plain");
    let eng = engine(&base.join("state"));
    let mut rx = eng.subscribe();
    let s = session(&eng, &base).await;
    eng.prompt(&s.id, "before the reset").await.unwrap();
    turn_ended(&mut rx, &s.id).await;
    let old = eng.store().get_session(&s.id).unwrap();

    let new = eng.reset_context(&s.id, None).await.unwrap();
    assert_eq!((&new.id, &new.worktree_path, &new.branch, &new.title), (&old.id, &old.worktree_path, &old.branch, &old.title));
    assert_ne!(new.acp_session_id, old.acp_session_id);
    assert_eq!(new.status, SessionStatus::Idle);
    assert!(eng.store().dismissed_conversations().unwrap().contains(&old.acp_session_id.unwrap()));

    eng.prompt(&s.id, "after the reset").await.unwrap();
    turn_ended(&mut rx, &s.id).await;
    // Everything is still in the log, and the current context starts at the note
    let sent = prompts_to(&eng, &s.id);
    assert_eq!(sent.len(), 2);
    assert!(!sent[1].contains("before the reset"));
    let start = eng.store().context_from(&s.id).unwrap().unwrap();
    let page = eng.store().history_page(&s.id, Some(HistoryCursor { after: start - 1, replaying: false }), usize::MAX).unwrap();
    assert_eq!(page.events[0].payload, CONTEXT_RESET);
    assert!(!page.events.iter().any(|e| e.payload.contains("before the reset")));
    assert!(page.events.iter().any(|e| e.payload.contains("after the reset")));

    // A fork copies the conversation its agent knows
    let fork = eng.fork_session(&s.id, true).await.unwrap();
    let copied = eng.store().events(&fork.id, None, 100_000).unwrap();
    assert!(copied.iter().any(|e| e.payload.contains("after the reset")) && !copied.iter().any(|e| e.payload.contains("before the reset")));
}

#[tokio::test]
async fn a_handoff_note_goes_out_once_with_the_next_prompt() {
    let base = tmp("note");
    let eng = engine(&base.join("state"));
    let mut rx = eng.subscribe();
    let s = session(&eng, &base).await;
    eng.prompt(&s.id, "hello").await.unwrap();
    turn_ended(&mut rx, &s.id).await;

    // The mock answers with the request itself
    let note = eng.write_handoff(&s.id).await.unwrap();
    turn_ended(&mut rx, &s.id).await;
    assert!(note.contains("echo: "), "{note}");
    eng.reset_context(&s.id, Some("Goal: ship it")).await.unwrap();
    let start = eng.store().context_from(&s.id).unwrap().unwrap();
    assert_eq!(eng.store().event(start).unwrap().unwrap().payload, format!("{CONTEXT_RESET}\nGoal: ship it"));

    for text in ["go on", "and then"] {
        eng.prompt(&s.id, text).await.unwrap();
        turn_ended(&mut rx, &s.id).await;
    }
    let sent = prompts_to(&eng, &s.id);
    let (first, second) = (&sent[sent.len() - 2], &sent[sent.len() - 1]);
    assert!(first.contains("Goal: ship it") && first.contains("go on"));
    assert!(!second.contains("Goal: ship it") && second.contains("and then"));
}
