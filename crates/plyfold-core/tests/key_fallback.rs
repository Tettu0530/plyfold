//! A profile whose key hits a rate or usage limit hands the session to its fallback, which gets the prompt again

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use plyfold_core::{Engine, EngineEvent, EngineOptions, StartSession};
use plyfold_profile::{Config, MemoryStore};
use plyfold_store::EventKind;
use tokio::sync::broadcast::Receiver;

fn mock_agent() -> PathBuf {
    static PATH: OnceLock<PathBuf> = OnceLock::new();
    PATH.get_or_init(|| {
        let ok = Command::new(env!("CARGO")).args(["build", "-q", "-p", "plyfold-acp", "--bin", "plyfold-mock-agent"]).status().unwrap().success();
        assert!(ok, "failed to build the mock agent");
        let target = std::env::var("CARGO_TARGET_DIR").map(PathBuf::from).unwrap_or_else(|_| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target"));
        real(&target.join(format!("debug/plyfold-mock-agent{}", std::env::consts::EXE_SUFFIX)))
    })
    .clone()
}

fn real(p: &Path) -> PathBuf {
    assert!(p.exists(), "{} is missing", p.display());
    if cfg!(windows) { p.to_path_buf() } else { p.canonicalize().unwrap() }
}

fn tmp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("plyfold-fallback-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    real(&d)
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

#[tokio::test]
async fn a_limited_key_hands_the_session_to_its_fallback() {
    let base = tmp("switch");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let toml = format!(
        r#"
[agents.mock]
command = '{}'
[profiles.first]
agent = "mock"
fallback = "second"
[profiles.first.env]
MOCK_LIMITED = "1"
[profiles.second]
agent = "mock"
fallback = "first"
keys = {{ MOCK_KEY = "keychain" }}
"#,
        mock_agent().display()
    );
    let eng = Engine::open(EngineOptions {
        state_dir: base.join("state"),
        data_dir: None,
        config: Config::from_toml(&toml).unwrap(),
        // The fallback uses a key billed by use (only such a profile can be one)
        secrets: Arc::new(MemoryStore::from([("second/MOCK_KEY", "k")])),
        stall_after: Duration::from_secs(60),
    })
    .unwrap();
    let mut rx = eng.subscribe();
    let s = eng
        .start_session(StartSession { profile: "first".into(), title: "Work".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();

    // A plain answer about limits does not switch
    eng.prompt(&s.id, "hello").await.unwrap();
    turn_ended(&mut rx, &s.id).await;
    assert_eq!(eng.store().get_session(&s.id).unwrap().profile, "first");

    // The first key is limited: the session moves to the second and the prompt is answered there
    eng.prompt(&s.id, "limit me").await.unwrap();
    turn_ended(&mut rx, &s.id).await; // the limited turn
    turn_ended(&mut rx, &s.id).await; // the same prompt, sent again with the second key
    let rec = eng.store().get_session(&s.id).unwrap();
    assert_eq!(rec.profile, "second");
    let events = eng.store().events(&s.id, None, 10_000).unwrap();
    assert!(events.iter().any(|e| e.payload.contains("rate_limit_error")));
    assert!(events.iter().any(|e| e.payload.contains("echo: limit me")), "answered with the second key");
    assert!(events.iter().any(|e| e.payload.contains("first の API キーが利用上限に達した") || e.payload.contains("first's key hit its limit")));
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn daily_limits_skip_an_exhausted_fallback_and_keep_usage_after_deletion() {
    let base = tmp("daily");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    let toml = format!(
        r#"
[agents.mock]
command = '{}'
[profiles.first]
agent = "mock"
fallback = "second"
[profiles.second]
agent = "mock"
fallback = "third"
keys = {{ MOCK_KEY = "keychain" }}
[profiles.third]
agent = "mock"
keys = {{ MOCK_KEY = "keychain" }}
[daily_limits.first]
tokens = 1
[daily_limits.second.cost]
amount = 0.00001
currency = "USD"
[daily_limits.third.cost]
amount = 0.00001
currency = "USD"
"#,
        mock_agent().display()
    );
    let eng = Engine::open(EngineOptions {
        state_dir: base.join("state"),
        data_dir: None,
        config: Config::from_toml(&toml).unwrap(),
        secrets: Arc::new(MemoryStore::from([("second/MOCK_KEY", "k2"), ("third/MOCK_KEY", "k3")])),
        stall_after: Duration::from_secs(60),
    })
    .unwrap();
    let mut rx = eng.subscribe();
    let start = |profile: &str| {
        eng.start_session(StartSession { profile: profile.into(), title: "Work".into(), repo: repo.clone(), worktree: false, ..Default::default() })
    };
    let second = start("second").await.unwrap();
    eng.prompt(&second.id, "first turn on second").await.unwrap();
    turn_ended(&mut rx, &second.id).await;
    eng.delete_session(&second.id, false).await.unwrap();

    let first = start("first").await.unwrap();
    eng.prompt(&first.id, "first turn on first").await.unwrap();
    turn_ended(&mut rx, &first.id).await;
    eng.prompt(&first.id, "send once on third").await.unwrap();
    turn_ended(&mut rx, &first.id).await;
    assert_eq!(eng.store().get_session(&first.id).unwrap().profile, "third");
    assert!(matches!(eng.prompt(&first.id, "must stay unsent").await, Err(plyfold_core::CoreError::DailyLimit(_))));
    let events = eng.store().events(&first.id, None, 10_000).unwrap();
    assert!(events.iter().any(|event| event.payload.contains("echo: send once on third")));
    assert_eq!(events.iter().filter(|event| event.kind == EventKind::FrameOut && event.payload.contains("send once on third")).count(), 1);
    assert!(!events.iter().any(|event| event.payload.contains("must stay unsent")));
    assert!(eng.scheduled_resumes().is_empty());
    eng.close_session(&first.id).await.unwrap();
}

async fn next_resume(rx: &mut Receiver<EngineEvent>, id: &str) -> Option<i64> {
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let EngineEvent::ResumeScheduled { session_id, at } = rx.recv().await.unwrap()
                && session_id == id
            {
                return at;
            }
        }
    })
    .await
    .expect("no resume event")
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

#[tokio::test]
async fn a_limit_with_no_key_to_move_to_waits_and_resumes() {
    let base = tmp("resume");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    // The fallback uses the CLI's own sign-in: moving to it would rotate subscriptions, so the session waits instead
    let toml = format!(
        r#"
[agents.mock]
command = '{}'
[profiles.first]
agent = "mock"
fallback = "login"
[profiles.first.env]
MOCK_LIMITED = "1"
[profiles.login]
agent = "mock"
"#,
        mock_agent().display()
    );
    let eng = Engine::open(EngineOptions {
        state_dir: base.join("state"),
        data_dir: None,
        config: Config::from_toml(&toml).unwrap(),
        secrets: Arc::new(MemoryStore::default()),
        stall_after: Duration::from_secs(60),
    })
    .unwrap();
    let mut rx = eng.subscribe();
    let s = eng
        .start_session(StartSession { profile: "first".into(), title: "Work".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();

    eng.prompt(&s.id, "limit me").await.unwrap();
    let at = next_resume(&mut rx, &s.id).await.expect("a resume is planned");
    assert_eq!(eng.store().get_session(&s.id).unwrap().profile, "first", "not moved to a sign-in profile");
    // The message gives no time, so a guess half an hour ahead
    assert!(at > plyfold_store::now_ms() + 25 * 60_000, "{at}");
    assert_eq!(eng.scheduled_resumes(), vec![(s.id.clone(), at)]);

    // Now: the prompt goes out again, and as the key is still limited, waits again
    assert!(eng.resume_now(&s.id).await);
    assert_eq!(next_resume(&mut rx, &s.id).await, None, "sent");
    assert!(next_resume(&mut rx, &s.id).await.is_some(), "waiting again");
    let sent = prompts_to(&eng, &s.id);
    assert_eq!(sent.len(), 2);
    assert!(sent[1].contains("limit me"), "the stopped instruction goes out again");

    // A prompt from the user replaces the wait
    eng.prompt(&s.id, "hello").await.unwrap();
    assert_eq!(next_resume(&mut rx, &s.id).await, None);
    turn_ended(&mut rx, &s.id).await;
    assert!(eng.scheduled_resumes().is_empty());

    // Turned off: a limit only ends the turn
    eng.set_resume_after_limit(false);
    eng.prompt(&s.id, "limit again").await.unwrap();
    turn_ended(&mut rx, &s.id).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(eng.scheduled_resumes().is_empty());
    eng.close_session(&s.id).await.unwrap();
}
