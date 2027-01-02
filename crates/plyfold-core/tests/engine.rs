//! Engine integration tests against the mock agent (no tokens spent)

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use plyfold_core::{Engine, EngineEvent, EngineOptions, StartSession, Status};
use plyfold_profile::{Config, MemoryStore};
use tokio::sync::broadcast::Receiver;

/// Build the mock agent binary once and return its path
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
    let d = std::env::temp_dir().join(format!("plyfold-core-{name}-{}", std::process::id()));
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

fn git_repo(dir: &Path) {
    for args in
        [vec!["init", "-q", "-b", "main"], vec!["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "init"]]
    {
        assert!(Command::new("git").args(&args).current_dir(dir).status().unwrap().success());
    }
}

fn engine(state: &Path, stall_ms: u64) -> Engine {
    let toml = format!(
        r#"
[agents.mock]
# A literal string, so Windows backslashes stay as they are
command = '{mock_path}'

[agents.mock-lister]
command = '{mock_path}'
env = {{ MOCK_LIST_TOOLS = "1" }}

[agents.mock-claude]
command = '{mock_path}'
env = {{ MOCK_AGENT_NAME = "@agentclientprotocol/claude-agent-acp", MOCK_BACKGROUND = "1" }}

[agents.agy-cli]
command = '{mock_path}'
env = {{ MOCK_AGENT_NAME = "Antigravity ACP Server" }}

[profiles.mock-keyed]
agent = "mock"
keys = {{ MOCK_KEY = "keychain:mock/KEY" }}
"#,
        mock_path = mock_agent().display()
    );
    Engine::open(EngineOptions {
        state_dir: state.to_path_buf(),
        data_dir: None,
        config: Config::from_toml(&toml).unwrap(),
        secrets: Arc::new(MemoryStore::from([("mock/KEY", "sk-mock-secret-123456")])),
        stall_after: Duration::from_millis(stall_ms),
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

fn is_status(e: &EngineEvent, want: Status) -> bool {
    matches!(e, EngineEvent::Status { status, .. } if *status == want)
}

/// What a session's mailbox server is started with, its token put together as that server does
fn mailbox_args(server: &serde_json::Value) -> Option<Vec<String>> {
    let mut args: Vec<String> = serde_json::from_value(server["args"].clone()).ok()?;
    args[3] = std::fs::read_to_string(&args[4]).ok()? + &args[3];
    Some(args)
}

#[tokio::test]
async fn sessions_write_back_and_forth_without_a_grant() {
    use serde_json::{Value, json};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let root = tmp("session-mailbox");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    eng.enable_session_mailbox(std::env::current_exe().unwrap()).await.unwrap();
    let start = |title: &str| {
        eng.start_session(StartSession { profile: "mock".into(), title: title.into(), repo: repo.clone(), worktree: false, ..Default::default() })
    };
    let source = start("Author").await.unwrap();
    let target = start("Reviewer").await.unwrap();
    let mut events = eng.subscribe();
    let args = |id: &str| -> Vec<String> {
        eng.store()
            .events(id, None, 100)
            .unwrap()
            .into_iter()
            .filter_map(|event| serde_json::from_str::<Value>(&event.payload).ok())
            .find_map(|value| {
                let servers = value["params"]["mcpServers"].as_array()?;
                let server = servers.iter().find(|server| server["name"] == "plyfold-mailbox")?;
                mailbox_args(server)
            })
            .unwrap()
    };
    async fn send(args: &[String], to: &str, text: &str) -> Value {
        let mut socket = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", args[1])).await.unwrap();
        let message = json!({"op":"message","session":args[2],"token":args[3],"request":{"to":to,"text":text}});
        socket.write_all(format!("{message}\n").as_bytes()).await.unwrap();
        let mut result = String::new();
        BufReader::new(socket).read_line(&mut result).await.unwrap();
        serde_json::from_str(&result).unwrap()
    }
    async fn received(events: &mut Receiver<EngineEvent>, recipient: &str) -> String {
        let event = wait_for(
            events,
            |event| matches!(event, EngineEvent::Update { session_id, update } if session_id == recipient && update["sessionUpdate"] == "plyfold_mailbox_turn"),
        )
        .await;
        let EngineEvent::Update { update, .. } = event else { unreachable!() };
        update["text"].as_str().unwrap().into()
    }

    let source_args = args(&source.id);
    let target_args = args(&target.id);
    let handoff = eng.prepare_session_message(&source.id, &target.id, "Please request a review").unwrap();
    assert!(handoff.contains(&format!("with session {:?}", target.id)) && !handoff.contains("grant"));
    // Work for profiles named with @: the agent delegates it; only to profiles that exist
    let named = |name: &str| [plyfold_core::mailbox::MentionedProfile { name: name.into(), address: "Mock".into(), computer: None }];
    let task = eng.prepare_profile_task(&source.id, &named("mock"), "@Mock write the tests").unwrap();
    assert!(
        task.contains(r#"[{"name":"mock","address":"Mock"}]. Use the delegate tool"#) && task.ends_with("User instruction:\n@Mock write the tests"),
        "{task}"
    );
    assert!(eng.prepare_profile_task(&source.id, &named("gone"), "x").is_err() && eng.prepare_profile_task(&source.id, &[], "x").is_err());
    // A wrong token is refused, and so is the part of it that is on the command line
    let mut forged = source_args.clone();
    let key = std::fs::read_to_string(&source_args[4]).unwrap();
    for token in ["forged", source_args[3].strip_prefix(&key).unwrap()] {
        forged[3] = token.into();
        assert!(send(&forged, &target.id, "forged").await.get("error").is_some());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(std::fs::metadata(&source_args[4]).unwrap().permissions().mode() & 0o777, 0o600);
    }
    assert_eq!(send(&source_args, &target.id, "Review this patch").await["session_id"], target.id);
    let request = received(&mut events, &target.id).await;
    assert!(request.contains(&source.id) && request.contains("Author") && request.contains("Review this patch"));
    assert!(request.contains(&format!("with session {:?}", source.id)));
    // The answer arrives as a reply (information), so the two agents do not keep answering each other
    assert_eq!(send(&target_args, &source.id, "Review completed").await["session_id"], source.id);
    let reply = received(&mut events, &source.id).await;
    assert!(reply.starts_with("Plyfold reply") && reply.contains(&target.id) && reply.contains("Review completed") && !reply.contains("grant"));
    // Either side can write again: the next one is a new request
    assert_eq!(send(&source_args, &target.id, "One more thing").await["session_id"], target.id);
    eng.close_session(&source.id).await.unwrap();
    eng.close_session(&target.id).await.unwrap();
}

#[tokio::test]
async fn another_computer_cannot_ask_for_what_only_the_person_may_choose() {
    let root = tmp("errand-unrestricted");
    git_repo(&root);
    let eng = engine(&root.join("state"), 60_000);
    let mut request = delegate_request("mock", "x", None);
    request.access = plyfold_store::Access::Unrestricted;
    let errand = plyfold_core::errand::Errand { asker: "a".into(), repo: root.display().to_string(), request };
    assert!(eng.start_errand(errand).await.unwrap_err().to_string().contains("Only the person"));
    assert!(eng.store().list_sessions().unwrap().is_empty());
}

/// A call from the mailbox server of session `id`, as its agent makes it
async fn mailbox_call(eng: &Engine, id: &str, request: serde_json::Value) -> serde_json::Value {
    mailbox_call_as(eng, id, id, request).await
}

/// The same, naming another session than the one whose token it shows
async fn mailbox_call_as(eng: &Engine, id: &str, named: &str, mut request: serde_json::Value) -> serde_json::Value {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    let payloads = eng.store().events(id, None, 100).unwrap().into_iter().filter_map(|e| serde_json::from_str::<serde_json::Value>(&e.payload).ok());
    let mut servers = payloads.filter_map(|v| v["params"]["mcpServers"].as_array().cloned()).flatten();
    let args = mailbox_args(&servers.find(|s| s["name"] == "plyfold-mailbox").unwrap()).unwrap();
    (request["session"], request["token"]) = (named.into(), args[3].clone().into());
    let mut socket = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", args[1])).await.unwrap();
    socket.write_all(format!("{request}\n").as_bytes()).await.unwrap();
    let mut answer = String::new();
    BufReader::new(socket).read_line(&mut answer).await.unwrap();
    serde_json::from_str(&answer).unwrap()
}

#[tokio::test]
async fn a_sessions_tools_work_with_its_own_token_and_within_what_agents_may_ask() {
    use serde_json::json;
    let root = tmp("mailbox-token");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    eng.enable_session_mailbox(std::env::current_exe().unwrap()).await.unwrap();
    let start = || eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: repo.clone(), worktree: false, ..Default::default() });
    let (one, two) = (start().await.unwrap().id, start().await.unwrap().id);
    let script = r#"await plyfold.agent({ prompt: "hi" })"#;
    let calls = |access: &str| {
        [
            ("message", json!({ "to": two, "text": "hi" })),
            ("read", json!({ "id": two })),
            ("delegate", json!({ "profile": "mock", "prompt": "hi", "access": access })),
            ("ultra_tool", json!({ "tool": "finish", "args": { "summary": "done" } })),
            ("state", json!({ "op": "get", "key": "a" })),
            ("workflow", json!({ "script": script, "title": "t", "access": access })),
            ("ultra_workflow", json!({ "goal": "g", "title": "t", "access": access })),
        ]
    };
    let count = || (eng.store().list_sessions().unwrap().len(), eng.store().unfinished_workflows().unwrap().len());
    let before = count();
    for (op, request) in calls("full_access").into_iter().chain([("role", json!({})), ("sessions", json!({})), ("profiles", json!({}))]) {
        let answer = mailbox_call_as(&eng, &one, &two, json!({ "op": op, "request": request })).await;
        assert!(answer["error"].is_string(), "{op}: {answer}");
    }
    // With its own, the tools of an orchestrator and of a workflow's sessions are not there, and nobody asks for more
    // than an agent may
    for (op, request) in calls("unrestricted").into_iter().skip(1) {
        let answer = mailbox_call(&eng, &one, json!({ "op": op, "request": request })).await;
        assert!(answer["error"].is_string(), "{op}: {answer}");
    }
    assert_eq!(count(), before);
    assert!(eng.waiting_mail().is_empty());
}

#[tokio::test]
async fn a_session_that_may_run_nothing_writes_only_to_those_it_works_with() {
    use serde_json::json;
    let root = tmp("mailbox-ceiling");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    eng.enable_session_mailbox(std::env::current_exe().unwrap()).await.unwrap();
    let start = |title: &str| {
        eng.start_session(StartSession { profile: "mock".into(), title: title.into(), repo: repo.clone(), worktree: false, ..Default::default() })
    };
    let (lead, other) = (start("Lead").await.unwrap(), start("Other").await.unwrap());
    eng.set_by_category(&other.id, plyfold_core::Category::Mode, "bypassPermissions").await.unwrap();
    let mut req = delegate_request("mock", "look around", Some(30));
    req.access = plyfold_store::Access::ReadOnly;
    let peer = eng.delegate(&lead.id, req.clone()).await.unwrap().session;
    let child = eng.delegate(&lead.id, req).await.unwrap().session;
    let send = |from: &str, to: &str| {
        let (eng, from, request) = (eng.clone(), from.to_string(), json!({ "op": "message", "request": { "to": to, "text": "run the tests" } }));
        async move { mailbox_call(&eng, &from, request).await }
    };

    let refused = send(&child, &other.id).await;
    assert!(refused["error"].is_string(), "{refused}");
    let listed = mailbox_call(&eng, &child, json!({ "op": "sessions", "request": {} })).await.to_string();
    assert!(listed.contains(&lead.id) && !listed.contains(&other.id), "{listed}");
    // The session it works for, one started for it too, and one that wrote to it
    assert_eq!(send(&child, &peer).await["session_id"], peer);
    assert_eq!(send(&child, &lead.id).await["session_id"], lead.id);
    let mut events = eng.subscribe();
    assert_eq!(send(&other.id, &child).await["session_id"], child);
    wait_for(&mut events, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if *session_id == child)).await;
    assert_eq!(send(&child, &other.id).await["session_id"], other.id);
    assert!(send(&child, &other.id).await["error"].is_string(), "one answer to one message");
    // And one the person names to it
    eng.prepare_session_message(&child, &other.id, "Tell it").unwrap();
    assert_eq!(send(&child, &other.id).await["session_id"], other.id);
    for id in [&child, &peer, &lead.id, &other.id] {
        eng.close_session(id).await.unwrap();
    }
}

#[tokio::test]
async fn an_agent_can_message_any_session_it_finds_at_once() {
    use serde_json::{Value, json};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let root = tmp("session-mailbox-chosen");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    eng.enable_session_mailbox(std::env::current_exe().unwrap()).await.unwrap();
    let start = |title: &str| {
        eng.start_session(StartSession { profile: "mock".into(), title: title.into(), repo: repo.clone(), worktree: false, ..Default::default() })
    };
    let source = start("Author").await.unwrap();
    let target = start("Reviewer").await.unwrap();
    let mut events = eng.subscribe();
    let args: Vec<String> = eng
        .store()
        .events(&source.id, None, 100)
        .unwrap()
        .into_iter()
        .filter_map(|event| serde_json::from_str::<Value>(&event.payload).ok())
        .find_map(|value| {
            let servers = value["params"]["mcpServers"].as_array()?;
            let server = servers.iter().find(|server| server["name"] == "plyfold-mailbox")?;
            mailbox_args(server)
        })
        .unwrap();
    let op = |op: &'static str, request: Value| {
        let args = args.clone();
        async move {
            let mut socket = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", args[1])).await.unwrap();
            let frame = json!({"op":op,"session":args[2],"token":args[3],"request":request});
            socket.write_all(format!("{frame}\n").as_bytes()).await.unwrap();
            let mut result = String::new();
            BufReader::new(socket).read_line(&mut result).await.unwrap();
            serde_json::from_str::<Value>(&result).unwrap()
        }
    };

    // The sessions it can write to: the others, not itself
    let listed = op("sessions", json!({})).await;
    let ids: Vec<&str> = listed["sessions"].as_array().unwrap().iter().filter_map(|s| s["id"].as_str()).collect();
    assert_eq!(ids, [target.id.as_str()]);

    // Sent at once, with no one asked
    assert_eq!(op("message", json!({"to": target.id, "text": "Please review the parser"})).await["status"], "queued");
    let delivered = wait_for(
        &mut events,
        |e| matches!(e, EngineEvent::Update { session_id, update } if *session_id == target.id && update["sessionUpdate"] == "plyfold_mailbox_turn"),
    )
    .await;
    let EngineEvent::Update { update, .. } = delivered else { unreachable!() };
    let text = update["text"].as_str().unwrap();
    assert!(text.contains("Please review the parser") && text.contains(&format!("with session {:?}", source.id)));

    // Itself and unknown sessions are refused
    assert!(op("message", json!({"to": source.id, "text": "to myself"})).await.get("error").is_some());
    assert!(op("message", json!({"to": "s-missing", "text": "hello"})).await.get("error").is_some());
    eng.close_session(&source.id).await.unwrap();
    eng.close_session(&target.id).await.unwrap();
}

#[tokio::test]
async fn a_message_for_a_busy_session_waits_and_can_be_sent_now_or_dropped() {
    use serde_json::{Value, json};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let root = tmp("session-mailbox-waiting");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    eng.enable_session_mailbox(std::env::current_exe().unwrap()).await.unwrap();
    let start = |title: &str| {
        eng.start_session(StartSession { profile: "mock".into(), title: title.into(), repo: repo.clone(), worktree: false, ..Default::default() })
    };
    let source = start("Author").await.unwrap();
    let target = start("Reviewer").await.unwrap();
    let mut events = eng.subscribe();
    let source_args: Vec<String> = eng
        .store()
        .events(&source.id, None, 100)
        .unwrap()
        .into_iter()
        .filter_map(|event| serde_json::from_str::<Value>(&event.payload).ok())
        .find_map(|value| {
            let servers = value["params"]["mcpServers"].as_array()?;
            let server = servers.iter().find(|server| server["name"] == "plyfold-mailbox")?;
            mailbox_args(server)
        })
        .unwrap();
    let send = |text: &'static str| {
        let args = source_args.clone();
        let to = target.id.clone();
        async move {
            let mut socket = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", args[1])).await.unwrap();
            let message = json!({"op":"message","session":args[2],"token":args[3],"request":{"to":to,"text":text}});
            socket.write_all(format!("{message}\n").as_bytes()).await.unwrap();
            let mut result = String::new();
            BufReader::new(socket).read_line(&mut result).await.unwrap();
            serde_json::from_str::<Value>(&result).unwrap()
        }
    };

    // The reviewer is in the middle of a turn that takes no input
    eng.prompt(&target.id, "hang").await.unwrap();
    wait_for(&mut events, |event| is_status(event, Status::Working)).await;

    // A message to a busy session waits, and the pane is told
    assert_eq!(send("Review this patch").await["session_id"], target.id);
    let EngineEvent::MailWaiting { session_id, mail: first } = wait_for(&mut events, |event| matches!(event, EngineEvent::MailWaiting { .. })).await else {
        unreachable!()
    };
    assert_eq!(session_id, target.id);
    assert_eq!(
        (first.from.id.as_str(), first.from.title.as_str(), first.text.as_str(), first.reply),
        (source.id.as_str(), "Author", "Review this patch", false)
    );

    // A second one is dropped: it is not delivered, and its sender is told
    assert_eq!(send("Never mind this one").await["session_id"], target.id);
    let EngineEvent::MailWaiting { mail: second, .. } = wait_for(&mut events, |event| matches!(event, EngineEvent::MailWaiting { .. })).await else {
        unreachable!()
    };
    assert_eq!(eng.waiting_mail().len(), 2);
    eng.drop_mail(&target.id, &second.id).unwrap();
    wait_for(&mut events, |event| matches!(event, EngineEvent::MailResolved { mail_id, .. } if *mail_id == second.id)).await;
    wait_for(&mut events, |event| matches!(event, EngineEvent::Notice { session_id, .. } if *session_id == source.id)).await;
    assert!(eng.drop_mail(&target.id, &second.id).is_err());

    // The first one is sent now: the running turn is stopped and the message goes in
    eng.send_mail_now(&target.id, &first.id).await.unwrap();
    let delivered = wait_for(
        &mut events,
        |event| matches!(event, EngineEvent::Update { session_id, update } if *session_id == target.id && update["sessionUpdate"] == "plyfold_mailbox_turn"),
    )
    .await;
    let EngineEvent::Update { update, .. } = delivered else { unreachable!() };
    let text = update["text"].as_str().unwrap();
    assert!(text.contains("Review this patch") && !text.contains("Never mind"));
    wait_for(&mut events, |event| matches!(event, EngineEvent::MailResolved { mail_id, .. } if *mail_id == first.id)).await;
    assert!(eng.waiting_mail().is_empty());
    eng.close_session(&source.id).await.unwrap();
    eng.close_session(&target.id).await.unwrap();
}

#[tokio::test]
async fn a_message_goes_into_a_turn_that_takes_input_like_a_follow_up() {
    use serde_json::{Value, json};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let root = tmp("session-mailbox-steer");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    eng.enable_session_mailbox(std::env::current_exe().unwrap()).await.unwrap();
    let start = |title: &str| {
        eng.start_session(StartSession { profile: "mock".into(), title: title.into(), repo: repo.clone(), worktree: false, ..Default::default() })
    };
    let source = start("Author").await.unwrap();
    let target = start("Reviewer").await.unwrap();
    let mut events = eng.subscribe();
    let args: Vec<String> = eng
        .store()
        .events(&source.id, None, 100)
        .unwrap()
        .into_iter()
        .filter_map(|event| serde_json::from_str::<Value>(&event.payload).ok())
        .find_map(|value| {
            let servers = value["params"]["mcpServers"].as_array()?;
            let server = servers.iter().find(|server| server["name"] == "plyfold-mailbox")?;
            mailbox_args(server)
        })
        .unwrap();

    eng.prompt(&target.id, "wait for follow-up").await.unwrap();
    wait_for(&mut events, |e| matches!(e, EngineEvent::Update { update, .. } if update["content"]["text"] == "ready for follow-up")).await;

    let mut socket = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", args[1])).await.unwrap();
    let message = json!({"op":"message","session":args[2],"token":args[3],"request":{"to":target.id,"text":"Check the tests too"}});
    socket.write_all(format!("{message}\n").as_bytes()).await.unwrap();
    let mut result = String::new();
    BufReader::new(socket).read_line(&mut result).await.unwrap();
    assert_eq!(serde_json::from_str::<Value>(&result).unwrap()["session_id"], target.id);

    // It joins the running turn, without waiting for it to end and without a waiting card
    let mut injected = false;
    loop {
        match tokio::time::timeout(Duration::from_secs(30), events.recv()).await.unwrap().unwrap() {
            EngineEvent::MailWaiting { .. } => panic!("the message waited for the turn to end"),
            EngineEvent::Update { session_id, update } if session_id == target.id && update["sessionUpdate"] == "plyfold_prompt_injected" => {
                assert!(update["prompt"][0]["text"].as_str().unwrap().contains("Check the tests too"));
                injected = true;
            }
            EngineEvent::Update { session_id, update }
                if session_id == target.id && update["content"]["text"].as_str().is_some_and(|t| t.starts_with("follow-up:")) =>
            {
                assert!(update["content"]["text"].as_str().unwrap().contains("Check the tests too"));
            }
            EngineEvent::TurnEnded { session_id, .. } if session_id == target.id => break,
            _ => {}
        }
    }
    assert!(injected);
    eng.close_session(&source.id).await.unwrap();
    eng.close_session(&target.id).await.unwrap();
}

#[tokio::test]
async fn combined_candidate_is_saved_in_its_own_worktree() {
    let root = tmp("combine-candidates");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let start =
        || eng.start_session(StartSession { profile: "mock".into(), title: "Compare".into(), repo: repo.clone(), worktree: true, ..Default::default() });
    let base = start().await.unwrap();
    let source = start().await.unwrap();
    for record in [&base, &source] {
        eng.set_run_group(&record.id, Some("comparison")).unwrap();
    }
    let base_path = Path::new(base.worktree_path.as_deref().unwrap());
    let source_path = Path::new(source.worktree_path.as_deref().unwrap());
    std::fs::write(base_path.join("base.txt"), "base").unwrap();
    std::fs::write(source_path.join("extra.txt"), "extra").unwrap();
    std::fs::write(source_path.join("omit.txt"), "omit").unwrap();
    let preview = eng.comparison_selection(&source.id).unwrap();
    let compared = eng.compare_candidates(&base.id, &source.id).unwrap();
    assert_eq!(compared.tree, preview.tree);
    assert_eq!(compared.files.iter().map(|f| f.path.as_str()).collect::<Vec<_>>(), ["extra.txt", "omit.txt"]);
    let picks = [plyfold_worktree::combine::Pick { path: "extra.txt".into(), hunks: None }];
    let outcomes = eng.preview_combine(&base.id, &source.id, &compared.tree, &picks).unwrap();
    assert!(outcomes.iter().all(|o| o.applies));
    // Candidates of different comparisons are refused
    assert!(eng.compare_candidates(&base.id, &base.id).is_err());
    let result = eng.combine_picks(&base.id, &source.id, &compared.tree, &picks).unwrap();
    assert_eq!(result.run_group.as_deref(), Some("comparison"));
    assert_eq!(result.status, Status::Closed);
    assert!(!eng.is_running(&result.id));
    assert!(eng.worktree_status(&result.id).unwrap().dirty);
    let files = eng.diff(&result.id).unwrap().files.into_iter().map(|file| file.path).collect::<Vec<_>>();
    assert_eq!(files, ["base.txt", "extra.txt"]);
    assert!(!base_path.join("extra.txt").exists());
    assert!(!source_path.join("base.txt").exists());
    assert!(!repo.join("base.txt").exists());
    eng.close_session(&base.id).await.unwrap();
    eng.close_session(&source.id).await.unwrap();
}

#[tokio::test]
async fn comparison_review_is_separate_and_keeps_a_snapshot_of_its_candidate() {
    let root = tmp("comparison-review");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let candidate =
        eng.start_session(StartSession { profile: "mock".into(), title: "Compare".into(), repo, worktree: true, ..Default::default() }).await.unwrap();
    eng.set_run_group(&candidate.id, Some("comparison")).unwrap();
    assert!(eng.comparison_review(&candidate.id, "mock-keyed").await.unwrap().is_none());
    let worktree = Path::new(candidate.worktree_path.as_deref().unwrap());
    std::fs::write(worktree.join("review-me.txt"), "candidate change").unwrap();
    let review = eng.comparison_review(&candidate.id, "mock-keyed").await.unwrap().unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &review)).await;
    let record = eng.store().get_session(&review).unwrap();
    assert_eq!(record.side_of.as_deref(), Some(candidate.id.as_str()));
    assert_eq!(record.profile, "mock-keyed");
    assert!(record.chat && record.review && record.worktree_path.is_none());
    assert_ne!(record.repo_path.as_deref(), candidate.worktree_path.as_deref());
    assert!(eng.store().get_session(&candidate.id).unwrap().reviewer.is_none());
    assert!(eng.store().events(&review, None, 500).unwrap().iter().any(|event| {
        event.payload.contains("\"session/prompt\"") && event.payload.contains("review-me.txt") && event.payload.contains("candidate change")
    }));
    let tested = eng.comparison_revision(&candidate.id).unwrap();
    let (displayed_revision, displayed_diff) = eng.candidate_diff_snapshot(&candidate.id).unwrap();
    assert_eq!(displayed_revision, tested);
    assert!(displayed_diff.patch.contains("+candidate change"));
    assert_eq!(eng.store().candidate_review_revisions(&candidate.id).unwrap().get(&review), Some(&tested));
    eng.store()
        .save_candidate_checks(
            &candidate.id,
            &plyfold_store::CandidateChecks {
                revision: tested.clone(),
                results: vec![plyfold_store::CheckRecord {
                    command: "test".into(),
                    status: "passed".into(),
                    output: "check output".into(),
                    ..Default::default()
                }],
            },
        )
        .unwrap();
    eng.close_session(&review).await.unwrap();
    eng.close_session(&candidate.id).await.unwrap();
    drop(eng);

    let reopened = engine(&root.join("state"), 60_000);
    assert_eq!(reopened.store().get_session(&review).unwrap().status, plyfold_store::SessionStatus::Closed);
    assert!(reopened.store().events(&review, None, 500).unwrap().iter().any(|event| event.payload.contains("candidate change")));
    assert_eq!(reopened.store().candidate_review_revisions(&candidate.id).unwrap().get(&review), Some(&tested));
    let checks = reopened.store().candidate_checks(&candidate.id).unwrap().unwrap();
    assert_eq!(checks.revision, tested);
    assert_eq!(checks.results[0].output, "check output");
    std::fs::write(worktree.join("review-me.txt"), "a new edit").unwrap();
    assert_ne!(reopened.comparison_revision(&candidate.id).unwrap(), checks.revision);
    let (new_revision, new_diff) = reopened.candidate_diff_snapshot(&candidate.id).unwrap();
    assert_ne!(new_revision, displayed_revision);
    assert!(new_diff.patch.contains("+a new edit"));
}

#[tokio::test]
async fn steering_adds_a_follow_up_to_the_existing_turn() {
    let base = tmp("steering");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "Steering".into(), repo: base, worktree: false, ..Default::default() }).await.unwrap();
    assert!(eng.session_info(&s.id).unwrap().supports_steering);
    assert!(!eng.steer(&s.id, "no turn yet", &[]).await.unwrap());
    eng.prompt(&s.id, "wait for follow-up").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Update { update, .. } if update["content"]["text"] == "ready for follow-up")).await;
    assert!(eng.steer(&s.id, "change direction", &[]).await.unwrap());
    let mut accepted = false;
    let mut answered = false;
    loop {
        match tokio::time::timeout(Duration::from_secs(30), rx.recv()).await.unwrap().unwrap() {
            EngineEvent::Update { update, .. } if update["sessionUpdate"] == "plyfold_prompt_injected" => {
                assert_eq!(update["prompt"][0]["text"], "change direction");
                accepted = true;
            }
            EngineEvent::Update { update, .. } if update["content"]["text"] == "follow-up: change direction" => answered = true,
            EngineEvent::TurnEnded { stop_reason, error, .. } => {
                assert_eq!(stop_reason.as_deref(), Some("end_turn"));
                assert!(error.is_none());
                break;
            }
            _ => {}
        }
    }
    assert!(accepted && answered);
    assert!(!eng.steer(&s.id, "already ended", &[]).await.unwrap());
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn form_questions_can_be_answered_skipped_stopped_and_withdrawn() {
    use plyfold_core::FormAnswer;
    use serde_json::json;

    let base = tmp("form-question");
    let eng = engine(&base.join("state"), 60_000);
    eng.enable_forms();
    let mut rx = eng.subscribe();
    let s = eng.start_session(StartSession { profile: "mock".into(), title: "Form".into(), repo: base, worktree: false, ..Default::default() }).await.unwrap();
    for (prompt, response) in [
        ("form question", json!({"action":"accept","content":{"target":"staging","checks":["tests","lint"],"note":"please continue"}})),
        ("form question", json!({"action":"decline"})),
        ("form question", json!({"action":"cancel"})),
        ("form question withdraw", json!(null)),
    ] {
        eng.prompt(&s.id, prompt).await.unwrap();
        let event = wait_for(&mut rx, |e| matches!(e, EngineEvent::FormRequested { session_id, .. } if *session_id == s.id)).await;
        let EngineEvent::FormRequested { form_id, schema, .. } = event else { unreachable!() };
        assert_eq!(schema["properties"]["checks"]["items"]["anyOf"][0]["const"], "tests");
        if !response.is_null() {
            assert_eq!(eng.store().get_session(&s.id).unwrap().status, Status::AwaitingPermission);
            if response["action"] == "cancel" {
                eng.cancel(&s.id).await.unwrap();
            } else {
                eng.answer_form(&s.id, &form_id, serde_json::from_value(response.clone()).unwrap()).await.unwrap();
            }
        }
        let resolved_event = wait_for(&mut rx, |e| matches!(e, EngineEvent::FormResolved { form_id: resolved, .. } if *resolved == form_id)).await;
        let EngineEvent::FormResolved { outcome, .. } = resolved_event else { unreachable!() };
        if response.is_null() {
            assert_eq!(outcome, plyfold_core::FormOutcome::Withdrawn);
        } else {
            assert_eq!(serde_json::to_value(&outcome).unwrap(), response);
        }
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if *session_id == s.id)).await;
        assert!(matches!(eng.answer_form(&s.id, &form_id, FormAnswer::Decline).await, Err(plyfold_core::CoreError::FormClosed)));
    }
    let responses: Vec<_> = eng
        .store()
        .events(&s.id, None, 10_000)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == plyfold_store::EventKind::FrameOut)
        .filter_map(|e| serde_json::from_str::<serde_json::Value>(&e.payload).ok())
        .filter_map(|e| e.get("result").filter(|result| result["action"].is_string()).cloned())
        .collect();
    assert_eq!(
        responses,
        [
            json!({"action":"accept","content":{"target":"staging","checks":["tests","lint"],"note":"please continue"}}),
            json!({"action":"decline"}),
            json!({"action":"cancel"}),
        ]
    );
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn antigravity_fixed_choices_use_forms_and_return_original_option_ids() {
    use plyfold_core::FormAnswer;
    use serde_json::json;

    let base = tmp("antigravity-question");
    let eng = engine(&base.join("state"), 60_000);
    eng.enable_forms();
    let mut rx = eng.subscribe();
    let session = eng
        .start_session(StartSession { profile: "agy-cli".into(), title: "Antigravity".into(), repo: base, worktree: false, ..Default::default() })
        .await
        .unwrap();

    for answer in [json!({"action":"accept","content":{"choice":"2"}}), json!({"action":"decline"})] {
        eng.prompt(&session.id, "antigravity question").await.unwrap();
        let event = wait_for(&mut rx, |e| matches!(e, EngineEvent::FormRequested { session_id, .. } if *session_id == session.id)).await;
        let EngineEvent::FormRequested { form_id, tool_call_id, message, schema, .. } = event else { unreachable!() };
        assert_eq!(tool_call_id.as_deref(), Some("interaction_a1b2c3d4"));
        assert_eq!(message, "Choose a build target");
        let choices = schema["properties"]["choice"]["oneOf"].as_array().unwrap();
        assert_eq!(choices.iter().map(|c| c["const"].as_str().unwrap()).collect::<Vec<_>>(), ["1", "2", "3"]);
        assert!(choices[1]["title"].as_str().unwrap().ends_with("for later inspection"));
        let wrong = serde_json::from_value(json!({"action":"accept","content":{"choice":"9"}})).unwrap();
        assert!(matches!(eng.answer_form(&session.id, &form_id, wrong).await, Err(plyfold_core::CoreError::InvalidFormChoice)));
        eng.answer_form(&session.id, &form_id, serde_json::from_value::<FormAnswer>(answer).unwrap()).await.unwrap();
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if *session_id == session.id)).await;
    }

    eng.prompt(&session.id, "antigravity question command").await.unwrap();
    let event = wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if *session_id == session.id)).await;
    let EngineEvent::PermissionRequested { permission_id, .. } = event else { unreachable!() };
    eng.respond_permission(&session.id, &permission_id, None).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if *session_id == session.id)).await;

    let outcomes: Vec<_> = eng
        .store()
        .events(&session.id, None, 10_000)
        .unwrap()
        .into_iter()
        .filter(|e| e.kind == plyfold_store::EventKind::FrameOut)
        .filter_map(|e| serde_json::from_str::<serde_json::Value>(&e.payload).ok())
        .filter_map(|e| e["result"].get("outcome").cloned())
        .collect();
    assert_eq!(outcomes, [json!({"outcome":"selected","optionId":"2"}), json!({"outcome":"cancelled"}), json!({"outcome":"cancelled"}),]);
    eng.close_session(&session.id).await.unwrap();
}

#[tokio::test]
async fn background_monitor_updates_continue_after_the_turn_ends() {
    let base = tmp("background-monitor");
    let eng = engine(&base.join("state"), 60_000);
    eng.enable_background_tasks();
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "Monitor".into(), repo: base, worktree: false, ..Default::default() }).await.unwrap();
    eng.prompt(&s.id, "background monitor").await.unwrap();
    wait_for(&mut rx, |e| {
        matches!(e, EngineEvent::Update { session_id, update } if *session_id == s.id &&
            update["sessionUpdate"] == "async_task_spawned" && update["taskType"] == "monitor")
    })
    .await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, error: None, .. } if *session_id == s.id)).await;
    wait_for(&mut rx, |e| {
        matches!(e, EngineEvent::Update { session_id, update } if *session_id == s.id &&
            update["sessionUpdate"] == "async_task_state_update" && update["state"] == "completed" && update["summary"] == "Build finished")
    })
    .await;
    assert_eq!(eng.store().get_session(&s.id).unwrap().status, Status::Idle);
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn branch_switch_waits_for_other_sessions_using_the_same_repository() {
    use plyfold_worktree::history::Checkout;

    let base = tmp("checkout-busy");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let request = |title: &str| StartSession { profile: "mock".into(), title: title.into(), repo: repo.clone(), worktree: false, ..Default::default() };
    let a = eng.start_session(request("one")).await.unwrap();
    let b = eng.start_session(request("two")).await.unwrap();
    let create = || eng.git_checkout(&b.id, Checkout::NewBranch { name: "topic".into() });

    eng.prompt(&a.id, "write with permission").await.unwrap();
    let EngineEvent::PermissionRequested { permission_id, .. } = wait_for(&mut rx, |event| matches!(event, EngineEvent::PermissionRequested { .. })).await
    else {
        unreachable!()
    };
    assert!(matches!(create(), Err(plyfold_core::CoreError::Busy(_))));
    assert_eq!(eng.git_history(&b.id).unwrap().branch.as_deref(), Some("main"));
    eng.respond_permission(&a.id, &permission_id, None).await.unwrap();
    wait_for(&mut rx, |event| matches!(event, EngineEvent::TurnEnded { session_id, .. } if session_id == &a.id)).await;
    create().unwrap();
    assert_eq!(eng.git_history(&a.id).unwrap().branch.as_deref(), Some("topic"));
}

#[tokio::test]
async fn verdict_session_is_asked_with_every_run() {
    let base = tmp("verdict");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let request = |title: &str| StartSession { profile: "mock".into(), title: title.into(), repo: repo.clone(), worktree: true, ..Default::default() };
    let a = eng.start_session(request("one")).await.unwrap();
    // One run is not a comparison
    eng.set_run_group(&a.id, Some("g")).unwrap();
    assert!(matches!(eng.compare_verdict("g", "mock", "do it", &[]).await, Err(plyfold_core::CoreError::NotEnoughRuns)));

    let b = eng.start_session(request("two")).await.unwrap();
    eng.set_run_group(&b.id, Some("g")).unwrap();
    // Numbered as given, whichever started first
    let facts = [(b.id.clone(), "time 2s".to_string()), (a.id.clone(), "time 1s".to_string())];
    let verdict = eng.compare_verdict("g", "mock", "do it", &facts).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &verdict)).await;
    let record = eng.store().get_session(&verdict).unwrap();
    // A session of its own at the repository, kept out of the comparison
    assert_eq!(record.run_group, None);
    // Compare resolved paths: Windows may report the same folder with `/` or an 8.3 short name
    let recorded = std::fs::canonicalize(record.repo_path.as_deref().unwrap()).unwrap();
    assert_eq!(recorded, std::fs::canonicalize(&repo).unwrap());
    let sent = eng.store().events(&verdict, None, 2000).unwrap().into_iter().map(|e| e.payload).collect::<Vec<_>>().join("\n");
    assert!(sent.contains("do it") && sent.contains("time 1s"), "the request is missing the instruction or numbers");
    let place = |run: &str, facts: &str| sent.find(&format!(" {run}: mock")).zip(sent.find(facts)).unwrap();
    let ((first, two), (second, one)) = (place("1", "time 2s"), place("2", "time 1s"));
    assert!(first < two && two < second && second < one, "the runs are not numbered in the order given");
}

#[tokio::test]
async fn comparison_summary_captures_candidate_evidence_in_an_isolated_session() {
    use plyfold_core::compare_summary::DiffCoverage;

    let base = tmp("compare-summary");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let request = |title: &str| StartSession { profile: "mock".into(), title: title.into(), repo: repo.clone(), worktree: true, ..Default::default() };
    let a = eng.start_session(request("one")).await.unwrap();
    let b = eng.start_session(request("two")).await.unwrap();
    eng.set_run_group(&a.id, Some("g")).unwrap();
    eng.set_run_group(&b.id, Some("g")).unwrap();

    std::fs::write(Path::new(a.worktree_path.as_deref().unwrap()).join("candidate.txt"), "unique candidate change\n").unwrap();
    std::fs::write(repo.join("unrelated.txt"), "must not be included\n").unwrap();
    eng.close_session(&b.id).await.unwrap();
    std::fs::remove_dir_all(b.worktree_path.as_deref().unwrap()).unwrap();

    eng.store()
        .save_candidate_checks(
            &a.id,
            &plyfold_store::CandidateChecks {
                revision: eng.comparison_revision(&a.id).unwrap(),
                results: vec![plyfold_store::CheckRecord { command: "cargo test".into(), status: "passed".into(), ..Default::default() }],
            },
        )
        .unwrap();
    let summary = eng.compare_summary("g", "mock", "implement the feature").await.unwrap();
    let available = summary.candidates.iter().find(|candidate| candidate.session_id == a.id).unwrap();
    let missing = summary.candidates.iter().find(|candidate| candidate.session_id == b.id).unwrap();
    assert!(matches!(available.diff, DiffCoverage::Full) && available.has_checks);
    assert!(matches!(missing.diff, DiffCoverage::Unavailable) && !missing.has_checks);
    wait_for(&mut rx, |e| {
        matches!(e, EngineEvent::Update { session_id, update }
            if session_id == &summary.session_id && update["sessionUpdate"] == "user_message_chunk")
    })
    .await;
    let session = eng.store().get_session(&summary.session_id).unwrap();
    assert!(session.chat && session.review && session.worktree_path.is_none() && session.run_group.is_none());
    let summary_dir = Path::new(session.repo_path.as_deref().unwrap());
    assert!(summary_dir.ends_with(Path::new("chats").join(&session.id)) && !summary_dir.starts_with(&repo));
    let events = eng.store().events(&session.id, None, 2000).unwrap();
    let request = events
        .iter()
        .filter(|e| e.kind == plyfold_store::EventKind::FrameOut)
        .find_map(|e| {
            let frame: serde_json::Value = serde_json::from_str(&e.payload).ok()?;
            (frame["method"] == "session/prompt").then_some(frame)
        })
        .unwrap();
    let text = request["params"]["prompt"][0]["text"].as_str().unwrap();
    let evidence: serde_json::Value = serde_json::from_str(text.split_once("Evidence:\n").unwrap().1).unwrap();
    assert_eq!(evidence["task"], "implement the feature");
    assert!(text.contains("unique candidate change") && !text.contains("must not be included"));
    assert!(evidence["candidates"].as_array().unwrap().iter().any(|candidate| candidate["checks"][0]["status"] == "passed"));
    eng.close_session(&session.id).await.unwrap();
    std::fs::write(Path::new(a.worktree_path.as_deref().unwrap()).join("candidate.txt"), "changed after verification\n").unwrap();
    let newer = eng.compare_summary("g", "mock", "implement the feature").await.unwrap();
    assert!(!newer.candidates.iter().find(|candidate| candidate.session_id == a.id).unwrap().has_checks);
    eng.close_session(&newer.session_id).await.unwrap();
}

#[tokio::test]
async fn worktree_session_with_permission_and_diff() {
    let base = tmp("perm");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();

    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: repo.clone(), worktree: true, ..Default::default() }).await.unwrap();
    assert_eq!(s.status, Status::Idle);
    // The UI is told the repository and worktree (SessionCreated went out before they were set)
    let told = wait_for(&mut rx, |e| matches!(e, EngineEvent::WorkspaceChanged { session } if session.id == s.id)).await;
    let EngineEvent::WorkspaceChanged { session } = told else { unreachable!() };
    assert_eq!(session.worktree_path, s.worktree_path);
    assert!(session.repo_path.is_some());
    let wt = PathBuf::from(s.worktree_path.clone().unwrap());
    assert!(wt.exists() && wt != repo);

    eng.prompt(&s.id, "write with permission").await.unwrap();
    let pid = match wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { .. })).await {
        EngineEvent::PermissionRequested { permission_id, options, title, .. } => {
            assert_eq!(title, "Write mock-output.txt");
            assert_eq!(options.iter().map(|o| o.kind.as_str()).collect::<Vec<_>>(), ["allow_once", "reject_once"]);
            permission_id
        }
        _ => unreachable!(),
    };
    assert_eq!(eng.store().get_session(&s.id).unwrap().status, Status::AwaitingPermission);
    eng.respond_permission(&s.id, &pid, Some("allow")).await.unwrap();
    match wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await {
        EngineEvent::TurnEnded { stop_reason, error, .. } => {
            assert_eq!(stop_reason.as_deref(), Some("end_turn"));
            assert!(error.is_none());
        }
        _ => unreachable!(),
    }
    wait_for(&mut rx, |e| is_status(e, Status::Idle)).await;

    // The diff stays inside the worktree; the original repository is untouched
    let d = eng.diff(&s.id).unwrap();
    let paths: Vec<_> = d.files.iter().map(|f| f.path.as_str()).collect();
    assert!(paths.contains(&"mock-output.txt"), "{paths:?}");
    assert!(!repo.join("mock-output.txt").exists());

    // Every frame sent and received is recorded
    let events = eng.store().events(&s.id, None, 10_000).unwrap();
    assert!(events.iter().any(|e| e.payload.contains("session/request_permission")));

    eng.delete_session(&s.id, true).await.unwrap();
    assert!(!wt.exists());
}

/// Runs git in `dir` as a test author and returns what it prints
fn git_out(dir: &Path, args: &[&str]) -> String {
    let out = std::process::Command::new("git")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"])
        .args(args)
        .current_dir(dir)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[tokio::test]
async fn sessions_an_agent_asks_for_start_from_the_commit_it_has_checked_out() {
    let root = tmp("start-commit");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    git_out(&repo, &["branch", "release"]);
    git_out(&repo, &["commit", "-q", "--allow-empty", "-m", "main moved on"]);
    let eng = engine(&root.join("state"), 60_000);
    let lead = eng
        .start_session(StartSession {
            profile: "mock".into(),
            title: "lead".into(),
            repo: repo.clone(),
            worktree: true,
            base: Some("release".into()),
            ..Default::default()
        })
        .await
        .unwrap();
    let session = |id: &str| eng.store().get_session(id).unwrap();

    // An Ultra Workflow's orchestrator starts from the branch picked for the session it was started from
    let picked = git_out(&repo, &["rev-parse", "release"]);
    let (w, orchestrator) = running_ultra(&eng, &lead.id, "hang", serde_json::json!({}), None).await;
    assert_eq!(session(&orchestrator).base_ref.as_deref(), Some(picked.as_str()));
    assert_eq!(session(&orchestrator).base_branch.as_deref(), Some("release"));
    eng.stop_workflow(&w.id).await.unwrap();

    // What the asking session committed is there; what it did not commit is not
    let dir = PathBuf::from(lead.worktree_path.clone().unwrap());
    std::fs::write(dir.join("committed.txt"), "1").unwrap();
    git_out(&dir, &["add", "committed.txt"]);
    git_out(&dir, &["commit", "-q", "-m", "work"]);
    std::fs::write(dir.join("loose.txt"), "1").unwrap();
    let commit = git_out(&dir, &["rev-parse", "HEAD"]);
    let child = eng.delegate(&lead.id, delegate_request("mock", "summarize the parser", Some(30))).await.unwrap();
    let child = session(&child.session);
    assert_eq!(child.base_ref.as_deref(), Some(commit.as_str()));
    assert_eq!(child.base_branch.as_deref(), Some("release"), "merged where the asking session's work goes");
    assert!(child.branch.unwrap().starts_with("plyfold/summarize-the-parser-"));
    let child_dir = PathBuf::from(child.worktree_path.unwrap());
    assert!(child_dir.join("committed.txt").exists() && !child_dir.join("loose.txt").exists());

    // The same for a workflow's sessions
    let script = "const a = await plyfold.agent({ prompt: \"hi\" }); return a.session;";
    let w = eng.request_workflow(&lead.id, workflow_request(script)).await.unwrap();
    eng.approve_workflow(&w.id, None).unwrap();
    let done = ultra_finished(&eng, &w.id).await;
    let started = done.result.unwrap();
    assert_eq!(session(started.as_str().unwrap()).base_ref.as_deref(), Some(commit.as_str()));

    // A session that works in the folder itself: the folder's commit
    let inside = eng
        .start_session(StartSession { profile: "mock".into(), title: "inside".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let child = eng.delegate(&inside.id, delegate_request("mock", "hi", Some(30))).await.unwrap();
    assert_eq!(session(&child.session).base_ref, Some(git_out(&repo, &["rev-parse", "HEAD"])));
    assert_eq!(session(&child.session).base_branch.as_deref(), Some("main"));
}

#[tokio::test]
async fn a_worktree_branch_is_named_after_the_prompt_starts_from_a_branch_and_can_be_renamed() {
    let base = tmp("start-branch");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    let request = StartSession {
        profile: "mock".into(),
        title: "t".into(),
        repo: repo.clone(),
        worktree: true,
        branch_hint: Some("Fix the login form".into()),
        ..Default::default()
    };
    let s = eng.start_session(request).await.unwrap();
    let branch = s.branch.clone().unwrap();
    assert!(branch.starts_with("plyfold/fix-the-login-form-"), "{branch}");
    // No remote: it starts from the branch checked out in the repository, and merges back into it
    assert_eq!(s.base_branch.as_deref(), Some("main"));
    assert_eq!(eng.worktree_status(&s.id).unwrap().target.as_deref(), Some("main"));
    assert_eq!(eng.git_info(&s.id).unwrap().branch.as_deref(), Some(branch.as_str()));

    assert_eq!(eng.rename_branch(&s.id, "plyfold/login").unwrap(), "plyfold/login");
    assert_eq!(eng.store().get_session(&s.id).unwrap().branch.as_deref(), Some("plyfold/login"));
    assert!(eng.rename_branch(&s.id, "not a name").is_err());

    // A start branch that does not exist is refused
    let missing =
        StartSession { profile: "mock".into(), title: "t".into(), repo: repo.clone(), worktree: true, base: Some("nope".into()), ..Default::default() };
    assert!(eng.start_session(missing).await.is_err());
    eng.delete_session(&s.id, true).await.unwrap();
}

#[tokio::test]
async fn switching_to_a_mode_that_does_not_ask_allows_what_is_waiting() {
    use plyfold_core::Category;
    let base = tmp("bypass");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();

    // A fetch is not a file edit: accept-edits leaves it waiting, bypass allows it
    eng.prompt(&s.id, "permission fetch").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { .. })).await;
    eng.set_by_category(&s.id, Category::Mode, "acceptEdits").await.unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    while let Ok(e) = rx.try_recv() {
        assert!(!matches!(e, EngineEvent::PermissionResolved { .. }), "accept-edits allowed a fetch");
    }
    eng.set_by_category(&s.id, Category::Mode, "bypassPermissions").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionResolved { option_id: Some(o), .. } if o == "allow")).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;

    // An edit is allowed by accept-edits
    eng.set_by_category(&s.id, Category::Mode, "default").await.unwrap();
    eng.prompt(&s.id, "write with permission").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { .. })).await;
    eng.set_by_category(&s.id, Category::Mode, "acceptEdits").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionResolved { option_id: Some(o), .. } if o == "allow")).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    assert!(base.join("mock-output.txt").exists());
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn switching_mode_keeps_awaiting_permission_while_blocking_form_is_pending() {
    use plyfold_core::{Category, FormAnswer};

    let base = tmp("mode-with-form");
    let eng = engine(&base.join("state"), 60_000);
    eng.enable_forms();
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();

    eng.prompt(&s.id, "form question with permission").await.unwrap();
    let mut form_id = None;
    let mut saw_perm = false;
    tokio::time::timeout(Duration::from_secs(10), async {
        while form_id.is_none() || !saw_perm {
            match rx.recv().await.unwrap() {
                EngineEvent::FormRequested { session_id, form_id: id, .. } if session_id == s.id => form_id = Some(id),
                EngineEvent::PermissionRequested { session_id, .. } if session_id == s.id => saw_perm = true,
                _ => {}
            }
        }
    })
    .await
    .expect("both form and permission requests should arrive");
    let form_id = form_id.unwrap();
    assert_eq!(eng.store().get_session(&s.id).unwrap().status, Status::AwaitingPermission);

    // Switching to acceptEdits resolves the pending edit permission, but the blocking form is still waiting
    eng.set_by_category(&s.id, Category::Mode, "acceptEdits").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionResolved { session_id, option_id: Some(o), .. } if session_id == &s.id && o == "allow")).await;
    assert_eq!(eng.store().get_session(&s.id).unwrap().status, Status::AwaitingPermission);

    eng.answer_form(&s.id, &form_id, FormAnswer::Decline).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn a_prompt_from_outside_is_shown_and_what_waits_can_be_answered_once() {
    let base = tmp("outside");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();
    // A stopped session is opened again
    eng.close_session(&s.id).await.unwrap();
    eng.prompt_from_outside(&s.id, "permission fetch", &[]).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Update { update, .. } if update["text"] == "permission fetch")).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { .. })).await;

    let waiting = eng.waiting();
    let [asked] = waiting.as_slice() else { panic!("{waiting:?}") };
    assert!(asked.tool_call.as_ref().is_some_and(|t| t["toolCallId"].is_string()));
    let once = asked.options.iter().find(|o| o.kind == "allow_once").unwrap();
    eng.respond_permission(&s.id, &asked.id, Some(&once.option_id)).await.unwrap();
    let late = eng.respond_permission(&s.id, &asked.id, None).await;
    assert!(matches!(late, Err(plyfold_core::CoreError::UnknownPermission(_))), "{late:?}");
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    assert!(eng.waiting().is_empty());

    // The window is given what the agent is given, so it shows a photo sent from a phone
    let photo = plyfold_core::Attachment::Image { data: "iVBORw0KGgo=".into(), mime: "image/png".into(), name: None };
    eng.prompt_from_outside(&s.id, "look", &[photo]).await.unwrap();
    let shown = |e: &EngineEvent| matches!(e, EngineEvent::Update { update, .. } if update["text"] == "look" && update["prompt"].as_array().is_some_and(|b| b.len() == 2));
    wait_for(&mut rx, shown).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;

    // One typed in a window says which, so that window can leave it out and another computer's shows it
    eng.prompt_from_window(&s.id, "typed", &[], "w1".into()).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Update { update, .. } if update["text"] == "typed" && update["sender"] == "w1")).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn a_new_worktree_is_prepared_and_the_repository_rules_answer_for_it() {
    use plyfold_core::repos::RepoSettings;
    let base = tmp("prepare");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    std::fs::write(repo.join(".env"), "SECRET=1").unwrap();
    let eng = engine(&base.join("state"), 60_000);
    let settings = RepoSettings { setup: "echo ready > setup-ran.txt".into(), copy: vec![".env".into()], allow: vec!["edit".into()], ..Default::default() };
    eng.set_repo_settings(&repo.display().to_string(), settings).unwrap();
    assert_eq!(eng.known_repos().unwrap(), [repo.display().to_string()]);
    let mut rx = eng.subscribe();

    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: repo.clone(), worktree: true, ..Default::default() }).await.unwrap();
    let wt = PathBuf::from(s.worktree_path.clone().unwrap());
    assert_eq!(std::fs::read_to_string(wt.join(".env")).unwrap(), "SECRET=1");
    assert_eq!(std::fs::read_to_string(wt.join("setup-ran.txt")).unwrap().trim(), "ready");

    // Edits are always allowed in this repository: no request reaches the UI
    eng.prompt(&s.id, "write with permission").await.unwrap();
    let ended = wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. } | EngineEvent::PermissionRequested { .. })).await;
    assert!(matches!(ended, EngineEvent::TurnEnded { .. }), "asked anyway: {ended:?}");
    assert!(wt.join("mock-output.txt").exists());
    eng.delete_session(&s.id, true).await.unwrap();
}

#[tokio::test]
async fn repository_read_permission_does_not_cover_command_metadata() {
    use plyfold_core::repos::RepoSettings;

    let base = tmp("typed-permission");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    eng.set_repo_settings(&repo.display().to_string(), RepoSettings { allow: vec!["read".into()], ..Default::default() }).unwrap();
    let mut rx = eng.subscribe();
    let session =
        eng.start_session(StartSession { profile: "mock".into(), title: "permissions".into(), repo, worktree: true, ..Default::default() }).await.unwrap();

    eng.prompt(&session.id, "permission read").await.unwrap();
    let event = wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. } | EngineEvent::PermissionRequested { .. })).await;
    assert!(matches!(event, EngineEvent::TurnEnded { .. }), "the ordinary read should be allowed");

    eng.prompt(&session.id, "permission read alternate-command-field").await.unwrap();
    let event = wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. } | EngineEvent::PermissionRequested { .. })).await;
    let EngineEvent::PermissionRequested { permission_id, .. } = event else { panic!("the command should require confirmation") };
    eng.respond_permission(&session.id, &permission_id, Some("reject")).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    eng.close_session(&session.id).await.unwrap();
}

#[tokio::test]
async fn a_trashed_session_keeps_its_work_until_the_trash_is_emptied() {
    let base = tmp("trash");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: repo.clone(), worktree: true, ..Default::default() }).await.unwrap();
    let wt = PathBuf::from(s.worktree_path.clone().unwrap());

    let trashed = eng.trash_session(&s.id).await.unwrap();
    assert!(trashed.trashed_at.is_some());
    assert!(!eng.is_running(&s.id));
    assert!(wt.exists(), "the worktree stays while the session is in the trash");

    let back = eng.restore_session(&s.id).unwrap();
    assert!(back.trashed_at.is_none());
    eng.reopen_session(&s.id).await.unwrap();
    assert!(eng.is_running(&s.id));

    eng.trash_session(&s.id).await.unwrap();
    let emptied = eng.empty_trash(true).await.unwrap();
    assert_eq!(emptied.deleted, std::slice::from_ref(&s.id));
    assert!(emptied.kept.is_empty(), "a branch without commits of its own is deleted");
    assert!(eng.store().get_session(&s.id).is_err());
    assert!(!wt.exists());
}

#[tokio::test]
async fn each_session_gets_a_port_of_its_own_and_keeps_it() {
    let base = tmp("port");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let answer = |id: &str| {
        let events = eng.store().events(id, None, 10_000).unwrap();
        events
            .iter()
            .rev()
            .find_map(|e| e.payload.split("PORT=").nth(1).map(|v| v.chars().take_while(char::is_ascii_digit).collect::<String>()))
            .unwrap_or_default()
    };
    let mut ports = Vec::new();
    for title in ["a", "b"] {
        let s = eng
            .start_session(StartSession { profile: "mock".into(), title: title.into(), repo: base.clone(), worktree: false, ..Default::default() })
            .await
            .unwrap();
        eng.prompt(&s.id, "env PORT").await.unwrap();
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;
        let rec = eng.store().get_session(&s.id).unwrap();
        let port = rec.port.expect("a port");
        assert!((3101..=3999).contains(&port));
        assert_eq!(answer(&s.id), port.to_string(), "the agent sees it as PORT");
        ports.push((s.id, port));
    }
    assert_ne!(ports[0].1, ports[1].1);
    // Reopened, a session keeps its port
    let (id, port) = ports[0].clone();
    eng.close_session(&id).await.unwrap();
    eng.reopen_session(&id).await.unwrap();
    assert_eq!(eng.store().get_session(&id).unwrap().port, Some(port));
    // Sessions started together can be tied into a comparison, and out of it again
    let rec = eng.set_run_group(&ports[1].0, Some("g1")).unwrap();
    assert_eq!(rec.run_group.as_deref(), Some("g1"));
    assert_eq!(eng.store().get_session(&ports[1].0).unwrap().run_group.as_deref(), Some("g1"));
    assert_eq!(eng.set_run_group(&ports[1].0, None).unwrap().run_group, None);
    // A conversation runs no dev servers
    let c = eng.start_chat("mock", "Talk").await.unwrap();
    assert_eq!(eng.store().get_session(&c.id).unwrap().port, None);
}

#[tokio::test]
async fn cancel_resolves_pending_permission_and_stops_turn() {
    let base = tmp("cancel");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();

    eng.prompt(&s.id, "hang").await.unwrap();
    assert!(matches!(eng.prompt(&s.id, "again").await, Err(plyfold_core::CoreError::Busy(_))));
    tokio::time::sleep(Duration::from_millis(100)).await;
    eng.cancel(&s.id).await.unwrap();
    match wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await {
        EngineEvent::TurnEnded { stop_reason, .. } => assert_eq!(stop_reason.as_deref(), Some("cancelled")),
        _ => unreachable!(),
    }

    // Cancel right away, possibly while the folder is still being read and before the prompt goes out
    eng.prompt(&s.id, "hang").await.unwrap();
    eng.cancel(&s.id).await.unwrap();
    match wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await {
        EngineEvent::TurnEnded { stop_reason, .. } => assert_eq!(stop_reason.as_deref(), Some("cancelled")),
        _ => unreachable!(),
    }

    // Cancel while a permission request is pending → the request is answered as cancelled
    eng.prompt(&s.id, "permission").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { .. })).await;
    eng.cancel(&s.id).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionResolved { option_id: None, .. })).await;
    match wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await {
        EngineEvent::TurnEnded { stop_reason, .. } => assert_eq!(stop_reason.as_deref(), Some("cancelled")),
        _ => unreachable!(),
    }
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn stall_detection_and_recovery() {
    let base = tmp("stall");
    let eng = engine(&base.join("state"), 500);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();
    eng.prompt(&s.id, "silent").await.unwrap(); // stays silent for 3 s
    wait_for(&mut rx, |e| is_status(e, Status::Stalled)).await;
    wait_for(&mut rx, |e| is_status(e, Status::Working)).await; // recovers once something arrives
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn a_running_command_is_not_a_stall() {
    let base = tmp("stall-command");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();
    eng.prompt(&s.id, "long command then hang").await.unwrap();
    // The short limit starts with the command: a slow machine may take longer than that to get there
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Update { update, .. } if update["toolCallId"] == "long-1")).await;
    eng.set_stall_after(Duration::from_millis(150));
    // The command runs four times as long as the limit
    let done = |e: &EngineEvent| matches!(e, EngineEvent::Update { update, .. } if update["status"] == "completed");
    let first = wait_for(&mut rx, |e| done(e) || is_status(e, Status::Stalled)).await;
    assert!(done(&first), "marked as stalled while its command ran");
    // The silence after it counts
    tokio::time::timeout(Duration::from_secs(2), wait_for(&mut rx, |e| is_status(e, Status::Stalled))).await.expect("the agent's own silence is a stall");
    eng.cancel(&s.id).await.unwrap();
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn a_running_command_goes_to_the_background() {
    let base = tmp("background-command");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let start = |profile: &str| StartSession { profile: profile.into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() };
    let s = eng.start_session(start("mock-claude")).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Info { info, .. } if info.supports_background)).await;
    eng.prompt(&s.id, "command to background").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Update { update, .. } if update["toolCallId"] == "bg-1")).await;
    assert!(matches!(eng.background_command(&s.id, "another").await, Err(plyfold_core::CoreError::NotBackgrounded)));
    eng.background_command(&s.id, "bg-1").await.unwrap();
    wait_for(&mut rx, |e| is_status(e, Status::Idle)).await;
    assert!(matches!(eng.background_command(&s.id, "bg-1").await, Err(plyfold_core::CoreError::NotBackgrounded)), "it has ended");

    let other = eng.start_session(start("mock")).await.unwrap();
    assert!(!eng.session_info(&other.id).unwrap().supports_background);
    eng.close_session(&s.id).await.unwrap();
    eng.close_session(&other.id).await.unwrap();
}

#[tokio::test]
async fn stall_deadline_changes_during_a_turn_and_waits_for_permission() {
    let base = tmp("stall-deadline");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();

    eng.prompt(&s.id, "hang").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Update { update, .. } if update["content"]["text"] == "working forever...")).await;
    eng.set_stall_after(Duration::from_millis(75));
    tokio::time::timeout(Duration::from_millis(750), wait_for(&mut rx, |e| is_status(e, Status::Stalled)))
        .await
        .expect("shortening the timeout should wake the watchdog");
    eng.cancel(&s.id).await.unwrap();
    wait_for(&mut rx, |e| is_status(e, Status::Idle)).await;

    eng.set_stall_after(Duration::ZERO);
    eng.prompt(&s.id, "hang").await.unwrap();
    assert!(
        tokio::time::timeout(Duration::from_millis(250), wait_for(&mut rx, |e| is_status(e, Status::Stalled))).await.is_err(),
        "without a limit no silence is too long"
    );
    eng.set_stall_after(Duration::from_millis(75));
    tokio::time::timeout(Duration::from_millis(750), wait_for(&mut rx, |e| is_status(e, Status::Stalled)))
        .await
        .expect("a limit set again should count for the turn in progress");
    eng.cancel(&s.id).await.unwrap();
    wait_for(&mut rx, |e| is_status(e, Status::Idle)).await;

    eng.set_stall_after(Duration::from_secs(60));
    eng.prompt(&s.id, "permission").await.unwrap();
    let EngineEvent::PermissionRequested { permission_id, .. } = wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { .. })).await else {
        unreachable!();
    };
    eng.set_stall_after(Duration::from_millis(75));
    assert!(
        tokio::time::timeout(Duration::from_millis(250), wait_for(&mut rx, |e| is_status(e, Status::Stalled))).await.is_err(),
        "waiting for permission must suspend stall detection"
    );
    eng.respond_permission(&s.id, &permission_id, Some("reject")).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;

    // Once the permission is answered, a silence that follows is caught again
    eng.set_stall_after(Duration::from_secs(60));
    eng.prompt(&s.id, "permission then hang").await.unwrap();
    let EngineEvent::PermissionRequested { permission_id, .. } = wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { .. })).await else {
        unreachable!();
    };
    eng.set_stall_after(Duration::from_millis(75));
    eng.respond_permission(&s.id, &permission_id, Some("reject")).await.unwrap();
    tokio::time::timeout(Duration::from_millis(1500), wait_for(&mut rx, |e| is_status(e, Status::Stalled)))
        .await
        .expect("stall detection must resume after the permission is answered");
    eng.cancel(&s.id).await.unwrap();
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn reopen_after_close_and_restart_uses_session_load() {
    let base = tmp("reopen");
    let state = base.join("state");
    let id = {
        let eng = engine(&state, 60_000);
        let mut rx = eng.subscribe();
        let s = eng
            .start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() })
            .await
            .unwrap();
        eng.prompt(&s.id, "remember me").await.unwrap();
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
        s.id
        // Drop the engine (like restarting the app; the process is stopped by kill_on_drop)
    };
    tokio::time::sleep(Duration::from_millis(200)).await;
    let eng = engine(&state, 60_000);
    assert_eq!(eng.store().get_session(&id).unwrap().status, Status::Closed);
    let mut rx = eng.subscribe();
    eng.reopen_session(&id).await.unwrap();
    // The agent resends the history. The log already has the conversation, so the resend is not stored again
    // (every reopen used to add a whole copy); only the markers say a reopen happened
    let log: Vec<_> = eng.store().events(&id, None, 10_000).unwrap();
    let begin = log.iter().rposition(|e| e.payload == plyfold_core::REPLAY_BEGIN).expect("replay begin marker");
    let end = log.iter().rposition(|e| e.payload == plyfold_core::REPLAY_END).expect("replay end marker");
    assert!(begin < end);
    assert!(!log[begin..end].iter().any(|e| e.payload.contains("user_message_chunk")), "the resent history was logged");
    assert_eq!(log.iter().filter(|e| e.payload.contains("user_message_chunk") && e.payload.contains("remember me")).count(), 1);
    // ...but not sent to the UI, which already has the conversation (it would be shown twice, after the new message)
    while let Ok(e) = rx.try_recv() {
        assert!(!matches!(e, EngineEvent::Update { ref update, .. } if update["sessionUpdate"] == "user_message_chunk"), "replayed history reached the UI");
    }
    assert!(eng.is_running(&id));
    assert!(matches!(eng.reopen_session(&id).await, Err(plyfold_core::CoreError::AlreadyRunning(_))));
    eng.close_session(&id).await.unwrap();
}

#[tokio::test]
async fn keyed_profile_secret_is_redacted_in_log_and_launch_failure_is_reported() {
    let base = tmp("keyed");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s = eng
        .start_session(StartSession { profile: "mock-keyed".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    eng.prompt(&s.id, "echo sk-mock-secret-123456").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    let all: String = eng.store().events(&s.id, None, 10_000).unwrap().into_iter().map(|e| e.payload).collect();
    assert!(!all.contains("sk-mock-secret-123456"));
    assert!(all.contains("***"));
    eng.close_session(&s.id).await.unwrap();

    // Worktree requested but not a git repository → recorded as Error
    let err =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.join("nope"), worktree: true, ..Default::default() }).await;
    assert!(err.is_err());
    let failed = eng.store().list_sessions().unwrap().into_iter().find(|r| r.status == Status::Error).unwrap();
    assert!(eng.store().events(&failed.id, None, 100).unwrap().iter().any(|e| e.payload.contains("ワークスペースを準備できません")));
}

#[tokio::test]
async fn turn_end_is_delivered_after_all_updates_of_the_turn() {
    let base = tmp("order");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();
    for i in 0..30 {
        let text = format!("turn-{i}");
        eng.prompt(&s.id, &text).await.unwrap();
        let mut got = String::new();
        loop {
            match tokio::time::timeout(Duration::from_secs(30), rx.recv()).await.unwrap().unwrap() {
                EngineEvent::Update { update, .. } if update["sessionUpdate"] == "agent_message_chunk" => {
                    got.push_str(update["content"]["text"].as_str().unwrap());
                }
                EngineEvent::TurnEnded { .. } => break,
                _ => {}
            }
        }
        assert_eq!(got, format!("echo: {text}"), "turn {i}: the message arrived after the turn ended");
        wait_for(&mut rx, |e| is_status(e, Status::Idle)).await;
    }
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn session_info_config_switching_and_usage() {
    use plyfold_core::Category;
    let base = tmp("info");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();

    let info = eng.session_info(&s.id).unwrap();
    assert_eq!(info.option(Category::Model).unwrap().current.as_deref(), Some("mock-large"));
    assert_eq!(info.option(Category::ThoughtLevel).unwrap().id, "effort");

    // Switch by category (regardless of the ID)
    eng.set_by_category(&s.id, Category::ThoughtLevel, "high").await.unwrap();
    eng.set_by_category(&s.id, Category::Mode, "plan").await.unwrap();
    let info = eng.session_info(&s.id).unwrap();
    assert_eq!(info.option(Category::ThoughtLevel).unwrap().current.as_deref(), Some("high"));
    assert_eq!(info.option(Category::Mode).unwrap().current.as_deref(), Some("plan"));
    assert!(eng.set_by_category(&s.id, Category::Model, "no-such-model").await.is_err());

    // Usage is filled in after the turn. Info arrives before the turn ends
    eng.prompt(&s.id, "count my tokens please").await.unwrap();
    let mut saw_info_with_turn = false;
    loop {
        match tokio::time::timeout(Duration::from_secs(30), rx.recv()).await.unwrap().unwrap() {
            EngineEvent::Info { info, .. } if info.last_turn.is_some() => saw_info_with_turn = true,
            EngineEvent::TurnEnded { .. } => break,
            _ => {}
        }
    }
    assert!(saw_info_with_turn, "usage Info should arrive before the turn ends");
    let info = eng.session_info(&s.id).unwrap();
    let turn = info.last_turn.unwrap();
    assert_eq!(turn.usage.unwrap().input, 100);
    assert!(turn.ttft_ms.is_some());
    assert_eq!(info.context_size, Some(100_000));
    assert_eq!(info.reported_model.as_deref(), Some("mock-large-2026"));
    assert!(info.cost.is_some());
    assert_eq!(info.total.input, 100);
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn reopen_restores_persisted_model_and_effort_across_restart_and_stopped_edits() {
    use plyfold_core::Category;
    let base = tmp("restore-model-effort");
    let state = base.join("state");
    let id = {
        let eng = engine(&state, 60_000);
        let mut rx = eng.subscribe();
        let s = eng
            .start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() })
            .await
            .unwrap();
        // Send a turn so the mock agent saves a transcript on disk for session/load
        eng.prompt(&s.id, "hello").await.unwrap();
        wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
        eng.set_by_category(&s.id, Category::Model, "mock-small").await.unwrap();
        eng.set_by_category(&s.id, Category::ThoughtLevel, "high").await.unwrap();
        let saved = eng.store().get_session(&s.id).unwrap();
        assert_eq!(saved.model.as_deref(), Some("mock-small"));
        assert_eq!(saved.effort.as_deref(), Some("high"));
        eng.close_session(&s.id).await.unwrap();
        s.id
    };

    // Simulate restarting the app with a fresh Engine pointing at the same SQLite store
    let eng = engine(&state, 60_000);
    let mut rx = eng.subscribe();
    let rec = eng.store().get_session(&id).unwrap();
    assert_eq!(rec.model.as_deref(), Some("mock-small"));
    assert_eq!(rec.effort.as_deref(), Some("high"));

    eng.reopen_session(&id).await.unwrap();
    let info = eng.session_info(&id).unwrap();
    assert_eq!(info.option(Category::Model).unwrap().current.as_deref(), Some("mock-small"));
    assert_eq!(info.option(Category::ThoughtLevel).unwrap().current.as_deref(), Some("high"));

    // Every EngineEvent::Info emitted during reopen must already carry the restored model (never default mock-large)
    let mut saw_info = false;
    while let Ok(ev) = rx.try_recv() {
        if let EngineEvent::Info { session_id, info } = ev
            && session_id == id
        {
            saw_info = true;
            assert_eq!(info.option(Category::Model).unwrap().current.as_deref(), Some("mock-small"));
            assert_eq!(info.option(Category::ThoughtLevel).unwrap().current.as_deref(), Some("high"));
        }
    }
    assert!(saw_info, "reopen should emit EngineEvent::Info");

    // Changing model/effort while stopped persists to SQLite and applies on the next reopen
    eng.close_session(&id).await.unwrap();
    eng.set_by_category(&id, Category::Model, "mock-large").await.unwrap();
    eng.set_by_category(&id, Category::ThoughtLevel, "medium").await.unwrap();
    assert!(eng.set_by_category(&id, Category::Mode, "plan").await.is_err());
    let stopped = eng.store().get_session(&id).unwrap();
    assert_eq!(stopped.model.as_deref(), Some("mock-large"));
    assert_eq!(stopped.effort.as_deref(), Some("medium"));

    eng.reopen_session(&id).await.unwrap();
    let info2 = eng.session_info(&id).unwrap();
    assert_eq!(info2.option(Category::Model).unwrap().current.as_deref(), Some("mock-large"));
    assert_eq!(info2.option(Category::ThoughtLevel).unwrap().current.as_deref(), Some("medium"));
    eng.close_session(&id).await.unwrap();
}

#[tokio::test]
async fn check_profile_reports_reply_and_model() {
    let state = tmp("check");
    let engine = engine(&state, 30_000);
    let r = engine.check_profile("mock-keyed").await;
    assert!(r.ok, "{:?}", r.error);
    assert!(!r.reply.is_empty());
    assert_eq!(r.configured_model.as_deref(), Some("mock-large"));
    assert_eq!(r.reported_model.as_deref(), Some("mock-large-2026"));
    assert!(r.first_text_ms.is_some());
    // Not recorded
    assert!(engine.store().list_sessions().unwrap().is_empty());

    let bad = engine.check_profile("nope").await;
    assert!(!bad.ok && bad.error.is_some());
}

#[tokio::test]
async fn profile_options_reads_what_the_agent_offers_without_a_session() {
    let state = tmp("options");
    let engine = engine(&state, 30_000);
    let info = engine.profile_options("mock").await.unwrap();
    let model = info.config.iter().find(|o| o.category == plyfold_core::Category::Model).expect("model option");
    assert!(model.choices.iter().any(|c| c.value == "mock-large"));
    // Nothing the user sees: no session is recorded
    assert!(engine.store().list_sessions().unwrap().is_empty());
    assert!(engine.profile_options("nope").await.is_err());
}

#[tokio::test]
async fn reopen_falls_back_to_new_session_when_agent_lost_the_transcript() {
    let base = tmp("reopen-lost");
    let state = base.join("state");
    let eng = engine(&state, 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();
    eng.prompt(&s.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    let old_sid = eng.store().get_session(&s.id).unwrap().acp_session_id.unwrap();
    eng.close_session(&s.id).await.unwrap();
    // Delete the agent's own record (like a crash before it was saved)
    std::fs::remove_dir_all(base.join(".plyfold-mock")).unwrap();

    eng.reopen_session(&s.id).await.unwrap();
    assert!(eng.is_running(&s.id));
    let new_sid = eng.store().get_session(&s.id).unwrap().acp_session_id.unwrap();
    assert_ne!(old_sid, new_sid);
    let events = eng.store().events(&s.id, None, 1000).unwrap();
    assert!(events.iter().any(|e| e.payload.contains("記録が見つからない")));
    eng.close_session(&s.id).await.unwrap();
}

fn sent(eng: &Engine, id: &str, method: &str) -> String {
    eng.store()
        .events(id, None, 1000)
        .unwrap()
        .into_iter()
        .find(|e| e.payload.contains("\"method\"") && e.payload.contains(&format!("\"{method}\"")))
        .unwrap_or_else(|| panic!("{method} was not sent"))
        .payload
}

#[tokio::test]
async fn built_in_artifacts_are_passed_to_new_sessions_without_mcp_config() {
    let base = tmp("artifact-mcp");
    let eng = engine(&base, 60_000);
    eng.enable_artifact_mcp(
        plyfold_acp::schema::McpServerStdio::new("open-artifact", mock_agent())
            .args(vec!["artifact-launcher".into(), base.join("artifacts").display().to_string()]),
    );
    let first = eng.start_chat("mock", "First artifact").await.unwrap();
    let second = eng.start_chat("mock", "Second artifact").await.unwrap();
    for session in [first, second] {
        let request: serde_json::Value = serde_json::from_str(&sent(&eng, &session.id, "session/new")).unwrap();
        let servers = request["params"]["mcpServers"].as_array().unwrap();
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["name"], "open-artifact");
        assert_eq!(servers[0]["args"][2], session.id);
        eng.close_session(&session.id).await.unwrap();
    }
}

#[tokio::test]
async fn mcp_servers_go_out_on_new_load_and_fork() {
    let base = tmp("mcp");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let marker = base.join("mcp-bin");
    std::fs::write(&marker, "").unwrap();
    let toml = format!(
        r#"
[agents.mock]
command = '{}'

[profiles.mock]
agent = "mock"

[[profiles.mock.mcp]]
transport = "stdio"
name = "files"
command = '{}'
args = ["--flag"]

[[profiles.mock.mcp]]
transport = "http"
name = "docs"
url = "https://mcp.example.invalid/docs"

[[profiles.mock.mcp]]
transport = "sse"
name = "legacy-sse"
url = "https://mcp.example.invalid/sse"
"#,
        mock_agent().display(),
        marker.display()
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
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: repo.clone(), worktree: true, ..Default::default() }).await.unwrap();
    let events = eng.store().events(&s.id, None, 1000).unwrap();
    let opened = sent(&eng, &s.id, "session/new");
    assert!(opened.contains("files") && opened.contains("--flag"), "{opened}");
    assert!(opened.contains("https://mcp.example.invalid/docs"), "{opened}");
    assert!(!opened.contains("legacy-sse"), "{opened}");
    assert!(events.iter().any(|e| e.payload.contains("legacy-sse")));

    eng.prompt(&s.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    eng.close_session(&s.id).await.unwrap();
    eng.reopen_session(&s.id).await.unwrap();
    let loaded = sent(&eng, &s.id, "session/load");
    assert!(loaded.contains("https://mcp.example.invalid/docs"), "{loaded}");
    assert!(!loaded.contains("legacy-sse"), "{loaded}");
    eng.close_session(&s.id).await.unwrap();

    let forked = eng.fork_session(&s.id, true).await.unwrap();
    let fork = sent(&eng, &forked.id, "session/fork");
    assert!(fork.contains("https://mcp.example.invalid/docs"), "{fork}");
    assert!(!fork.contains("legacy-sse"), "{fork}");
    eng.close_session(&forked.id).await.unwrap();
}

#[tokio::test]
async fn mcp_auth_secrets_are_redacted_in_sqlite_events() {
    use plyfold_profile::{McpScope, SecretStore, mcp_bearer_account, mcp_env_account, mcp_header_account};

    let base = tmp("mcp-auth-redact");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let marker = base.join("mcp-bin");
    std::fs::write(&marker, "").unwrap();

    let toml = format!(
        r#"
[agents.mock]
command = '{}'

[profiles.mock]
agent = "mock"

[[profiles.mock.mcp]]
transport = "http"
name = "gh"
url = "https://mcp.example.invalid/gh"
auth = {{ kind = "bearer" }}

[[profiles.mock.mcp]]
transport = "http"
name = "short-hdr"
url = "https://mcp.example.invalid/short"
auth = {{ kind = "headers", header_names = ["X-Short"] }}

[[profiles.mock.mcp]]
transport = "http"
name = "missing-auth"
url = "https://mcp.example.invalid/missing"
auth = {{ kind = "bearer" }}

[[profiles.mock.mcp]]
transport = "stdio"
name = "db"
command = '{}'
env = {{ MODE = "read" }}
env_keys = ["DB_PASS"]
"#,
        mock_agent().display(),
        marker.display()
    );

    let secrets = Arc::new(MemoryStore::default());
    let scope = McpScope::Profile("mock".into());
    let bearer_secret = r#"ghp_engine"secret\9999"#;
    secrets.set(&mcp_bearer_account(&scope, "gh"), bearer_secret).unwrap();
    secrets.set(&mcp_header_account(&scope, "short-hdr", "X-Short"), "ab12").unwrap();
    secrets.set(&mcp_env_account(&scope, "db", "DB_PASS"), "db_pw_secret_8888").unwrap();

    let eng = Engine::open(EngineOptions {
        state_dir: base.join("state"),
        data_dir: None,
        config: Config::from_toml(&toml).unwrap(),
        secrets,
        stall_after: Duration::from_secs(60),
    })
    .unwrap();
    let mut rx = eng.subscribe();
    let s = eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo, worktree: false, ..Default::default() }).await.unwrap();

    let assert_mcp_redacted = |frame: &str| {
        let parsed: serde_json::Value = serde_json::from_str(frame).unwrap();
        let servers = parsed["params"]["mcpServers"].as_array().unwrap();
        // missing-auth must be skipped; gh, short-hdr, and db are sent
        assert_eq!(servers.len(), 3, "{frame}");
        let gh = servers.iter().find(|v| v["name"] == "gh").unwrap();
        assert_eq!(gh["headers"][0]["name"], "Authorization");
        assert_eq!(gh["headers"][0]["value"], "***");
        let short_hdr = servers.iter().find(|v| v["name"] == "short-hdr").unwrap();
        assert_eq!(short_hdr["headers"][0]["name"], "X-Short");
        assert_eq!(short_hdr["headers"][0]["value"], "***");
        let db = servers.iter().find(|v| v["name"] == "db").unwrap();
        let db_env = db["env"].as_array().unwrap();
        assert!(db_env.iter().any(|e| e["name"] == "DB_PASS" && e["value"] == "***"), "{frame}");
        assert!(db_env.iter().any(|e| e["name"] == "MODE" && e["value"] == "***"), "{frame}");
    };

    assert_mcp_redacted(&sent(&eng, &s.id, "session/new"));

    // Also verify Redactor catches JSON-escaped and plain long MCP secrets echoed back in FrameIn
    eng.prompt(&s.id, &format!("echo {bearer_secret} and db_pw_secret_8888")).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;

    // Verify session/load and session/fork also redact MCP credentials in SQLite
    eng.close_session(&s.id).await.unwrap();
    eng.reopen_session(&s.id).await.unwrap();
    assert_mcp_redacted(&sent(&eng, &s.id, "session/load"));
    eng.close_session(&s.id).await.unwrap();

    let forked = eng.fork_session(&s.id, true).await.unwrap();
    assert_mcp_redacted(&sent(&eng, &forked.id, "session/fork"));
    eng.close_session(&forked.id).await.unwrap();

    let bearer_escaped = serde_json::to_string(bearer_secret).unwrap();
    let bearer_escaped_inner = &bearer_escaped[1..bearer_escaped.len() - 1];
    for sid in [&s.id, &forked.id] {
        let events = eng.store().events(sid, None, 1000).unwrap();
        assert!(events.iter().any(|e| e.payload.contains("missing-auth")), "missing secret notice should be recorded for {sid}");
        for ev in &events {
            if ev.kind == plyfold_store::EventKind::FrameOut || ev.kind == plyfold_store::EventKind::FrameIn {
                assert!(!ev.payload.contains(bearer_secret), "leaked bearer secret in {:?}: {}", ev.kind, ev.payload);
                assert!(!ev.payload.contains(bearer_escaped_inner), "leaked escaped bearer secret in {:?}: {}", ev.kind, ev.payload);
                assert!(!ev.payload.contains("db_pw_secret_8888"), "leaked env secret in {:?}: {}", ev.kind, ev.payload);
                assert!(!ev.payload.contains("\"ab12\""), "leaked short header secret in {:?}: {}", ev.kind, ev.payload);
            }
        }
    }
}

#[tokio::test]
async fn subagent_lifecycle_routes_child_updates_without_polluting_parent_info() {
    use plyfold_core::SubagentState;

    let base = tmp("subagent-lifecycle");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    eng.enable_subagents();
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "Subagent parent".into(), repo, worktree: false, ..Default::default() }).await.unwrap();

    let before_info = eng.session_info(&s.id).unwrap();
    eng.prompt(&s.id, "subagent").await.unwrap();

    let mut subagent_id: Option<String> = None;
    let mut saw_running = false;
    let mut saw_idle = false;
    let mut saw_child_tool = false;
    let mut saw_child_text = false;
    let mut saw_child_model = false;
    let mut saw_child_mode = false;

    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            match rx.recv().await.unwrap() {
                EngineEvent::SubagentUpdated { session_id, subagent } if session_id == s.id => {
                    subagent_id = Some(subagent.id.clone());
                    if subagent.state == SubagentState::Running {
                        saw_running = true;
                        assert!(subagent.can_cancel);
                    }
                    if subagent.state == SubagentState::Idle {
                        saw_idle = true;
                        assert_eq!(subagent.stop_reason.as_deref(), Some("end_turn"));
                    }
                    if subagent.model.as_deref() == Some("mock-small") {
                        saw_child_model = true;
                    }
                    if subagent.mode.as_deref() == Some("plan") {
                        saw_child_mode = true;
                    }
                }
                EngineEvent::SubagentUpdate { session_id, subagent_id: cid, update } if session_id == s.id => {
                    assert!(!cid.is_empty());
                    match update["sessionUpdate"].as_str() {
                        Some("tool_call") => saw_child_tool = true,
                        Some("agent_message_chunk") => saw_child_text = true,
                        _ => {}
                    }
                }
                EngineEvent::TurnEnded { session_id, .. } if session_id == s.id => break,
                _ => {}
            }
        }
    })
    .await
    .expect("subagent turn did not complete");

    assert!(subagent_id.is_some());
    assert!(saw_running, "expected running subagent state");
    assert!(saw_idle, "expected idle subagent state");
    assert!(saw_child_tool, "expected child tool_call routed to SubagentUpdate");
    assert!(saw_child_text, "expected child agent_message_chunk routed to SubagentUpdate");
    assert!(saw_child_model, "expected child model extracted from child config_option_update");
    assert!(saw_child_mode, "expected child mode extracted from child config_option_update");

    // Child's config_option_update must not overwrite parent session_info.
    let after_info = eng.session_info(&s.id).unwrap();
    assert_eq!(before_info.config, after_info.config);

    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn subagent_permission_tags_subagent_id_and_resolves() {
    let base = tmp("subagent-permission");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    eng.enable_subagents();
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "Subagent perm".into(), repo, worktree: false, ..Default::default() }).await.unwrap();

    eng.prompt(&s.id, "subagent permission").await.unwrap();

    let (perm_id, sub_id) = match wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if session_id == &s.id)).await {
        EngineEvent::PermissionRequested { permission_id, subagent_id, .. } => (permission_id, subagent_id),
        _ => unreachable!(),
    };
    let sub_id = sub_id.expect("child permission request must carry subagent_id");

    eng.respond_permission(&s.id, &perm_id, Some("allow_once")).await.unwrap();

    let resolved = wait_for(
        &mut rx,
        |e| matches!(e, EngineEvent::PermissionResolved { session_id, permission_id, .. } if session_id == &s.id && permission_id == &perm_id),
    )
    .await;
    match resolved {
        EngineEvent::PermissionResolved { subagent_id, .. } => assert_eq!(subagent_id.as_deref(), Some(sub_id.as_str())),
        _ => unreachable!(),
    }

    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn subagent_cancel_stops_only_child_and_rejects_unknown() {
    use plyfold_core::{CoreError, SubagentState};

    let base = tmp("subagent-cancel");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    eng.enable_subagents();
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "Subagent cancel".into(), repo, worktree: false, ..Default::default() }).await.unwrap();

    eng.prompt(&s.id, "subagent hang").await.unwrap();

    let sub_id = match wait_for(
        &mut rx,
        |e| matches!(e, EngineEvent::SubagentUpdated { session_id, subagent } if session_id == &s.id && subagent.state == SubagentState::Running),
    )
    .await
    {
        EngineEvent::SubagentUpdated { subagent, .. } => subagent.id,
        _ => unreachable!(),
    };

    assert!(matches!(eng.cancel_subagent(&s.id, "nonexistent").await, Err(CoreError::SubagentCancelUnsupported)));

    eng.cancel_subagent(&s.id, &sub_id).await.unwrap();

    let cancelled = wait_for(
        &mut rx,
        |e| matches!(e, EngineEvent::SubagentUpdated { session_id, subagent } if session_id == &s.id && subagent.id == sub_id && subagent.state == SubagentState::Idle),
    )
    .await;
    match cancelled {
        EngineEvent::SubagentUpdated { subagent, .. } => assert_eq!(subagent.stop_reason.as_deref(), Some("cancelled")),
        _ => unreachable!(),
    }

    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn subagent_air_waiting_generation_and_handback() {
    use plyfold_core::SubagentState;

    let base = tmp("subagent-air");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&base.join("state"), 60_000);
    eng.enable_subagents();
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "Subagent AIR".into(), repo, worktree: false, ..Default::default() }).await.unwrap();

    eng.prompt(&s.id, "subagent air").await.unwrap();

    let mut seen_ids = std::collections::HashSet::new();
    let mut states = Vec::new();
    let mut saw_handed_back = false;
    let mut last_title = None;
    let mut last_description = None;

    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            match rx.recv().await.unwrap() {
                EngineEvent::SubagentUpdated { session_id, subagent } if session_id == s.id => {
                    seen_ids.insert(subagent.id.clone());
                    states.push(subagent.state);
                    if subagent.handed_back {
                        saw_handed_back = true;
                    }
                    last_title = subagent.title;
                    last_description = subagent.description;
                }
                EngineEvent::SubagentUpdate { session_id, subagent_id, .. } if session_id == s.id => {
                    assert!(!subagent_id.contains(":generation:"), "child updates must be routed by canonical subagent_id, got {subagent_id}");
                    seen_ids.insert(subagent_id);
                }
                EngineEvent::TurnEnded { session_id, .. } if session_id == s.id => break,
                _ => {}
            }
        }
    })
    .await
    .expect("AIR subagent turn did not complete");

    assert_eq!(seen_ids.len(), 1, "generation:2 must consolidate into one canonical subagent id: {seen_ids:?}");
    assert!(states.contains(&SubagentState::Running), "expected Running state in {states:?}");
    assert!(states.contains(&SubagentState::Waiting), "expected Waiting state while async task was active in {states:?}");
    assert_eq!(states.last(), Some(&SubagentState::Idle), "expected final Idle state in {states:?}");
    assert!(saw_handed_back, "expected handed_back=true after SubagentHandback");
    assert_eq!(last_title.as_deref(), Some("AIR analyst"));
    assert_eq!(last_description.as_deref(), Some("Wait for background shell then report"));

    eng.close_session(&s.id).await.unwrap();
}

fn delegate_request(profile: &str, prompt: &str, wait: Option<u64>) -> plyfold_core::delegate::DelegateRequest {
    serde_json::from_value(serde_json::json!({ "profile": profile, "prompt": prompt, "wait_seconds": wait })).unwrap()
}

fn full_access_request() -> plyfold_core::delegate::DelegateRequest {
    let mut req = delegate_request("mock", "permission run-test", Some(30));
    req.access = plyfold_store::Access::FullAccess;
    req
}

#[tokio::test]
async fn delegate_starts_another_profile_in_its_own_worktree_and_returns_its_answer() {
    use plyfold_core::delegate::DelegateStatus;
    let root = tmp("delegate");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();

    let done = eng.delegate(&parent.id, delegate_request("mock-keyed", "summarize the parser", None)).await.unwrap();
    assert_eq!(done.status, DelegateStatus::Done);
    assert_eq!(done.answer.as_deref(), Some("echo: summarize the parser"));
    assert_eq!(done.profile, "mock-keyed");
    assert!(done.branch.is_some(), "a worktree of its own");
    let child = eng.store().get_session(&done.session).unwrap();
    assert_eq!(child.delegate_of.as_deref(), Some(parent.id.as_str()));
    assert_ne!(child.worktree_path, None);

    // read_result pages through the same answer, and reads the next turn's once the log grows
    assert_eq!(eng.readable_result(&parent.id, &child.id).unwrap(), "echo: summarize the parser");
    assert_eq!(eng.readable_result(&parent.id, &child.id).unwrap(), "echo: summarize the parser");
    let mut rx = eng.subscribe();
    eng.prompt(&child.id, "and the lexer").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { session_id, status, .. } if *session_id == child.id && *status == Status::Idle)).await;
    assert_eq!(eng.readable_result(&parent.id, &child.id).unwrap(), "echo: and the lexer");

    // No delegating from a delegated session, and only known profiles
    assert!(eng.delegate(&child.id, delegate_request("mock", "again", None)).await.is_err());
    assert!(eng.delegate(&parent.id, delegate_request("nope", "x", None)).await.is_err());
    eng.close_session(&child.id).await.unwrap();
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn a_delegated_session_is_answered_by_its_access_and_keeps_its_mode() {
    use plyfold_core::delegate::DelegateStatus;
    let root = tmp("delegate-access");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();

    // By default it only edits: a command is declined, and nothing waits for the person
    let default = eng.delegate(&parent.id, delegate_request("mock", "permission run-test", Some(30))).await.unwrap();
    assert_eq!(default.status, DelegateStatus::Done);
    assert!(default.answer.as_deref().unwrap_or_default().contains("permission rejected"), "{:?}", default.answer);

    // With full access, which the mode of the session that asks already has, Plyfold allows it
    eng.set_by_category(&parent.id, plyfold_core::Category::Mode, "bypassPermissions").await.unwrap();
    let mut rx = eng.subscribe();
    let run = eng.delegate(&parent.id, full_access_request()).await.unwrap();
    while let Ok(e) = rx.try_recv() {
        assert!(!matches!(e, EngineEvent::PermissionRequested { .. }), "a card where the mode never asks");
    }
    assert_eq!(run.status, DelegateStatus::Done);
    assert!(run.answer.as_deref().unwrap_or_default().contains("ran cargo test"), "{:?}", run.answer);
    // Its mode stays the one that asks, so the answers keep applying
    assert!(eng.session_info(&run.session).unwrap().mode_locked);
    assert!(eng.set_by_category(&run.session, plyfold_core::Category::Mode, "default").await.is_err());

    // Given only editing, a command is declined
    let mut req = delegate_request("mock", "permission run-test", Some(30));
    req.access = plyfold_store::Access::WorkspaceWrite;
    let edit = eng.delegate(&parent.id, req).await.unwrap();
    assert_eq!(edit.status, DelegateStatus::Done);
    assert!(edit.answer.as_deref().unwrap_or_default().contains("permission rejected"), "{:?}", edit.answer);

    // The level above full access is the person's to choose: refused even where the mode never asks
    let mut above = delegate_request("mock", "permission run-test", Some(30));
    above.access = plyfold_store::Access::Unrestricted;
    assert!(eng.delegate(&parent.id, above).await.unwrap_err().to_string().contains("Only the person"));

    // An everyday session's mode is still the person's
    assert!(!eng.session_info(&parent.id).unwrap().mode_locked);
    for id in [&default.session, &run.session, &edit.session, &parent.id] {
        eng.close_session(id).await.unwrap();
    }
}

#[tokio::test]
async fn full_access_for_a_delegated_session_needs_the_persons_agreement_for_each_call() {
    let root = tmp("delegate-agree");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let children = || eng.store().list_sessions().unwrap().into_iter().filter(|s| s.delegate_of.is_some()).count();
    let ask = || {
        let (eng, parent) = (eng.clone(), parent.id.clone());
        tokio::spawn(async move { eng.delegate(&parent, full_access_request()).await })
    };
    let mut rx = eng.subscribe();
    let asked = |e: &EngineEvent| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if *session_id == parent.id);

    // Nobody to ask outside a turn
    assert!(ask().await.unwrap().is_err());
    eng.prompt(&parent.id, "hang").await.unwrap();

    // What would be refused anyway is refused without a question
    let mut unknown = full_access_request();
    unknown.profile = "nope".into();
    assert!(eng.delegate(&parent.id, unknown).await.is_err());
    assert!(eng.waiting().is_empty());

    // Declined: nothing starts, and the agent is told what it can do instead
    let call = ask();
    let EngineEvent::PermissionRequested { permission_id, title, options, .. } = wait_for(&mut rx, asked).await else { unreachable!() };
    assert!(title.contains("mock") && title.contains("permission run-test"), "{title}");
    assert_eq!(options.iter().map(|o| o.kind.as_str()).collect::<Vec<_>>(), ["allow_once", "reject_once"]);
    assert_eq!(children(), 0, "nothing starts before the answer");
    eng.respond_permission(&parent.id, &permission_id, Some("reject")).await.unwrap();
    let refusal = call.await.unwrap().unwrap_err().to_string();
    assert!(refusal.contains("workspace_write"), "{refusal}");
    assert_eq!(children(), 0);

    // Allowed: it runs commands. The next call asks again
    for _ in 0..2 {
        let call = ask();
        let EngineEvent::PermissionRequested { permission_id, .. } = wait_for(&mut rx, asked).await else { unreachable!() };
        eng.respond_permission(&parent.id, &permission_id, Some("allow")).await.unwrap();
        let run = call.await.unwrap().unwrap();
        assert!(run.answer.as_deref().unwrap_or_default().contains("ran cargo test"), "{:?}", run.answer);
        eng.close_session(&run.session).await.unwrap();
    }
    assert_eq!(children(), 2);

    // Stopping the turn is no agreement
    let call = ask();
    wait_for(&mut rx, asked).await;
    eng.cancel(&parent.id).await.unwrap();
    assert!(call.await.unwrap().is_err());
    assert_eq!(children(), 2);
    assert!(eng.waiting().is_empty());
    eng.close_session(&parent.id).await.unwrap();
}

/// What an agent says its mode is does not stand in for the person's choice
#[tokio::test]
async fn a_mode_only_the_agent_reports_does_not_agree_to_full_access() {
    let root = tmp("delegate-claim");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();
    let shown = |mode: &str| {
        let info = eng.session_info(&parent.id).unwrap();
        assert_eq!(info.option(plyfold_core::Category::Mode).unwrap().current.as_deref(), Some(mode));
    };
    let asks = async |rx: &mut tokio::sync::broadcast::Receiver<EngineEvent>, prompt: &str| {
        eng.prompt(&parent.id, prompt).await.unwrap();
        // The agent says its mode, then this: before it the mode is still the last one
        wait_for(
            rx,
            |e| matches!(e, EngineEvent::Update { session_id, update } if *session_id == parent.id && update["sessionUpdate"] == "agent_message_chunk"),
        )
        .await;
        let asker = {
            let (eng, parent) = (eng.clone(), parent.id.clone());
            tokio::spawn(async move { eng.delegate(&parent, full_access_request()).await })
        };
        wait_for(rx, |e| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if *session_id == parent.id)).await;
        eng.cancel(&parent.id).await.unwrap();
        assert!(asker.await.unwrap().is_err());
        wait_for(rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if *session_id == parent.id)).await;
    };

    asks(&mut rx, "claim-mode bypassPermissions hang").await;
    shown("bypassPermissions");
    // Chosen by the person, and then left by the agent
    eng.set_by_category(&parent.id, plyfold_core::Category::Mode, "bypassPermissions").await.unwrap();
    asks(&mut rx, "claim-mode default hang").await;
    shown("default");
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_delegate_without_a_question_runs_nothing_even_if_the_first_commit_comes_meanwhile() {
    let root = tmp("delegate-first-commit");
    let eng = engine(&root.join("state"), 60_000);
    // Somewhere in these moments the commit falls between the look at the repository and the start of the session
    for ms in [6, 9, 12, 15, 18, 24] {
        let repo = root.join(format!("repo-{ms}"));
        std::fs::create_dir_all(&repo).unwrap();
        assert!(Command::new("git").args(["init", "-q", "-b", "main"]).current_dir(&repo).status().unwrap().success());
        let parent = eng
            .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
            .await
            .unwrap();
        let call = tokio::spawn({
            let (eng, parent) = (eng.clone(), parent.id.clone());
            async move { eng.delegate(&parent, full_access_request()).await }
        });
        tokio::time::sleep(Duration::from_millis(ms)).await;
        git_repo(&repo);
        if let Ok(run) = call.await.unwrap() {
            assert!(run.answer.as_deref().unwrap_or_default().contains("permission rejected"), "{ms} ms: {:?}", run.answer);
            eng.close_session(&run.session).await.unwrap();
        }
        eng.close_session(&parent.id).await.unwrap();
    }
}

#[tokio::test]
async fn an_agents_own_card_for_a_full_access_delegate_counts_once() {
    let root = tmp("delegate-agree-own");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();
    let asked = |e: &EngineEvent| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if *session_id == parent.id);

    // The agent asks before it calls the tool: its card says what the call means, not the tool's name
    eng.prompt(&parent.id, "permission ask-delegate then hang").await.unwrap();
    let EngineEvent::PermissionRequested { permission_id, title, .. } = wait_for(&mut rx, asked).await else { unreachable!() };
    assert!(!title.contains("plyfold-mailbox") && title.contains("permission run-test"), "{title}");
    eng.respond_permission(&parent.id, &permission_id, Some("allow")).await.unwrap();

    // Another call than the one allowed asks for itself, and leaves the agreement alone
    let mut other = full_access_request();
    other.prompt = "permission run-test and more".into();
    let call = tokio::spawn({
        let (eng, parent) = (eng.clone(), parent.id.clone());
        async move { eng.delegate(&parent, other).await }
    });
    let EngineEvent::PermissionRequested { permission_id, .. } = wait_for(&mut rx, asked).await else { unreachable!() };
    eng.respond_permission(&parent.id, &permission_id, Some("reject")).await.unwrap();
    assert!(call.await.unwrap().is_err());

    // The call it allowed starts without a second card
    let run = eng.delegate(&parent.id, full_access_request()).await.unwrap();
    assert!(run.answer.as_deref().unwrap_or_default().contains("ran cargo test"), "{:?}", run.answer);
    while let Ok(e) = rx.try_recv() {
        assert!(!asked(&e), "asked twice for one call");
    }

    // Once: the same call again asks
    let call = tokio::spawn({
        let (eng, parent) = (eng.clone(), parent.id.clone());
        async move { eng.delegate(&parent, full_access_request()).await }
    });
    wait_for(&mut rx, asked).await;
    // Switching to a mode that never asks answers it, like any request that waits
    eng.set_by_category(&parent.id, plyfold_core::Category::Mode, "bypassPermissions").await.unwrap();
    let again = call.await.unwrap().unwrap();
    for id in [&run.session, &again.session, &parent.id] {
        eng.close_session(id).await.unwrap();
    }
}

#[tokio::test]
async fn delegate_hands_a_late_answer_back_as_a_message() {
    use plyfold_core::delegate::DelegateStatus;
    let root = tmp("delegate-late");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();

    // "silent" keeps the mock quiet for a few seconds, longer than the zero-second wait
    let started = eng.delegate(&parent.id, delegate_request("mock", "silent then answer", Some(0))).await.unwrap();
    assert_eq!(started.status, DelegateStatus::Running);
    // The answer arrives in the parent as a reply from the child, which starts a turn there
    let parent_id = parent.id.clone();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(EngineEvent::TurnEnded { session_id, .. }) = rx.recv().await
                && session_id == parent_id
            {
                break;
            }
        }
    })
    .await
    .expect("the answer was not handed back");
    let prompts: String = eng.store().events(&parent.id, None, 10_000).unwrap().into_iter().map(|e| e.payload).collect();
    assert!(prompts.contains("Plyfold reply from session") && prompts.contains(&started.session));
    eng.close_session(&started.session).await.unwrap();
    eng.close_session(&parent.id).await.unwrap();
}

/// The way to another computer, which is another engine here
struct Other(Engine);

impl plyfold_core::errand::Elsewhere for Other {
    fn start(&self, _: &str, errand: plyfold_core::errand::Errand) -> plyfold_core::errand::Reply<plyfold_core::delegate::DelegateResult> {
        let eng = self.0.clone();
        Box::pin(async move { eng.start_errand(errand).await.map_err(|e| plyfold_core::errand::ElsewhereError::Refused(e.to_string())) })
    }
    fn ended(&self, _: &str, session: &str) -> plyfold_core::errand::Reply<Option<plyfold_core::errand::ErrandEnd>> {
        let answer = self.0.errand_ended(session).map_err(|e| plyfold_core::errand::ElsewhereError::Refused(e.to_string()));
        Box::pin(async move { answer })
    }
    fn known_as(&self, computer: &str, session: &str) -> String {
        format!("pc-{computer}!{session}")
    }
}

#[tokio::test]
async fn work_goes_to_another_computer_only_by_the_persons_mention_and_once() {
    use plyfold_core::delegate::DelegateStatus;
    use plyfold_core::mailbox::MentionedProfile;
    let root = tmp("errand");
    let (here_repo, there_repo) = (root.join("here/app"), root.join("there/copy"));
    for (repo, url) in [(&here_repo, "https://me@github.com/me/app.git"), (&there_repo, "git@GitHub.com:me/app")] {
        std::fs::create_dir_all(repo).unwrap();
        git_repo(repo);
        assert!(std::process::Command::new("git").args(["remote", "add", "origin", url]).current_dir(repo).status().unwrap().success());
    }
    let (eng, other) = (engine(&root.join("a"), 60_000), engine(&root.join("b"), 60_000));
    eng.set_elsewhere(std::sync::Arc::new(Other(other.clone())));
    let start =
        |repo: &std::path::Path| StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.into(), worktree: false, ..Default::default() };
    let parent = eng.start_session(start(&here_repo)).await.unwrap();
    let bystander = eng.start_session(start(&here_repo)).await.unwrap();

    // The same repository there, whatever its folder is called; a computer that has no session in it does not know it
    let origin = plyfold_worktree::origin_key(&here_repo);
    assert!(other.errand_place("mock", origin.as_deref(), "app").is_err());
    let known = other.start_session(start(&there_repo)).await.unwrap();
    let (agent, repo) = other.errand_place("mock", origin.as_deref(), "app").unwrap();
    assert!(other.errand_place("nope", origin.as_deref(), "app").is_err() && other.errand_place("mock", Some("github.com/me/else"), "copy").is_err());

    // A computer the agent makes up is refused
    let ask = |computer: &str| {
        let mut req = delegate_request("mock-keyed", "say hello", None);
        req.computer = Some(computer.into());
        req
    };
    assert!(eng.delegate(&parent.id, ask("mini")).await.is_err());

    let place = plyfold_core::errand::Place { computer: "aa".into(), computer_name: "mini".into(), profile: "mock".into(), agent, repo };
    let handle = eng.grant_errand(&parent.id, place).unwrap();
    let named = |name: &str| [MentionedProfile { name: name.into(), address: "mini-Mock".into(), computer: Some(handle.clone()) }];
    let prompt = eng.prepare_profile_task(&parent.id, &named("mock"), "@mini-Mock say hello").unwrap();
    assert!(prompt.contains(&handle) && prompt.contains("pass that value as computer"), "{prompt}");
    assert!(eng.prepare_profile_task(&parent.id, &named("mock-keyed"), "x").is_err());
    assert!(eng.delegate(&bystander.id, ask(&handle)).await.is_err(), "another session's agent cannot use it");

    let mut rx = eng.subscribe();
    let started = eng.delegate(&parent.id, ask(&handle)).await.unwrap();
    assert_eq!((started.status, started.computer.as_deref()), (DelegateStatus::Running, Some("mini")));
    assert_eq!(started.started_from, plyfold_worktree::head(&there_repo));
    assert!(eng.delegate(&parent.id, ask(&handle)).await.is_err(), "once");
    // It is a session of the other one, with the profile the person named whatever the agent asked for
    let id = started.session.strip_prefix("pc-aa!").unwrap();
    let child = other.store().get_session(id).unwrap();
    assert_eq!((child.profile.as_str(), child.delegate_of), ("mock", Some(format!("elsewhere:{}", parent.id))));
    assert!(child.worktree_path.is_some() && other.errand_ended(&known.id).is_err());

    tokio::time::timeout(Duration::from_secs(30), wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if *session_id == parent.id)))
        .await
        .expect("the answer was not handed back");
    let prompts: String = eng.store().events(&parent.id, None, 10_000).unwrap().into_iter().map(|e| e.payload).collect();
    assert!(
        prompts.contains("Plyfold reply from session")
            && prompts.contains("echo: say hello")
            && prompts.contains("it cannot be messaged")
            && prompts.contains("started_from")
    );
    assert_eq!(eng.readable_result(&parent.id, &started.session).unwrap(), "echo: say hello");
    assert!(eng.readable_result(&bystander.id, &started.session).is_err());
    for (e, id) in [(&eng, &parent.id), (&eng, &bystander.id), (&other, &known.id), (&other, &id.to_string())] {
        e.close_session(id).await.unwrap();
    }
}

fn workflow_request(script: &str) -> plyfold_core::workflow::WorkflowRequest {
    serde_json::from_value(serde_json::json!({ "script": script, "title": "fan out", "inputs": { "files": ["a.rs", "b.rs", "c.rs"] }, "concurrency": 2 }))
        .unwrap()
}

#[tokio::test]
async fn a_workflow_waits_for_approval_runs_sessions_and_hands_its_result_back() {
    use plyfold_store::WorkflowStatus;
    let root = tmp("workflow");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();

    let script = r#"
        plyfold.phase("Fan out");
        const results = await Promise.all(inputs.files.map((f) => plyfold.agent({ prompt: `check ${f}`, profile: "mock-keyed" })));
        plyfold.log("done", results.length);
        return { answers: results.map((r) => r.text), statuses: results.map((r) => r.status), sessions: results.map((r) => r.session) };
    "#;
    let w = eng.request_workflow(&parent.id, workflow_request(script)).await.unwrap();
    assert_eq!(w.status, WorkflowStatus::Pending);
    // Nothing runs before the person allows it
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(eng.store().get_workflow(&w.id).unwrap().agents.is_empty());
    eng.approve_workflow(&w.id, None).unwrap();
    assert!(eng.approve_workflow(&w.id, None).is_err(), "only once");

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
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    let result = done.result.clone().unwrap();
    assert_eq!(result["answers"], serde_json::json!(["echo: check a.rs", "echo: check b.rs", "echo: check c.rs"]));
    assert_eq!(done.phase.as_deref(), Some("Fan out"));
    assert_eq!(done.log, vec!["done 3".to_string()]);
    assert_eq!(done.agents.len(), 3);
    for agent in &done.agents {
        assert_eq!(agent.phase.as_deref(), Some("Fan out"));
        assert!(agent.prompt.starts_with("check "));
        assert!(agent.started_at.is_some() && agent.finished_at >= agent.started_at);
    }
    let activity = eng.workflow_activity(&done.id).unwrap();
    assert_eq!(activity.len(), 3);
    // The running token count matches a full read of the sessions' usage
    let sessions: Vec<&str> = done.agents.iter().map(|a| a.session.as_str()).collect();
    let events: Vec<_> = eng.store().usage_events(0).unwrap().into_iter().filter(|e| sessions.contains(&e.session_id.as_str())).collect();
    let full: u64 = plyfold_core::usage::summarize(&events, 0).iter().map(|u| u.input.unwrap_or(0) + u.output.unwrap_or(0)).sum();
    assert!(full > 0);
    assert_eq!(done.tokens, full);
    // A session's agent stops once its turn is over
    for agent in &done.agents {
        assert_eq!(eng.store().get_session(&agent.session).unwrap().status, plyfold_store::SessionStatus::Closed);
    }
    for id in done.agents.iter().map(|a| &a.session) {
        let child = eng.store().get_session(id).unwrap();
        assert_eq!(child.delegate_of.as_deref(), Some(parent.id.as_str()));
        assert_eq!(child.profile, "mock-keyed");
        // No workflows from a session a workflow started
        assert!(eng.request_workflow(id, workflow_request("return 1;")).await.is_err());
    }

    // The result arrives in the parent as a message, which starts a turn there
    let parent_id = parent.id.clone();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(EngineEvent::TurnEnded { session_id, .. }) = rx.recv().await
                && session_id == parent_id
            {
                break;
            }
        }
    })
    .await
    .expect("the result was not handed back");
    let prompts: String = eng.store().events(&parent.id, None, 10_000).unwrap().into_iter().map(|e| e.payload).collect();
    assert!(prompts.contains("Workflow: fan out") && prompts.contains("echo: check b.rs"));
    for id in done.agents.iter().map(|a| &a.session) {
        eng.close_session(id).await.unwrap();
    }
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn long_answers_reach_the_script_whole_and_the_asker_in_pages() {
    use plyfold_core::delegate::{MAX_ANSWER, page};
    let root = tmp("workflow-long");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let other = eng
        .start_session(StartSession { profile: "mock".into(), title: "other".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();

    // The mock answers "echo: " and the prompt: 50,006 bytes, more than fits in the asker's context at once
    let script = r#"
        const r = await plyfold.agent({ prompt: "x".repeat(50000), profile: "mock-keyed" });
        return { length: r.text.length, text: r.text };
    "#;
    let w = eng.request_workflow(&parent.id, workflow_request(script)).await.unwrap();
    // Not readable before it has finished
    assert!(eng.readable_result(&parent.id, &w.id).is_err());
    eng.approve_workflow(&w.id, None).unwrap();
    let parent_id = parent.id.clone();
    let mut done = None;
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            match rx.recv().await {
                Ok(EngineEvent::Workflow { workflow }) if workflow.id == w.id && workflow.status.finished() => done = Some(workflow),
                Ok(EngineEvent::TurnEnded { session_id, .. }) if session_id == parent_id && done.is_some() => break,
                _ => {}
            }
        }
    })
    .await
    .expect("the result was not handed back");
    let done = done.unwrap();
    // The script got the whole answer
    assert_eq!(done.result.as_ref().unwrap()["length"], 50_006);

    // The asker got the start and a note on how to read the rest
    let prompts: String = eng.store().events(&parent.id, None, 10_000).unwrap().into_iter().map(|e| e.payload).collect();
    assert!(prompts.contains(&format!("call read_result with id \\\"{}\\\"", w.id)), "no cut note");
    let full = eng.readable_result(&parent.id, &w.id).unwrap();
    assert!(full.len() > MAX_ANSWER && full.contains(&"x".repeat(50_000)));
    // Paging through it gives it back whole
    let mut read = String::new();
    let mut offset = 0;
    loop {
        let p = page(&full, offset, MAX_ANSWER);
        read.push_str(p["text"].as_str().unwrap());
        match p["next_offset"].as_u64() {
            Some(next) => offset = next as usize,
            None => break,
        }
    }
    assert_eq!(read, full);
    // A child's answer by its session id, and only for the session that asked
    let child = &done.agents[0].session;
    assert_eq!(eng.readable_result(&parent.id, child).unwrap().len(), 50_006);
    assert!(eng.readable_result(&other.id, &w.id).is_err());
    assert!(eng.readable_result(&other.id, child).is_err());
    eng.close_session(child).await.unwrap();
    eng.close_session(&other.id).await.unwrap();
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn a_denied_or_stopped_workflow_reports_so() {
    use plyfold_store::WorkflowStatus;
    let root = tmp("workflow-stop");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();

    let denied = eng.request_workflow(&parent.id, workflow_request("await plyfold.agent({ prompt: \"x\" }); return 1;")).await.unwrap();
    // One waiting request per session
    assert!(eng.request_workflow(&parent.id, workflow_request("await plyfold.agent({ prompt: \"x\" }); return 2;")).await.is_err());
    // A call waiting for the person: nothing yet within the wait, then their answer as soon as it comes
    assert_eq!(eng.await_workflow_decision(&denied.id, Duration::from_millis(100)).await.unwrap(), WorkflowStatus::Pending);
    let deciding = {
        let eng = eng.clone();
        let id = denied.id.clone();
        tokio::spawn(async move { eng.await_workflow_decision(&id, Duration::from_secs(30)).await.unwrap() })
    };
    tokio::time::sleep(Duration::from_millis(100)).await;
    eng.deny_workflow(&denied.id).await.unwrap();
    assert_eq!(tokio::time::timeout(Duration::from_secs(5), deciding).await.unwrap().unwrap(), WorkflowStatus::Denied);
    assert_eq!(eng.store().get_workflow(&denied.id).unwrap().status, WorkflowStatus::Denied);
    assert!(eng.approve_workflow(&denied.id, None).is_err());

    // "silent" keeps the mock busy for a few seconds
    let w = eng.request_workflow(&parent.id, workflow_request(r#"await plyfold.agent({ prompt: "silent then answer" }); return "finished";"#)).await.unwrap();
    let mut rx = eng.subscribe();
    eng.approve_workflow(&w.id, None).unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        while eng.store().get_workflow(&w.id).unwrap().agents.iter().all(|a| a.queued()) {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("no session started");
    eng.stop_workflow(&w.id).await.unwrap();
    let stopped = tokio::time::timeout(Duration::from_secs(30), async {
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
    .expect("the workflow did not stop");
    assert_eq!(stopped.status, WorkflowStatus::Stopped);
    for id in stopped.agents.iter().map(|a| &a.session) {
        let _ = eng.close_session(id).await;
    }
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn a_turn_the_agent_starts_on_its_own_shows_as_work_and_ends() {
    let base = tmp("autonomous");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();
    eng.prompt(&s.id, "start a background job autonomous").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    wait_for(&mut rx, |e| is_status(e, Status::Idle)).await;
    // The agent wakes up without a prompt: working, with the turn clock running, then a normal turn end
    wait_for(&mut rx, |e| is_status(e, Status::Working)).await;
    assert!(eng.session_info(&s.id).unwrap().live.is_some(), "the turn clock runs");
    let ended = wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    assert!(matches!(ended, EngineEvent::TurnEnded { stop_reason: Some(ref r), error: None, .. } if r == "end_turn"));
    wait_for(&mut rx, |e| is_status(e, Status::Idle)).await;
    // And the next prompt goes in as usual
    eng.prompt(&s.id, "after").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn a_prompt_goes_in_while_a_turn_the_agent_started_itself_hangs() {
    let base = tmp("autonomous-hang");
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();
    eng.prompt(&s.id, "start a background job autonomous-hang").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    wait_for(&mut rx, |e| is_status(e, Status::Idle)).await;
    // The agent starts a turn of its own and never ends it
    wait_for(&mut rx, |e| is_status(e, Status::Working)).await;
    // The person's prompt is not refused: the hanging turn is ended as stopped, and the prompt runs
    eng.prompt(&s.id, "are you there").await.unwrap();
    let yielded = wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    assert!(matches!(yielded, EngineEvent::TurnEnded { stop_reason: Some(ref r), .. } if r == "cancelled"));
    let answered = wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { .. })).await;
    assert!(matches!(answered, EngineEvent::TurnEnded { stop_reason: Some(ref r), error: None, .. } if r == "end_turn"));
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn sessions_a_finished_workflow_did_not_wait_for_are_stopped() {
    use plyfold_store::WorkflowStatus;
    let root = tmp("workflow-unawaited");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    // Two places: the first two start, the third waits for one and must give up when the program ends
    let mut req = workflow_request(
        r#"for (let i = 0; i < 3; i++) plyfold.agent({ prompt: "silent then answer" }).catch(() => {}); await new Promise((r) => r()); return "early";"#,
    );
    req.concurrency = Some(2);
    let w = eng.request_workflow(&parent.id, req).await.unwrap();
    eng.approve_workflow(&w.id, None).unwrap();
    let done = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let w = eng.store().get_workflow(&w.id).unwrap();
            if w.status.finished() {
                break w;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the workflow did not finish");
    assert_eq!(done.status, WorkflowStatus::Done);
    // Nothing keeps working after it, and nothing more starts
    tokio::time::sleep(Duration::from_secs(1)).await;
    let after = eng.store().get_workflow(&w.id).unwrap();
    for agent in after.agents.iter().filter(|a| !a.queued()) {
        let status = eng.store().get_session(&agent.session).unwrap().status;
        assert!(
            !matches!(
                status,
                plyfold_store::SessionStatus::Starting | plyfold_store::SessionStatus::Working | plyfold_store::SessionStatus::AwaitingPermission
            ),
            "{status:?}"
        );
    }
    assert!(after.agents.len() <= 2, "{} sessions", after.agents.len());
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_idle_session_is_suspended_and_wakes_on_the_next_prompt() {
    let base = tmp("suspend");
    git_repo(&base);
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let idle = eng
        .start_session(StartSession { profile: "mock".into(), title: "idle".into(), repo: base.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    eng.prompt(&idle.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &idle.id)).await;
    let busy = eng
        .start_session(StartSession { profile: "mock".into(), title: "busy".into(), repo: base.clone(), worktree: true, ..Default::default() })
        .await
        .unwrap();
    eng.prompt(&busy.id, "hang").await.unwrap();

    // Off by default
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert!(eng.suspend_idle_now().is_empty());

    eng.set_suspend_after(Some(Duration::from_millis(1)));
    tokio::time::sleep(Duration::from_millis(20)).await;
    // The session in a turn keeps its agent
    assert_eq!(eng.suspend_idle_now(), vec![idle.id.clone()]);
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { session_id, status: Status::Suspended } if session_id == &idle.id)).await;
    assert!(!eng.is_running(&idle.id));
    assert!(eng.is_running(&busy.id));

    // The next prompt reopens it and runs
    eng.set_suspend_after(None);
    eng.prompt(&idle.id, "hello again").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, error: None, .. } if session_id == &idle.id)).await;
    assert!(eng.is_running(&idle.id));
    eng.cancel(&busy.id).await.unwrap();
}

#[tokio::test]
async fn a_session_is_suspended_by_hand_only_when_nothing_would_be_lost() {
    use plyfold_core::{CoreError, SuspendBlock};
    let base = tmp("suspend-by-hand");
    git_repo(&base);
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s = eng
        .start_session(StartSession { profile: "mock".into(), title: "hand".into(), repo: base.clone(), worktree: true, ..Default::default() })
        .await
        .unwrap();

    // Refused in a turn, and while a permission request waits (named as such, since that is what to act on)
    eng.prompt(&s.id, "hang").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { session_id, status: Status::Working } if session_id == &s.id)).await;
    assert!(matches!(eng.suspend_session(&s.id).await, Err(CoreError::CannotSuspend(SuspendBlock::Turn))));
    eng.cancel(&s.id).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;
    eng.prompt(&s.id, "permission").await.unwrap();
    let asked = wait_for(&mut rx, |e| matches!(e, EngineEvent::PermissionRequested { session_id, .. } if session_id == &s.id)).await;
    let EngineEvent::PermissionRequested { permission_id, .. } = asked else { unreachable!() };
    let refused = eng.suspend_session(&s.id).await;
    assert!(matches!(refused, Err(CoreError::CannotSuspend(SuspendBlock::Request))));
    assert!(!refused.unwrap_err().to_string().is_empty());
    assert!(eng.is_running(&s.id));
    eng.respond_permission(&s.id, &permission_id, None).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;

    // Idle: suspended at once, whatever the idle setting (off here)
    eng.suspend_session(&s.id).await.unwrap();
    assert!(!eng.is_running(&s.id));
    assert_eq!(eng.store().get_session(&s.id).unwrap().status, Status::Suspended);
    // Again: nothing to do
    eng.suspend_session(&s.id).await.unwrap();

    // Resuming reopens the same conversation
    let acp = eng.store().get_session(&s.id).unwrap().acp_session_id;
    eng.resume_session(&s.id).await.unwrap();
    assert!(eng.is_running(&s.id));
    assert_eq!(eng.store().get_session(&s.id).unwrap().acp_session_id, acp);
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn restarting_the_agent_keeps_the_conversation_and_is_refused_mid_turn() {
    use plyfold_core::{CoreError, SuspendBlock};
    let base = tmp("restart-agent");
    git_repo(&base);
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s = eng
        .start_session(StartSession { profile: "mock".into(), title: "restart".into(), repo: base.clone(), worktree: true, ..Default::default() })
        .await
        .unwrap();

    // Refused in a turn, with a message about restarting
    eng.prompt(&s.id, "hang").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { session_id, status: Status::Working } if session_id == &s.id)).await;
    let refused = eng.restart_session(&s.id).await;
    assert!(matches!(refused, Err(CoreError::CannotRestart(SuspendBlock::Turn))));
    assert!(!refused.unwrap_err().to_string().is_empty());
    eng.cancel(&s.id).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;

    // Idle, after a finished turn: the agent comes back on the same conversation
    eng.prompt(&s.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;
    let acp = eng.store().get_session(&s.id).unwrap().acp_session_id;
    eng.restart_session(&s.id).await.unwrap();
    assert!(eng.is_running(&s.id));
    assert_eq!(eng.store().get_session(&s.id).unwrap().acp_session_id, acp);

    // A suspended session is simply reopened
    eng.suspend_session(&s.id).await.unwrap();
    eng.restart_session(&s.id).await.unwrap();
    assert!(eng.is_running(&s.id));
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn a_session_in_a_folder_moves_to_another_and_keeps_its_conversation() {
    let base = tmp("cd");
    git_repo(&base);
    let other = base.join("other");
    std::fs::create_dir_all(&other).unwrap();
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s = eng
        .start_session(StartSession { profile: "mock".into(), title: "cd".into(), repo: base.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    eng.prompt(&s.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;
    let acp = eng.store().get_session(&s.id).unwrap().acp_session_id;

    assert!(matches!(eng.change_folder(&s.id, &base.join("missing").to_string_lossy()).await, Err(plyfold_core::CoreError::NoFolder(_))));
    let moved = eng.change_folder(&s.id, &other.to_string_lossy()).await.unwrap();
    assert_eq!(moved.repo_path.as_deref(), Some(plyfold_worktree::plain_canonical(&other).unwrap().to_string_lossy().as_ref()));
    assert!(moved.worktree_path.is_none());
    assert!(eng.is_running(&s.id));
    // The same conversation, reopened with session/load
    assert_eq!(moved.acp_session_id, acp);
    eng.prompt(&s.id, "hello again").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, error: None, .. } if session_id == &s.id)).await;

    // A session in a worktree keeps its folder
    let wt =
        eng.start_session(StartSession { profile: "mock".into(), title: "wt".into(), repo: base.clone(), worktree: true, ..Default::default() }).await.unwrap();
    assert!(matches!(eng.change_folder(&wt.id, &other.to_string_lossy()).await, Err(plyfold_core::CoreError::FolderFixed)));
}

/// The folder is read by git before and after every turn: not with settings an agent wrote into its worktree
#[tokio::test]
#[cfg(unix)]
async fn a_turn_does_not_run_git_in_a_worktree_whose_git_was_replaced() {
    let base = tmp("turn-replaced-git");
    git_repo(&base);
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s = eng
        .start_session(StartSession { profile: "mock".into(), title: "turn".into(), repo: base.clone(), worktree: true, ..Default::default() })
        .await
        .unwrap();
    let dir = std::path::PathBuf::from(s.worktree_path.clone().unwrap());
    let ran = base.join("ran.txt");
    std::fs::remove_file(dir.join(".git")).unwrap();
    git_repo(&dir);
    let filter = format!("echo ran >> '{}'; cat", ran.display());
    assert!(std::process::Command::new("git").args(["config", "filter.f.clean", &filter]).current_dir(&dir).status().unwrap().success());
    std::fs::write(dir.join(".gitattributes"), "* filter=f\n").unwrap();
    std::fs::write(dir.join("new.txt"), "x\n").unwrap();
    assert!(eng.verify_folder(&dir).is_err() && eng.verify_folder(&dir.join("src")).is_err());
    assert!(eng.verify_folder(&base).is_ok(), "the repository itself is the person's");

    eng.prompt(&s.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, error: None, .. } if session_id == &s.id)).await;
    assert!(!ran.exists(), "a filter from the replaced .git ran");
    eng.close_session(&s.id).await.unwrap();
}

#[tokio::test]
async fn a_turn_notes_what_it_changed_and_its_diff_can_be_read() {
    let base = tmp("turn-changes");
    git_repo(&base);
    let eng = engine(&base.join("state"), 60_000);
    let mut rx = eng.subscribe();
    let s = eng
        .start_session(StartSession { profile: "mock".into(), title: "turn".into(), repo: base.clone(), worktree: true, ..Default::default() })
        .await
        .unwrap();
    let dir = std::path::PathBuf::from(s.worktree_path.clone().unwrap());
    eng.prompt(&s.id, "hang").await.unwrap();
    // The agent is asked only once the folder before the turn was read: from its answer on, a file is the turn's own
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Update { session_id, update } if session_id == &s.id && update["sessionUpdate"] == "agent_message_chunk"))
        .await;
    std::fs::write(dir.join("made-in-turn.txt"), "one\ntwo\n").unwrap();
    eng.cancel(&s.id).await.unwrap();
    let update = wait_for(
        &mut rx,
        |e| matches!(e, EngineEvent::Update { session_id, update } if session_id == &s.id && update["sessionUpdate"] == "plyfold_turn_changes"),
    )
    .await;
    let EngineEvent::Update { update, .. } = update else { unreachable!() };
    assert!(update["files"].as_u64().unwrap() >= 1);
    let (before, after) = (update["before"].as_str().unwrap().to_string(), update["after"].as_str().unwrap().to_string());
    // Kept in the log for the transcript
    let events = eng.store().events(&s.id, None, 10_000).unwrap();
    assert!(events.iter().any(|e| e.kind == plyfold_store::EventKind::TurnChanges && e.payload.contains(&after)));
    let diff = eng.view_diff(&s.id, plyfold_core::DiffView::Turn { before, after }, Default::default()).unwrap();
    assert!(diff.files.iter().any(|f| f.path == "made-in-turn.txt"));
    assert!(diff.patch.contains("+two"));

    // A turn that changes nothing notes nothing
    eng.prompt(&s.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;
}

#[tokio::test]
async fn a_plugin_command_expands_with_the_session_values() {
    let base = tmp("plugin-cmd");
    git_repo(&base);
    let state = base.join("state");
    let eng = engine(&state, 60_000);
    let dir = state.join("plugins/notes");
    std::fs::create_dir_all(dir.join("prompts")).unwrap();
    std::fs::write(
        dir.join("plugin.json"),
        r#"{"schema":1,"id":"notes","name":"Notes","commands":[{"name":"notes","description":"Draft notes","prompt":"prompts/n.md"}]}"#,
    )
    .unwrap();
    std::fs::write(dir.join("prompts/n.md"), "Notes for {{args}} on {{branch}} in {{cwd}} with {{profile}}").unwrap();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();

    let commands = eng.plugin_commands(&s.id).unwrap();
    assert_eq!(commands.iter().map(|(c, p)| (c.name.as_str(), p.as_str())).collect::<Vec<_>>(), vec![("notes", "Notes")]);
    let text = eng.expand_plugin_command(&s.id, "notes", " v2 ").unwrap();
    assert_eq!(text, format!("Notes for v2 on main in {} with mock", base.display()));
    assert!(eng.expand_plugin_command(&s.id, "missing", "").is_err());
}

#[tokio::test]
async fn removing_a_plugin_deletes_its_folder_and_keys_and_nothing_else() {
    let base = tmp("plugin-remove");
    let state = base.join("state");
    let eng = engine(&state, 60_000);
    let add = |id: &str| {
        let dir = state.join("plugins").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        let manifest = serde_json::json!({ "schema": 4, "id": id, "name": id, "permissions": ["network:example.com"],
            "secrets": [{ "name": "token", "label": "Token" }], "hooks": [{ "on": "turn_end", "script": "h.js" }] });
        std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
        std::fs::write(dir.join("h.js"), "export default async function () {}").unwrap();
        let dir = eng.list_plugins(&[]).into_iter().find(|p| p.id == id).unwrap().dir;
        eng.set_plugin_secret(&dir, None, "token", Some("s3cret")).unwrap();
        dir
    };
    let (gone, kept) = (add("gone"), add("kept"));
    let names = ["token".to_string()];
    eng.remove_plugin(&gone).unwrap();
    assert!(!Path::new(&gone).exists());
    assert!(eng.plugin_secrets_set(&gone, &names).is_empty());
    assert_eq!(eng.list_plugins(&[]).iter().map(|p| p.id.as_str()).collect::<Vec<_>>(), ["kept"]);
    assert_eq!(eng.plugin_secrets_set(&kept, &names), names);

    // Only a listed plugin of the user's: not another folder, and not one a repository holds
    let repo = base.join("repo");
    let own = repo.join(".plyfold/plugins/kept");
    std::fs::create_dir_all(&own).unwrap();
    std::fs::copy(Path::new(&kept).join("plugin.json"), own.join("plugin.json")).unwrap();
    for dir in [&own, &state, &state.join("plugins")] {
        assert!(eng.remove_plugin(&dir.display().to_string()).is_err());
        assert!(dir.exists());
    }

    // A linked plugin loses its link; the folder it points to stays
    #[cfg(unix)]
    {
        let source = base.join("linked");
        std::fs::rename(&kept, &source).unwrap();
        std::os::unix::fs::symlink(&source, &kept).unwrap();
        eng.remove_plugin(&kept).unwrap();
        assert!(!Path::new(&kept).is_symlink() && source.join("plugin.json").is_file());
    }
}

#[tokio::test]
async fn a_workflow_answers_its_sessions_requests_by_access_and_keeps_an_audit() {
    use plyfold_store::{Access, WorkflowStatus};
    let root = tmp("workflow-governance");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();

    let script = r#"
        let other = "";
        try { await plyfold.agent({ prompt: "hi", profile: "mock" }); } catch (e) { other = String(e); }
        const read = await plyfold.agent({ prompt: "permission read input-path" });
        const edit = await plyfold.agent({ prompt: "permission edit" });
        const run = await plyfold.agent({ prompt: "permission run-test" });
        let fourth = "";
        try { await plyfold.agent({ prompt: "hi" }); } catch (e) { fourth = String(e); }
        return { read: read.text, edit: edit.text, run: run.text, other, fourth };
    "#;
    let req = serde_json::from_value(serde_json::json!({
        "script": script, "title": "governed", "profile": "mock-keyed", "profiles": ["mock-keyed"], "max_sessions": 3, "access": "commands"
    }))
    .unwrap();
    let w = eng.request_workflow(&parent.id, req).await.unwrap();
    assert_eq!(w.governance.access, Access::FullAccess);
    // The person narrows it to reading
    eng.approve_workflow(&w.id, Some(Access::ReadOnly)).unwrap();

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
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    let result = done.result.clone().unwrap();
    assert!(result["read"].as_str().unwrap().contains("read the notes"), "{result}");
    assert!(result["edit"].as_str().unwrap().contains("permission rejected"), "{result}");
    assert!(result["run"].as_str().unwrap().contains("permission rejected"), "{result}");
    assert!(result["other"].as_str().unwrap().contains("only use the profiles"), "{result}");
    assert!(result["fourth"].as_str().unwrap().contains("at most 3 sessions"), "{result}");
    let kinds: Vec<&str> = done.audit.iter().map(|a| a.kind.as_str()).collect();
    assert_eq!(kinds.first(), Some(&"allowed"));
    assert!(done.audit[0].text.contains("access read_only"));
    assert_eq!(kinds.iter().filter(|k| **k == "started").count(), 3);
    assert_eq!(kinds.iter().filter(|k| **k == "declined").count(), 2, "{kinds:?}");
    assert_eq!(kinds.last(), Some(&"done"));
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn a_workflow_asks_the_person_and_goes_on_with_the_answer() {
    use plyfold_store::WorkflowStatus;
    let root = tmp("workflow-ask");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();

    let script = r#"
        let bad = "";
        try { await plyfold.ask({ question: "" }); } catch (e) { bad = String(e); }
        const pick = await plyfold.ask({ question: "Which part?", options: ["api", { label: "ui", description: "the window" }], multiple: true });
        const words = await plyfold.ask("Anything else?");
        const r = await plyfold.agent({ prompt: "hi" });
        return { bad, pick, words, status: r.status };
    "#;
    let req = serde_json::from_value(serde_json::json!({ "script": script, "title": "asking", "profile": "mock" })).unwrap();
    let w = eng.request_workflow(&parent.id, req).await.unwrap();
    // Nothing is waiting before it runs
    assert!(eng.answer_workflow(&w.id, serde_json::json!("api")).is_err());
    eng.approve_workflow(&w.id, None).unwrap();

    let mut answered = 0;
    let done = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let Ok(EngineEvent::Workflow { workflow }) = rx.recv().await else { continue };
            if workflow.id != w.id {
                continue;
            }
            if let Some(q) = &workflow.question {
                if answered == 0 && q.question == "Which part?" {
                    assert!(q.multiple && !q.other);
                    assert_eq!(q.options[1].description.as_deref(), Some("the window"));
                    // Only the choices count
                    assert!(eng.answer_workflow(&w.id, serde_json::json!("db")).is_err());
                    eng.answer_workflow(&w.id, serde_json::json!(["ui", "api"])).unwrap();
                    answered = 1;
                } else if answered == 1 && q.question == "Anything else?" {
                    assert!(q.other && q.options.is_empty());
                    eng.answer_workflow(&w.id, serde_json::json!("keep it short")).unwrap();
                    answered = 2;
                }
            }
            if workflow.status.finished() {
                break workflow;
            }
        }
    })
    .await
    .expect("the workflow did not finish");
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    assert!(done.question.is_none());
    let result = done.result.clone().unwrap();
    assert!(result["bad"].as_str().unwrap().contains("needs a question"), "{result}");
    assert_eq!(result["pick"], serde_json::json!(["ui", "api"]));
    assert_eq!(result["words"], "keep it short");
    assert_eq!(result["status"], "done");
    let kinds: Vec<&str> = done.audit.iter().map(|a| a.kind.as_str()).collect();
    assert_eq!(kinds.iter().filter(|k| **k == "asked").count(), 2, "{kinds:?}");
    assert_eq!(kinds.iter().filter(|k| **k == "answered").count(), 2, "{kinds:?}");
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn stopping_a_workflow_ends_a_question_nobody_answered() {
    use plyfold_store::WorkflowStatus;
    let root = tmp("workflow-ask-stop");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();
    let script = r#"await plyfold.ask("Go on?"); return await plyfold.agent({ prompt: "hi" });"#;
    let req = serde_json::from_value(serde_json::json!({ "script": script, "title": "stopped", "profile": "mock" })).unwrap();
    let w = eng.request_workflow(&parent.id, req).await.unwrap();
    eng.approve_workflow(&w.id, None).unwrap();
    let done = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let Ok(EngineEvent::Workflow { workflow }) = rx.recv().await else { continue };
            if workflow.id != w.id {
                continue;
            }
            if workflow.question.is_some() && workflow.status == WorkflowStatus::Running {
                eng.stop_workflow(&w.id).await.unwrap();
            }
            if workflow.status.finished() {
                break workflow;
            }
        }
    })
    .await
    .expect("the workflow did not finish");
    assert_eq!(done.status, WorkflowStatus::Stopped);
    assert!(done.question.is_none());
    assert!(done.agents.is_empty());
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn a_workflow_session_can_share_a_folder_work_without_one_or_start_from_another() {
    use plyfold_store::WorkflowStatus;
    let root = tmp("workflow-workspace");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();

    let script = r#"
        const first = await plyfold.agent({ prompt: "permission edit" });
        const next = await plyfold.agent({ prompt: "hi", from: first.session });
        const shared = await plyfold.agent({ prompt: "permission edit", workspace: "shared" });
        const none = await plyfold.agent({ prompt: "hi", workspace: "none" });
        let wrong = "";
        try { await plyfold.agent({ prompt: "hi", from: "s-elsewhere" }); } catch (e) { wrong = String(e); }
        let bad = "";
        try { await plyfold.agent({ prompt: "hi", workspace: "home" }); } catch (e) { bad = String(e); }
        return { first: first.session, next: next.session, shared: shared.session, sharedText: shared.text, none: none.session, wrong, bad };
    "#;
    let req = serde_json::from_value(serde_json::json!({ "script": script, "title": "places", "profile": "mock", "access": "edit" })).unwrap();
    let w = eng.request_workflow(&parent.id, req).await.unwrap();
    eng.approve_workflow(&w.id, None).unwrap();
    let done = tokio::time::timeout(Duration::from_secs(90), async {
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
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    let r = done.result.clone().unwrap();
    let session = |key: &str| eng.store().get_session(r[key].as_str().unwrap()).unwrap();

    // The second worktree starts with the first one's uncommitted edit
    let first = session("first");
    let next = session("next");
    let first_dir = std::path::PathBuf::from(first.worktree_path.unwrap());
    let next_dir = std::path::PathBuf::from(next.worktree_path.clone().unwrap());
    assert!(first_dir.join("mock-output.txt").is_file(), "{r}");
    assert_ne!(first_dir, next_dir);
    // Line endings aside: git may write the file back with the platform's (CRLF on Windows)
    let text = |dir: &std::path::Path| std::fs::read_to_string(dir.join("mock-output.txt")).unwrap().replace("\r\n", "\n");
    assert_eq!(text(&next_dir), text(&first_dir));

    // A shared folder is the asking session's and read only: the edit was declined
    let shared = session("shared");
    assert!(shared.worktree_path.is_none());
    assert_eq!(shared.repo_path.as_deref(), Some(repo.to_str().unwrap()));
    assert!(r["sharedText"].as_str().unwrap().contains("permission rejected"), "{r}");
    assert!(!repo.join("mock-output.txt").exists());

    // No folder: an empty one of its own, outside the repository
    let none = session("none");
    assert!(none.worktree_path.is_none());
    assert!(!none.repo_path.unwrap().starts_with(repo.to_str().unwrap()));

    assert!(r["wrong"].as_str().unwrap().contains("session this workflow started"), "{r}");
    assert!(r["bad"].as_str().unwrap().contains("\"worktree\", \"shared\" or \"none\""), "{r}");
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn a_workflow_refuses_a_default_profile_outside_its_profiles() {
    let root = tmp("workflow-profiles");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let req =
        serde_json::from_value(serde_json::json!({ "script": "return await plyfold.agent({ prompt: 'x' });", "profile": "mock", "profiles": ["mock-keyed"] }))
            .unwrap();
    assert!(eng.request_workflow(&parent.id, req).await.is_err());
    let req = serde_json::from_value(serde_json::json!({ "script": "return await plyfold.agent({ prompt: 'x' });", "profiles": ["nobody"] })).unwrap();
    assert!(eng.request_workflow(&parent.id, req).await.is_err());
    // A script that only inspects the API never reaches the person
    let probe = eng.request_workflow(&parent.id, workflow_request("return Object.keys(plyfold);")).await.unwrap_err().to_string();
    assert!(probe.contains("never calls plyfold.agent"), "{probe}");
    assert!(eng.store().workflows_of(&parent.id).unwrap().is_empty());
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn plugin_hooks_prompt_after_a_turn_and_can_stop_a_merge() {
    let base = tmp("plugin-hooks");
    let repo = base.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let state = base.join("state");
    let eng = engine(&state, 60_000);
    let dir = state.join("plugins/guard");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("plugin.json"),
        r#"{"schema":3,"id":"guard","name":"Guard","permissions":["git:read","session:prompt"],
            "hooks":[{"on":"turn_end","script":"turn.js"},{"on":"before_merge","script":"merge.js"}]}"#,
    )
    .unwrap();
    std::fs::write(
        dir.join("turn.js"),
        r#"async function handle(event) {
             const files = await plyfold.git.changedFiles();
             await plyfold.session.prompt(`hook saw ${files.length} changed files after ${event.on} on ${event.session.branch}`);
           }"#,
    )
    .unwrap();
    std::fs::write(dir.join("merge.js"), r#"function handle(event) { return { block: `checks have not passed on ${event.session.branch}` }; }"#).unwrap();
    let mut rx = eng.subscribe();
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: repo.clone(), worktree: true, ..Default::default() }).await.unwrap();
    let branch = s.branch.clone().unwrap();

    eng.prompt(&s.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if *session_id == s.id)).await;
    // The hook prompts the session: a second turn, whose end runs no hooks, so nothing loops
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if *session_id == s.id)).await;
    let third = tokio::time::timeout(Duration::from_millis(1500), async {
        loop {
            if let Ok(EngineEvent::TurnEnded { session_id, .. }) = rx.recv().await
                && session_id == s.id
            {
                return;
            }
        }
    })
    .await;
    assert!(third.is_err(), "a turn a hook started ran the hook again");
    let events = eng.store().events(&s.id, None, 10_000).unwrap();
    let seen: Vec<_> = events.iter().filter(|e| e.payload.contains("hook saw")).map(|e| e.payload.chars().take(400).collect::<String>()).collect();
    assert!(events.iter().any(|e| e.payload.contains("hook saw ") && e.payload.contains(&format!("changed files after turn_end on {branch}"))), "{seen:?}");

    // before_merge stops the merge with the plugin's reason, and turning the hooks off lets it through
    let err = eng.merge_checked(&s.id, None).await.unwrap_err().to_string();
    assert!(err.contains("Guard") && err.contains(&format!("checks have not passed on {branch}")), "{err}");
    eng.set_plugin_hooks(&dir.display().to_string(), false).unwrap();
    assert!(eng.before_merge(&s.id).await.is_ok());
}

#[tokio::test]
async fn a_workflow_and_its_sessions_share_values() {
    use plyfold_store::WorkflowStatus;
    let root = tmp("workflow-state");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();

    let script = r#"
        await plyfold.state.set("plan", { files: ["a.rs"] });
        let bad = "";
        try { await plyfold.state.set("", 1); } catch (e) { bad = String(e); }
        const r = await plyfold.agent({ prompt: "hi" });
        await plyfold.ask("Go on?");
        return { bad, found: await plyfold.state.get("found"), all: await plyfold.state.get(), session: r.session };
    "#;
    let req = serde_json::from_value(serde_json::json!({ "script": script, "title": "sharing", "profile": "mock" })).unwrap();
    let w = eng.request_workflow(&parent.id, req).await.unwrap();
    eng.approve_workflow(&w.id, None).unwrap();
    // A session no workflow started has no shared state
    assert!(eng.session_workflow_state(&parent.id, &serde_json::json!({ "op": "get" })).is_err());

    let done = tokio::time::timeout(Duration::from_secs(60), async {
        let mut answered = false;
        loop {
            let Ok(EngineEvent::Workflow { workflow }) = rx.recv().await else { continue };
            if workflow.id != w.id {
                continue;
            }
            if !answered && workflow.question.is_some() {
                // The session it started reads what the script set and adds its own
                let child = workflow.agents[0].session.clone();
                let plan = eng.session_workflow_state(&child, &serde_json::json!({ "op": "get", "key": "plan" })).unwrap();
                assert_eq!(plan, serde_json::json!({ "files": ["a.rs"] }));
                eng.session_workflow_state(&child, &serde_json::json!({ "op": "set", "key": "found", "value": 3 })).unwrap();
                eng.session_workflow_state(&child, &serde_json::json!({ "op": "set", "key": "plan", "value": null })).unwrap();
                eng.answer_workflow(&w.id, serde_json::json!("yes")).unwrap();
                answered = true;
            }
            if workflow.status.finished() {
                break workflow;
            }
        }
    })
    .await
    .expect("the workflow did not finish");
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    let result = done.result.clone().unwrap();
    assert!(result["bad"].as_str().unwrap().contains("key"), "{result}");
    assert_eq!(result["found"], 3);
    assert_eq!(result["all"], serde_json::json!({ "found": 3 }));
    assert_eq!(done.state, serde_json::from_value::<serde_json::Map<String, serde_json::Value>>(serde_json::json!({ "found": 3 })).unwrap());
    let by_child = done.audit.iter().filter(|a| a.kind == "state" && a.session.is_some()).count();
    assert_eq!(by_child, 2, "{:?}", done.audit);
    // Once it ended, its sessions have no state to reach
    let child = result["session"].as_str().unwrap();
    assert!(eng.session_workflow_state(child, &serde_json::json!({ "op": "get" })).is_err());
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn a_workflow_runs_only_the_commands_it_declared() {
    use plyfold_store::WorkflowStatus;
    let root = tmp("workflow-run");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();

    let script = r#"
        const r = await plyfold.agent({ prompt: "hi" });
        const ran = await plyfold.run("echo checked", { session: r.session });
        const here = await plyfold.run("echo checked");
        const errors = [];
        for (const call of [() => plyfold.run("echo other"), () => plyfold.run("echo checked", { session: "nope" })]) {
          try { await call(); } catch (e) { errors.push(String(e)); }
        }
        return { ran, here, errors };
    "#;
    let req =
        serde_json::from_value(serde_json::json!({ "script": script, "title": "running", "profile": "mock", "commands": ["echo checked", " echo checked "] }))
            .unwrap();
    let w = eng.request_workflow(&parent.id, req).await.unwrap();
    assert_eq!(w.governance.commands, vec!["echo checked".to_string()], "trimmed and once");
    eng.approve_workflow(&w.id, None).unwrap();

    let done = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let Ok(EngineEvent::Workflow { workflow }) = rx.recv().await else { continue };
            if workflow.id == w.id && workflow.status.finished() {
                break workflow;
            }
        }
    })
    .await
    .expect("the workflow did not finish");
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    let result = done.result.clone().unwrap();
    assert_eq!(result["ran"]["status"], "passed", "{result}");
    assert!(result["ran"]["output"].as_str().unwrap().contains("checked"), "{result}");
    assert_eq!(result["here"]["status"], "passed", "{result}");
    let errors = result["errors"].as_array().unwrap();
    assert!(errors[0].as_str().unwrap().contains("not one of the workflow's commands"), "{result}");
    assert!(errors[1].as_str().unwrap().contains("a session this workflow started"), "{result}");
    let commands = done.audit.iter().filter(|a| a.kind == "command").count();
    assert_eq!(commands, 2, "{:?}", done.audit);
    assert!(done.audit.iter().any(|a| a.kind == "allowed" && a.text.contains("commands echo checked")), "{:?}", done.audit);
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn a_workflow_refuses_bad_command_lists() {
    let root = tmp("workflow-run-bad");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let script = "await plyfold.agent({ prompt: 'hi' });";
    for commands in [serde_json::json!(["a\nb"]), serde_json::json!([""]), serde_json::json!((0..11).map(|i| format!("echo {i}")).collect::<Vec<_>>())] {
        let req = serde_json::from_value(serde_json::json!({ "script": script, "profile": "mock", "commands": commands })).unwrap();
        assert!(eng.request_workflow(&parent.id, req).await.is_err(), "{commands}");
    }
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn a_context_plugin_reads_the_breakdown_in_a_turn_kept_out_of_the_transcript() {
    let base = tmp("context-breakdown");
    git_repo(&base);
    let state = base.join("state");
    let eng = engine(&state, 60_000);
    let s =
        eng.start_session(StartSession { profile: "mock".into(), title: "t".into(), repo: base.clone(), worktree: false, ..Default::default() }).await.unwrap();
    // No plugin reads this agent yet
    assert!(!eng.has_context_breakdown(&s.id).await.unwrap());
    assert!(eng.context_breakdown(&s.id).await.unwrap().is_none());

    let dir = state.join("plugins/mock-context");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("plugin.json"),
        r#"{"schema":6,"id":"mock-context","name":"Mock context","context":[{"agents":["mock"],"command":"/context","transform":"context.js"}]}"#,
    )
    .unwrap();
    std::fs::write(
        dir.join("context.js"),
        r#"function transform(input) {
  const ids = { "System prompt": "system_prompt", "Messages": "messages", "Free space": "free_space" };
  const num = (t) => parseFloat(t) * (t.endsWith("k") ? 1000 : 1);
  const rows = [];
  for (const m of input.output.matchAll(/^\| ([^|]+?) \| ([\d.]+k?) \| [\d.]+% \|$/gm)) {
    rows.push({ id: ids[m[1]], name: m[1], kind: m[1] === "Free space" ? "free" : "used", tokens: num(m[2]) });
  }
  return { rows, used: 12000, size: 100000 };
}"#,
    )
    .unwrap();
    eng.list_plugins(&s.repo_path.iter().cloned().collect::<Vec<_>>());
    assert!(eng.has_context_breakdown(&s.id).await.unwrap());

    let mut rx = eng.subscribe();
    let breakdown = eng.context_breakdown(&s.id).await.unwrap().unwrap();
    let rows: Vec<(&str, &str, u64)> = breakdown.rows.iter().map(|r| (r.name.as_str(), r.kind.as_str(), r.tokens)).collect();
    assert_eq!(rows, vec![("System prompt", "used", 2500), ("Messages", "used", 9500), ("Free space", "free", 88000)]);
    assert_eq!(breakdown.rows[0].id.as_deref(), Some("system_prompt"));
    assert_eq!((breakdown.used, breakdown.size), (Some(12000), Some(100000)));
    // Nothing of that turn reached the window: no text, no turn end
    while let Ok(e) = rx.try_recv() {
        match e {
            EngineEvent::Update { update, .. } => assert!(update["content"]["text"].is_null(), "{update}"),
            EngineEvent::TurnEnded { .. } => panic!("the quiet turn was reported"),
            _ => {}
        }
    }
    // The session takes prompts as before
    eng.prompt(&s.id, "hello").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::TurnEnded { session_id, .. } if session_id == &s.id)).await;
}

/// Run a workflow script from a new lead session to its end
async fn finished_workflow(name: &str, script: &str) -> (Engine, plyfold_store::WorkflowRecord, String) {
    let root = tmp(name);
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng.start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo, worktree: false, ..Default::default() }).await.unwrap();
    let mut rx = eng.subscribe();
    let req = serde_json::from_value(serde_json::json!({ "script": script, "title": name, "profile": "mock", "concurrency": 4 })).unwrap();
    let w = eng.request_workflow(&parent.id, req).await.unwrap();
    eng.approve_workflow(&w.id, None).unwrap();
    let done = tokio::time::timeout(Duration::from_secs(120), async {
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
    // The finished record as saved
    let done = eng.store().get_workflow(&done.id).unwrap();
    (eng, done, parent.id)
}

/// Helpers the scripts below share: the mock agent's scripted turns, and an answer that ends with a json block
const SCRIPTED: &str = r#"
    const turns = (list) => "mock-turns: " + JSON.stringify(list);
    const json = (value) => ({ answer: "Here it is.\n```json\n" + JSON.stringify(value) + "\n```" });
    const schema = { type: "object", required: ["n"], properties: { n: { type: "integer" } }, additionalProperties: false };
"#;

#[tokio::test]
async fn a_typed_call_is_asked_again_until_its_answer_matches_or_fails_after_two_re_asks() {
    use plyfold_store::WorkflowStatus;
    let script = format!(
        r#"{SCRIPTED}
        const [fixed, wrong, plain] = await Promise.all([
            plyfold.agent({{ title: "fixed", schema, prompt: "Count\n" + turns([{{ answer: "No block here" }}, json({{ n: "two" }}), json({{ n: 2 }})]) }}),
            plyfold.agent({{ title: "wrong", schema, prompt: "Count\n" + turns([json({{ n: 1, extra: true }}), json({{}}), json({{ n: 1.5 }})]) }}),
            plyfold.agent({{ title: "plain", prompt: "hi" }}),
        ]);
        const replied = await plyfold.reply(fixed.session, "Again\n" + turns([json({{ n: "x" }}), json({{ n: 7 }})]), {{ schema }});
        return {{ fixed, wrong, plain, replied }};
    "#
    );
    let (eng, done, parent) = finished_workflow("workflow-schema", &script).await;
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    let r = done.result.clone().unwrap();

    assert_eq!(r["fixed"]["status"], "done", "{r}");
    assert_eq!(r["fixed"]["data"], serde_json::json!({ "n": 2 }));
    // The first turn's prompt asked for the schema; the re-asks named what was wrong
    let fixed = r["fixed"]["session"].as_str().unwrap();
    let sent: String = eng.store().events(fixed, None, 10_000).unwrap().into_iter().map(|e| e.payload).collect();
    assert!(sent.contains("End your answer with one fenced"), "the instruction was not sent");
    assert!(sent.contains("did not end with a fenced"), "the first re-ask");
    assert!(sent.contains("$.n: expected integer, got string"), "the second re-ask");

    assert_eq!(r["wrong"]["status"], "failed", "{r}");
    assert_eq!(r["wrong"]["data"], serde_json::Value::Null);
    let error = r["wrong"]["error"].as_str().unwrap();
    assert!(error.contains("after 2 re-asks") && error.contains("$.n: expected integer, got number"), "{error}");

    // Without a schema nothing changes: no data, no re-ask
    assert_eq!(r["plain"]["status"], "done");
    assert!(r["plain"].get("data").is_none(), "{r}");

    // plyfold.reply takes a schema too
    assert_eq!(r["replied"]["data"], serde_json::json!({ "n": 7 }), "{r}");

    let row = |title: &str| done.agents.iter().find(|a| a.title == title).unwrap().clone();
    assert_eq!((row("fixed").reasks, row("fixed").retries), (3, 0), "two for the agent call, one for the reply");
    assert_eq!(row("wrong").reasks, 2);
    assert_eq!(row("plain").reasks, 0);
    let reasks: Vec<_> = done.audit.iter().filter(|a| a.kind == "reask").collect();
    assert_eq!(reasks.len(), 5);
    assert!(reasks.iter().any(|a| a.text.starts_with("2 of 2: ") && a.session.as_deref() == Some(row("wrong").session.as_str())), "{reasks:?}");
    eng.close_session(&parent).await.unwrap();
}

#[tokio::test]
async fn a_failed_turn_is_continued_as_many_times_as_the_call_allows() {
    use plyfold_store::WorkflowStatus;
    let script = format!(
        r#"{SCRIPTED}
        const [recovered, exhausted, none, typed] = await Promise.all([
            plyfold.agent({{ title: "recovered", retries: 2, prompt: "Work\n" + turns([{{ fail: "overloaded" }}, {{ fail: "overloaded again" }}]) }}),
            plyfold.agent({{ title: "exhausted", retries: 1, prompt: "Work\n" + turns([{{ fail: "down" }}, {{ fail: "still down" }}]) }}),
            plyfold.agent({{ title: "none", prompt: "Work\n" + turns([{{ fail: "down" }}]) }}),
            plyfold.agent({{ title: "typed", retries: 1, schema, prompt: "Count\n" + turns([{{ fail: "crashed" }}, {{ answer: "no block" }}, json({{ n: 4 }})]) }}),
        ]);
        return {{ recovered, exhausted, none, typed }};
    "#
    );
    let (eng, done, parent) = finished_workflow("workflow-retries", &script).await;
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    let r = done.result.clone().unwrap();

    assert_eq!(r["recovered"]["status"], "done", "{r}");
    let recovered = r["recovered"]["session"].as_str().unwrap();
    // Continued in the same session and worktree
    let sent: String = eng.store().events(recovered, None, 10_000).unwrap().into_iter().map(|e| e.payload).collect();
    assert!(sent.contains("Continue the task from where you left off") && sent.contains("overloaded again"), "the continue prompt");
    assert!(r["recovered"]["text"].as_str().unwrap().starts_with("echo: Your previous turn ended with an error"), "{r}");

    assert_eq!(r["exhausted"]["status"], "failed", "{r}");
    assert!(r["exhausted"]["error"].as_str().unwrap().contains("still down"), "{r}");
    assert_eq!(r["none"]["status"], "failed");
    // A retry, then a re-ask, in one call
    assert_eq!(r["typed"]["data"], serde_json::json!({ "n": 4 }), "{r}");

    let row = |title: &str| done.agents.iter().find(|a| a.title == title).unwrap().clone();
    assert_eq!(row("recovered").retries, 2);
    assert_eq!(row("exhausted").retries, 1);
    assert_eq!(row("none").retries, 0);
    assert_eq!((row("typed").retries, row("typed").reasks), (1, 1));
    let retries: Vec<_> = done.audit.iter().filter(|a| a.kind == "retry").collect();
    assert_eq!(retries.len(), 4, "{retries:?}");
    assert!(retries.iter().any(|a| a.text.starts_with("1 of 1: ") && a.text.contains("down")), "{retries:?}");
    // Each continue went to the session the call started: no extra sessions
    assert_eq!(done.agents.len(), 4);
    eng.close_session(&parent).await.unwrap();
}

#[tokio::test]
async fn a_call_past_its_timeout_is_stopped() {
    use plyfold_store::WorkflowStatus;
    let script = r#"
        const started = Date.now();
        const slow = await plyfold.agent({ prompt: "please hang", timeout_minutes: 0.02, retries: 2 });
        const quick = await plyfold.agent({ prompt: "hi", timeout_minutes: 1 });
        return { slow, quick, took: Date.now() - started };
    "#;
    let (eng, done, parent) = finished_workflow("workflow-timeout", script).await;
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    let r = done.result.clone().unwrap();
    assert_eq!(r["slow"]["status"], "stopped", "{r}");
    assert!(r["slow"]["error"].as_str().unwrap().contains("timeout of 0.02 minutes"), "{r}");
    assert_eq!(r["quick"]["status"], "done");
    assert!(r["took"].as_u64().unwrap() < 30_000, "{r}");
    // A stopped call is not retried
    assert_eq!(done.agents[0].retries, 0);
    eng.close_session(&parent).await.unwrap();
}

fn ultra_request(goal: &str, extra: serde_json::Value) -> plyfold_core::workflow::UltraRequest {
    let mut req = serde_json::json!({ "goal": goal, "title": "ultra" });
    if let (Some(req), Some(extra)) = (req.as_object_mut(), extra.as_object()) {
        req.extend(extra.clone());
    }
    serde_json::from_value(req).unwrap()
}

/// An allowed Ultra Workflow with its orchestrator's first turn under way: the workflow and the orchestrator's id
async fn running_ultra(
    eng: &Engine,
    parent: &str,
    goal: &str,
    extra: serde_json::Value,
    access: Option<plyfold_store::Access>,
) -> (plyfold_store::WorkflowRecord, String) {
    let w = eng.request_ultra_workflow(parent, ultra_request(goal, extra)).await.unwrap();
    assert_eq!(w.status, plyfold_store::WorkflowStatus::Pending);
    assert!(w.script.is_empty());
    eng.approve_workflow(&w.id, access).unwrap();
    let orchestrator = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let record = eng.store().get_workflow(&w.id).unwrap();
            if let Some(id) = record.ultra.as_ref().and_then(|u| u.orchestrator.clone())
                && eng.store().get_session(&id).unwrap().status == plyfold_store::SessionStatus::Working
            {
                break id;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the orchestrator did not start");
    (w, orchestrator)
}

#[tokio::test]
async fn only_the_person_asks_for_unrestricted_access() {
    use plyfold_store::Access;
    let root = tmp("unrestricted");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let extra = serde_json::json!({ "access": "unrestricted" });
    let refused = eng.request_ultra_workflow(&parent.id, ultra_request("Ship it", extra.clone())).await.unwrap_err().to_string();
    assert!(refused.contains("Only the person"), "{refused}");
    let mut script = workflow_request("await plyfold.agent({ prompt: \"x\" }); return 1;");
    script.access = Some(Access::Unrestricted);
    assert!(eng.request_workflow(&parent.id, script).await.unwrap_err().to_string().contains("Only the person"));
    assert!(eng.workflows(&parent.id).unwrap().is_empty(), "nothing waits for the person");

    let w = eng.request_ultra_workflow_by_person(&parent.id, ultra_request("Ship it", extra), Vec::new()).await.unwrap();
    assert_eq!(w.governance.access, Access::Unrestricted);
    assert_eq!(w.status, plyfold_store::WorkflowStatus::Running, "the person who starts it is not asked again");
    assert!(eng.ultra_runs().unwrap()[0].own);
    eng.stop_workflow(&w.id).await.unwrap();
    eng.close_session(&parent.id).await.unwrap();
}

async fn ultra_finished(eng: &Engine, id: &str) -> plyfold_store::WorkflowRecord {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let w = eng.store().get_workflow(id).unwrap();
            if w.status.finished() {
                break w;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the workflow did not finish")
}

/// Continue a workflow whose record says it ended: the run itself is put away a moment later
async fn continue_ended(eng: &Engine, id: &str, prompt: &str, files: &[plyfold_core::Attachment]) -> Result<(), plyfold_core::CoreError> {
    let until = std::time::Instant::now() + Duration::from_secs(30);
    loop {
        match eng.continue_ultra_workflow(id, prompt, files) {
            Err(e) if e.to_string().contains("that has ended") && std::time::Instant::now() < until => tokio::time::sleep(Duration::from_millis(20)).await,
            done => return done,
        }
    }
}

fn orchestrator_prompts(eng: &Engine, id: &str) -> String {
    eng.store().events(id, None, 10_000).unwrap().into_iter().map(|e| e.payload).collect()
}

/// Whether a session's log comes to hold every one of `needles` (the log is written in batches)
async fn log_holds(eng: &Engine, id: &str, needles: &[&str]) -> bool {
    for _ in 0..100 {
        let log = orchestrator_prompts(eng, id);
        if needles.iter().all(|n| log.contains(n)) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

/// The window lists a session as soon as it hears of it: one an agent asked for must say so from its first event
#[tokio::test]
async fn sessions_an_agent_asked_for_name_their_parent_from_the_first_event() {
    let root = tmp("born-delegated");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();
    let created = Arc::new(std::sync::Mutex::new(Vec::<plyfold_store::SessionRecord>::new()));
    let seen = created.clone();
    let listener = tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(EngineEvent::SessionCreated { session }) => seen.lock().unwrap().push(session),
                Ok(_) => {}
                Err(e) => panic!("missed events: {e}"),
            }
        }
    });

    let delegated = eng.delegate(&parent.id, delegate_request("mock-keyed", "look around", None)).await.unwrap().session;
    let w = eng.request_workflow(&parent.id, workflow_request("await plyfold.agent({ prompt: \"x\" }); return 1;")).await.unwrap();
    eng.approve_workflow(&w.id, None).unwrap();
    let agent = ultra_finished(&eng, &w.id).await.agents[0].session.clone();
    let (ultra, orchestrator) = running_ultra(&eng, &parent.id, "hang", serde_json::json!({}), None).await;
    eng.stop_workflow(&ultra.id).await.unwrap();

    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(!listener.is_finished(), "the listener missed events");
    listener.abort();
    let created = std::mem::take(&mut *created.lock().unwrap());
    for id in [&delegated, &agent, &orchestrator] {
        let first = created.iter().find(|s| s.id == *id).expect("no event for a new session");
        assert_eq!(first.delegate_of.as_deref(), Some(parent.id.as_str()), "{}", first.title);
    }
    assert!(created.iter().all(|s| s.delegate_of.is_some()));
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_ultra_workflow_refuses_unmet_dependencies_and_holds_tasks_to_its_access() {
    use plyfold_store::{Access, UltraTaskStatus, WorkflowStatus};
    use serde_json::json;
    let root = tmp("ultra-deps");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();

    // "hang" keeps the orchestrator's turn going while the test calls its tools; the person lowers the access
    let (w, orch) = running_ultra(&eng, &parent.id, "hang", json!({ "access": "full_access", "profiles": ["mock-keyed"] }), Some(Access::ReadOnly)).await;
    let record = eng.store().get_workflow(&w.id).unwrap();
    assert_eq!(record.governance.access, Access::ReadOnly);
    let child = eng.store().get_session(&orch).unwrap();
    assert_eq!(child.delegate_of.as_deref(), Some(parent.id.as_str()));
    assert!(child.worktree_path.is_some(), "the orchestrator works in a worktree of its own");
    assert!(log_holds(&eng, &orch, &["orchestrator of a Plyfold Ultra Workflow", "at most read_only"]).await, "instructions and limits");

    // Only the orchestrator has the tools
    assert!(eng.orchestrator_call(&parent.id, "plan_set", json!({ "tasks": [] })).await.is_err());
    assert!(eng.is_orchestrator(&orch) && !eng.is_orchestrator(&parent.id));

    let plan = json!({ "tasks": [
        { "id": "a", "title": "Edit", "detail": "Try an edit" },
        { "id": "b", "title": "After", "depends_on": ["a"] },
    ] });
    let view = eng.orchestrator_call(&orch, "plan_set", plan.clone()).await.unwrap();
    assert_eq!(view["ready"], json!(["a"]));
    let cycle = eng.orchestrator_call(&orch, "plan_set", json!({ "tasks": [{ "id": "a", "title": "A", "depends_on": ["a"] }] })).await.unwrap_err();
    assert!(cycle.to_string().contains("depends on itself"), "{cycle}");
    let outside = eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "hi", "profile": "mock" })).await.unwrap_err();
    assert!(outside.to_string().contains("only use the profiles"), "{outside}");

    // A task waits for its dependencies
    let refused = eng.orchestrator_call(&orch, "task_start", json!({ "id": "b", "prompt": "hi" })).await.unwrap_err().to_string();
    assert!(refused.contains("not done yet: a"), "{refused}");

    // Asking for more than the person allowed gets the ceiling
    let started = eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "permission edit", "access": "full_access" })).await.unwrap();
    assert_eq!(started["access"], "read_only");
    assert_eq!(started["profile"], "mock-keyed");
    let waited = eng.orchestrator_call(&orch, "task_wait", json!({ "ids": ["a"], "timeout_seconds": 50 })).await.unwrap();
    assert_eq!(waited["timed_out"], false);
    let task = &waited["tasks"][0];
    assert_eq!(task["id"], "a");
    assert_eq!(task["status"], "ended");
    assert!(task["answer"].as_str().unwrap().contains("permission rejected"), "{task}");
    assert!(task["branch"].as_str().is_some());

    // A started task stays in the plan
    let removed = eng.orchestrator_call(&orch, "plan_set", json!({ "tasks": [{ "id": "b", "title": "After" }] })).await.unwrap_err();
    assert!(removed.to_string().contains("cannot be removed"), "{removed}");
    let unknown = eng.orchestrator_call(&orch, "run_check", json!({ "command": "rm -rf /" })).await.unwrap_err();
    assert!(unknown.to_string().contains("not one of the workflow's commands"), "{unknown}");

    let done = eng.orchestrator_call(&orch, "task_done", json!({ "id": "a", "outcome": "done", "note": "checked" })).await.unwrap();
    assert_eq!(done["ready"], json!(["b"]));
    let next = eng.orchestrator_call(&orch, "task_start", json!({ "id": "b", "prompt": "hi", "from_task": "a" })).await.unwrap();
    assert_eq!(next["status"], "started");

    eng.stop_workflow(&w.id).await.unwrap();
    let stopped = ultra_finished(&eng, &w.id).await;
    assert_eq!(stopped.status, WorkflowStatus::Stopped);
    let u = stopped.ultra.unwrap();
    assert_eq!(u.tasks[0].status, UltraTaskStatus::Done);
    assert_eq!(u.tasks[0].note.as_deref(), Some("checked"));
    let audit: Vec<(&str, &str)> = stopped.audit.iter().map(|a| (a.kind.as_str(), a.text.as_str())).collect();
    assert!(audit.iter().any(|(k, t)| *k == "tool" && t.starts_with("task_start b refused")), "{audit:?}");
    assert!(audit.iter().any(|(k, t)| *k == "tool" && *t == "task_done a: done"), "{audit:?}");
    assert!(audit.iter().any(|(k, _)| *k == "declined"), "the edit was declined: {audit:?}");
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_ultra_workflow_queues_tasks_beyond_its_concurrency() {
    use serde_json::json;
    let root = tmp("ultra-queue");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let (w, orch) = running_ultra(&eng, &parent.id, "hang", json!({ "concurrency": 1 }), None).await;

    eng.orchestrator_call(&orch, "plan_set", json!({ "tasks": [{ "id": "a", "title": "A" }, { "id": "b", "title": "B" }] })).await.unwrap();
    let a = eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "silent then answer" })).await.unwrap();
    assert_eq!(a["status"], "started");
    // Wait for its place to be taken
    tokio::time::timeout(Duration::from_secs(30), async {
        while eng.store().get_workflow(&w.id).unwrap().ultra.unwrap().tasks[0].session.is_none() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    let b = eng.orchestrator_call(&orch, "task_start", json!({ "id": "b", "prompt": "hi", "schema": { "type": "string" } })).await.unwrap();
    assert_eq!(b["status"], "queued");
    let first = eng.orchestrator_call(&orch, "task_wait", json!({ "any": true, "timeout_seconds": 50 })).await.unwrap();
    assert_eq!(first["tasks"].as_array().unwrap().len(), 1, "{first}");
    assert_eq!(first["tasks"][0]["id"], "a");
    assert_eq!(first["running"], json!(["b"]));
    let rest = eng.orchestrator_call(&orch, "task_wait", json!({ "timeout_seconds": 50 })).await.unwrap();
    assert_eq!(rest["tasks"][0]["id"], "b");

    let record = eng.store().get_workflow(&w.id).unwrap();
    let row = |id: &str| {
        record
            .agents
            .iter()
            .find(|r| r.session == record.ultra.as_ref().unwrap().tasks.iter().find(|t| t.id == id).unwrap().session.clone().unwrap())
            .unwrap()
            .clone()
    };
    // One at a time: b started once a's turn ended
    assert!(row("b").started_at.unwrap() >= row("a").finished_at.unwrap());
    eng.stop_workflow(&w.id).await.unwrap();
    ultra_finished(&eng, &w.id).await;
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_ultra_workflow_stops_at_its_budget() {
    use plyfold_store::WorkflowStatus;
    use serde_json::json;
    let root = tmp("ultra-budget");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let (w, orch) = running_ultra(&eng, &parent.id, "hang", json!({ "budget_tokens": 1 }), None).await;
    eng.orchestrator_call(&orch, "plan_set", json!({ "tasks": [{ "id": "a", "title": "A" }] })).await.unwrap();
    eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "hi" })).await.unwrap();

    let done = ultra_finished(&eng, &w.id).await;
    assert_eq!(done.status, WorkflowStatus::Failed);
    assert!(done.error.as_deref().unwrap_or_default().contains("budget of 1 tokens"), "{:?}", done.error);
    assert!(done.audit.iter().any(|a| a.kind == "budget"));
    // The orchestrator was stopped with it
    let status = eng.store().get_session(&orch).unwrap().status;
    assert!(!matches!(status, plyfold_store::SessionStatus::Working | plyfold_store::SessionStatus::Starting), "{status:?}");
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_ultra_workflow_hands_the_summary_to_the_session_that_started_it() {
    use plyfold_store::WorkflowStatus;
    use serde_json::json;
    let root = tmp("ultra-finish");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();
    let (w, orch) = running_ultra(&eng, &parent.id, "hang", json!({}), None).await;

    let summary = "Parser rewritten on plyfold/branch-x; tests pass";
    let finished =
        eng.orchestrator_call(&orch, "finish", json!({ "summary": summary, "branches": ["plyfold/branch-x"], "result": { "tests": 12 } })).await.unwrap();
    assert_eq!(finished["status"], "finished");
    assert!(eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "hi" })).await.unwrap_err().to_string().contains("already called finish"));

    // The orchestrator keeps its turn going ("hang"): Plyfold stops it shortly after finish
    let done = ultra_finished(&eng, &w.id).await;
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    let result = done.result.clone().unwrap();
    assert_eq!(result["summary"], summary);
    assert_eq!(result["branches"], json!(["plyfold/branch-x"]));
    assert_eq!(result["result"]["tests"], 12);

    let parent_id = parent.id.clone();
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Ok(EngineEvent::TurnEnded { session_id, .. }) = rx.recv().await
                && session_id == parent_id
            {
                break;
            }
        }
    })
    .await
    .expect("the summary was not handed back");
    assert!(log_holds(&eng, &parent.id, &["Workflow: ultra", summary, "\\\"goal\\\": \\\"hang\\\""]).await);
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_ended_ultra_workflow_is_carried_on_by_the_same_orchestrator() {
    use plyfold_store::{UltraTaskStatus, WorkflowStatus};
    use serde_json::json;
    let root = tmp("ultra-continue");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let (w, orch) = running_ultra(&eng, &parent.id, "hang", json!({ "max_sessions": 1 }), None).await;
    assert!(eng.continue_ultra_workflow(&w.id, "More", &[]).is_err(), "it still runs");
    eng.rename_workflow(&w.id, " A better name ").unwrap();
    assert!(eng.rename_workflow(&w.id, " ").is_err());
    eng.orchestrator_call(&orch, "plan_set", json!({ "tasks": [{ "id": "a", "title": "First" }] })).await.unwrap();
    eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "hi" })).await.unwrap();
    eng.orchestrator_call(&orch, "task_wait", json!({ "ids": ["a"] })).await.unwrap();
    eng.orchestrator_call(&orch, "task_done", json!({ "id": "a", "outcome": "done" })).await.unwrap();
    eng.orchestrator_call(&orch, "finish", json!({ "summary": "First part", "branches": ["plyfold/one"] })).await.unwrap();
    assert_eq!(ultra_finished(&eng, &w.id).await.status, WorkflowStatus::Done);
    assert!(!eng.is_orchestrator(&orch));
    assert!(continue_ended(&eng, &w.id, " ", &[]).await.unwrap_err().to_string().contains("what to do next"));

    eng.continue_ultra_workflow(&w.id, "hang on, add a second part", &[]).unwrap();
    assert!(eng.continue_ultra_workflow(&w.id, "Twice", &[]).is_err(), "only once at a time");
    let now = eng.store().get_workflow(&w.id).unwrap();
    assert_eq!((now.status, now.finished_at, now.result.clone()), (WorkflowStatus::Running, None, None));
    let u = now.ultra.unwrap();
    assert_eq!(u.orchestrator.as_deref(), Some(orch.as_str()));
    assert_eq!((u.follow_ups[0].summary.as_deref(), u.follow_ups[0].before.as_str()), (Some("First part"), "done"));
    assert_eq!(u.follow_ups[0].branches, ["plyfold/one"]);
    assert!(log_holds(&eng, &orch, &["add a second part", "count anew"]).await);

    // Its tools are back, the plan is kept, and the one session it may start is counted anew
    let plan = json!({ "tasks": [{ "id": "a", "title": "First" }, { "id": "b", "title": "Second", "depends_on": ["a"] }] });
    let view = eng.orchestrator_call(&orch, "plan_set", plan).await.unwrap();
    assert_eq!(view["ready"], json!(["b"]));
    eng.orchestrator_call(&orch, "task_start", json!({ "id": "b", "prompt": "hi", "from_task": "a" })).await.unwrap();
    eng.orchestrator_call(&orch, "task_wait", json!({ "ids": ["b"] })).await.unwrap();
    eng.orchestrator_call(&orch, "finish", json!({ "summary": "Second part" })).await.unwrap();
    let done = ultra_finished(&eng, &w.id).await;
    assert_eq!(done.status, WorkflowStatus::Done, "{:?}", done.error);
    assert_eq!(done.result.unwrap()["summary"], "Second part");
    assert_eq!(done.title, "A better name", "kept as it runs and ends");
    let u = done.ultra.unwrap();
    assert_eq!(u.tasks.iter().map(|t| t.status).collect::<Vec<_>>(), [UltraTaskStatus::Done, UltraTaskStatus::Ended]);
    assert_eq!(done.agents.iter().filter(|a| a.session == orch).count(), 1, "no second orchestrator");
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn files_attached_to_an_ultra_workflow_reach_the_orchestrator_and_the_tasks_it_names() {
    use plyfold_core::Attachment;
    use serde_json::json;
    let root = tmp("ultra-files");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    // Not committed, and changed after it was sent: the sessions still get it as it was
    let spec = repo.join("spec.md");
    std::fs::write(&spec, "as it was").unwrap();
    let file = |path: &std::path::Path| Attachment::File { path: path.to_string_lossy().into_owned() };
    let refused = eng.request_ultra_workflow_by_person(&parent.id, ultra_request("hang", json!({})), vec![file(&repo)]).await.unwrap_err().to_string();
    assert!(refused.contains("not a file"), "{refused}");
    let w = eng.request_ultra_workflow_by_person(&parent.id, ultra_request("hang", json!({})), vec![file(&spec)]).await.unwrap();
    std::fs::write(&spec, "changed").unwrap();
    assert_eq!(w.ultra.as_ref().unwrap().files[0].name, "spec.md");
    let orch = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Some(id) = eng.store().get_workflow(&w.id).unwrap().ultra.unwrap().orchestrator
                && eng.store().get_session(&id).unwrap().status == plyfold_store::SessionStatus::Working
            {
                break id;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the orchestrator did not start");
    let copy = |session: &str, name: &str| {
        let wt = eng.store().get_session(session).unwrap().worktree_path.unwrap();
        std::fs::read_to_string(std::path::Path::new(&wt).join(".plyfold/files").join(name))
    };
    assert_eq!(copy(&orch, "spec.md").unwrap(), "as it was");
    assert!(log_holds(&eng, &orch, &["The person attached files", "resource_link", "spec.md"]).await);

    let plan = json!({ "tasks": [{ "id": "a", "title": "With" }, { "id": "b", "title": "Without" }] });
    eng.orchestrator_call(&orch, "plan_set", plan).await.unwrap();
    let unknown = eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "hi", "files": ["../spec.md"] })).await.unwrap_err();
    assert!(unknown.to_string().contains("no attached file"), "{unknown}");
    eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "hi", "files": ["spec.md"] })).await.unwrap();
    eng.orchestrator_call(&orch, "task_start", json!({ "id": "b", "prompt": "hi" })).await.unwrap();
    eng.orchestrator_call(&orch, "task_wait", json!({ "timeout_seconds": 50 })).await.unwrap();
    let session = |id: &str| {
        let u = eng.store().get_workflow(&w.id).unwrap().ultra.unwrap();
        u.tasks.into_iter().find(|t| t.id == id).unwrap().session.unwrap()
    };
    assert_eq!(copy(&session("a"), "spec.md").unwrap(), "as it was");
    assert!(copy(&session("b"), "spec.md").is_err());
    // Never part of the work itself
    let wt = eng.store().get_session(&session("a")).unwrap().worktree_path.unwrap();
    let status = std::process::Command::new("git").args(["status", "--porcelain"]).current_dir(&wt).output().unwrap();
    assert!(!String::from_utf8_lossy(&status.stdout).contains(".plyfold/"), "{status:?}");
    eng.orchestrator_call(&orch, "finish", json!({ "summary": "First part" })).await.unwrap();
    ultra_finished(&eng, &w.id).await;

    // Carried on with a file and no words: a name of its own, and only the new one is sent again
    continue_ended(&eng, &w.id, "", &[file(&spec)]).await.unwrap();
    assert!(log_holds(&eng, &orch, &["What the attached files call for", "spec-2.md"]).await);
    assert_eq!(copy(&orch, "spec-2.md").unwrap(), "changed");
    assert_eq!(copy(&orch, "spec.md").unwrap(), "as it was");
    eng.stop_workflow(&w.id).await.unwrap();
    ultra_finished(&eng, &w.id).await;
    // Pressed once more as it ended, Stop has nothing to do
    eng.stop_workflow(&w.id).await.unwrap();
    eng.close_session(&parent.id).await.unwrap();
    let kept = root.join("state/ultra-files").join(&w.id);
    assert!(kept.is_dir());
    eng.trash_session(&parent.id).await.unwrap();
    eng.delete_session(&parent.id, true).await.unwrap();
    assert!(!kept.exists());
}

#[tokio::test]
async fn a_stopped_ultra_workflow_goes_on_even_without_its_orchestrator() {
    use plyfold_store::{UltraTaskStatus, WorkflowStatus};
    use serde_json::json;
    let root = tmp("ultra-resume");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    // One that was never allowed has no limits the person agreed to
    let asked = eng.request_ultra_workflow(&parent.id, ultra_request("hang", json!({}))).await.unwrap();
    eng.store().fail_unfinished_workflows("closed").unwrap();
    assert!(eng.continue_ultra_workflow(&asked.id, "", &[]).unwrap_err().to_string().contains("never allowed"));

    let (w, orch) = running_ultra(&eng, &parent.id, "hang", json!({}), None).await;
    eng.orchestrator_call(&orch, "plan_set", json!({ "tasks": [{ "id": "a", "title": "First" }] })).await.unwrap();
    eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "hang" })).await.unwrap();
    tokio::time::timeout(Duration::from_secs(30), async {
        while eng.store().get_workflow(&w.id).unwrap().ultra.unwrap().tasks[0].session.is_none() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    eng.stop_workflow(&w.id).await.unwrap();
    assert_eq!(ultra_finished(&eng, &w.id).await.status, WorkflowStatus::Stopped);
    tokio::time::sleep(Duration::from_millis(300)).await;
    eng.trash_session(&orch).await.unwrap();

    continue_ended(&eng, &w.id, "", &[]).await.unwrap();
    let next = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            if let Some(id) = eng.store().get_workflow(&w.id).unwrap().ultra.unwrap().orchestrator
                && eng.is_orchestrator(&id)
                && eng.store().get_session(&id).unwrap().status == plyfold_store::SessionStatus::Working
            {
                break id;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("no orchestrator took over");
    assert_ne!(next, orch);
    assert_eq!(eng.store().get_workflow(&w.id).unwrap().ultra.unwrap().tasks[0].status, UltraTaskStatus::Ended);
    assert!(log_holds(&eng, &next, &["Another orchestrator", "from where it stopped"]).await);
    eng.stop_workflow(&w.id).await.unwrap();
    ultra_finished(&eng, &w.id).await;
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_orchestrator_is_known_as_one_while_its_agent_starts_and_reopens() {
    use serde_json::{Value, json};
    let root = tmp("ultra-role");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    eng.enable_session_mailbox(std::env::current_exe().unwrap()).await.unwrap();
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    // Its turn ends without finish, so Plyfold reopens it once to ask for that
    let w = eng.request_ultra_workflow(&parent.id, ultra_request("Ship it", json!({ "profile": "mock-lister" }))).await.unwrap();
    eng.approve_workflow(&w.id, None).unwrap();
    let done = ultra_finished(&eng, &w.id).await;
    let u = done.ultra.unwrap();
    assert_eq!(u.nudges, 1);
    let worktree = eng.store().get_session(u.orchestrator.as_deref().unwrap()).unwrap().worktree_path.unwrap();
    let roles = std::fs::read_to_string(Path::new(&worktree).join("roles.txt")).unwrap();
    let roles: Vec<Value> = roles.lines().map(|l| serde_json::from_str(l).unwrap_or(Value::Null)).collect();
    assert_eq!(roles, [json!({ "workflow": true, "orchestrator": true }), json!({ "workflow": true, "orchestrator": true })]);
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_ultra_workflow_restarts_a_failed_orchestrator_once_then_asks_it_to_finish() {
    use plyfold_store::WorkflowStatus;
    use serde_json::json;
    let root = tmp("ultra-retry");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    // Its first turn fails; later turns answer and end without finish
    let w = eng.request_ultra_workflow(&parent.id, ultra_request("Ship it\nmock-turns: [{\"fail\": \"API Error: 500 overloaded\"}]", json!({}))).await.unwrap();
    eng.approve_workflow(&w.id, None).unwrap();

    let done = ultra_finished(&eng, &w.id).await;
    assert_eq!(done.status, WorkflowStatus::Failed);
    assert!(done.error.as_deref().unwrap_or_default().contains("after Plyfold asked it to continue or finish"), "{:?}", done.error);
    let u = done.ultra.as_ref().unwrap();
    assert_eq!((u.restarts, u.nudges), (1, 1));
    let orch = u.orchestrator.clone().unwrap();
    assert!(
        log_holds(
            &eng,
            &orch,
            &[
                "Plyfold restarted you after your turn failed: ",
                "API Error: 500 overloaded",
                "The plan and the state of each task now",
                "your turn ended without finish"
            ]
        )
        .await,
        "the restart quotes the error and carries the plan, then it was asked to continue or finish"
    );
    let kinds: Vec<&str> = done.audit.iter().map(|a| a.kind.as_str()).collect();
    assert!(kinds.contains(&"retry") && kinds.contains(&"nudge"), "{kinds:?}");
    let row = done.agents.iter().find(|a| a.session == orch).unwrap();
    assert_eq!(row.retries, 1);
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_ultra_workflow_wakes_its_orchestrator_when_a_task_ends() {
    use plyfold_store::WorkflowStatus;
    use serde_json::json;
    let root = tmp("ultra-wake");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let eng = engine(&root.join("state"), 60_000);
    let parent = eng
        .start_session(StartSession { profile: "mock".into(), title: "lead".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    // "silent": the orchestrator's first turn takes a few seconds, then ends while its task still works
    let (w, orch) = running_ultra(&eng, &parent.id, "silent", json!({}), None).await;
    eng.orchestrator_call(&orch, "plan_set", json!({ "tasks": [{ "id": "a", "title": "A" }] })).await.unwrap();
    eng.orchestrator_call(&orch, "task_start", json!({ "id": "a", "prompt": "silent then answer slowly" })).await.unwrap();

    let done = ultra_finished(&eng, &w.id).await;
    // It never calls finish: woken once with the task, asked once to go on, then failed
    assert_eq!(done.status, WorkflowStatus::Failed);
    let u = done.ultra.as_ref().unwrap();
    assert_eq!((u.wakes, u.nudges, u.restarts), (1, 1, 0));
    assert!(!u.tasks[0].unreported, "the wake-up reported it");
    assert!(log_holds(&eng, &orch, &["news while your turn was over", "echo: silent then answer slowly"]).await, "the wake-up carries the result");
    eng.close_session(&parent.id).await.unwrap();
}

#[tokio::test]
async fn an_agent_exiting_mid_turn_leaves_the_session_in_error() {
    let root = tmp("exit-mid-turn");
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git_repo(&repo);
    let pidfile = root.join("agent.pid");
    let toml = format!(
        r#"
[agents.mock]
command = '{mock_path}'
env = {{ MOCK_PID_FILE = '{pidfile}' }}
"#,
        mock_path = mock_agent().display(),
        pidfile = pidfile.display(),
    );
    let eng = Engine::open(EngineOptions {
        state_dir: root.join("state"),
        data_dir: None,
        config: Config::from_toml(&toml).unwrap(),
        secrets: Arc::new(MemoryStore::default()),
        stall_after: Duration::from_millis(60_000),
    })
    .unwrap();
    let s = eng
        .start_session(StartSession { profile: "mock".into(), title: "Crash".into(), repo: repo.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();
    let mut rx = eng.subscribe();
    eng.prompt(&s.id, "hang").await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Update { session_id, update } if session_id == &s.id && update["content"]["text"] == "working forever..."))
        .await;

    let pid: u32 = std::fs::read_to_string(&pidfile).expect("the mock agent wrote its pid").trim().parse().unwrap();
    #[cfg(unix)]
    assert!(Command::new("kill").args(["-9", &pid.to_string()]).status().unwrap().success());
    #[cfg(windows)]
    assert!(Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).status().unwrap().success());

    let mut statuses = Vec::new();
    let mut turn_ended = false;
    let mut saw_error = false;
    tokio::time::timeout(Duration::from_secs(10), async {
        while !turn_ended || !saw_error {
            match rx.recv().await.unwrap() {
                EngineEvent::TurnEnded { session_id, error, .. } if session_id == s.id => {
                    assert!(error.is_some(), "expected a turn error when the agent exited");
                    turn_ended = true;
                }
                EngineEvent::Status { session_id, status } if session_id == s.id => {
                    statuses.push(status);
                    if status == Status::Error {
                        saw_error = true;
                    }
                }
                _ => {}
            }
        }
    })
    .await
    .expect("turn end and error status should both arrive");

    tokio::time::sleep(Duration::from_millis(50)).await;
    while let Ok(ev) = rx.try_recv() {
        if let EngineEvent::Status { session_id, status } = ev
            && session_id == s.id
        {
            statuses.push(status);
        }
    }

    assert!(!eng.is_running(&s.id));
    assert_eq!(eng.store().get_session(&s.id).unwrap().status, Status::Error);
    assert!(!statuses.contains(&Status::Idle), "unexpected Idle status after mid-turn exit: {statuses:?}");
}

#[tokio::test]
async fn a_stalled_turn_that_fails_without_updates_can_be_suspended_afterwards() {
    let base = tmp("stall-suspend");
    git_repo(&base);
    let eng = engine(&base.join("state"), 100);
    let mut rx = eng.subscribe();
    let s = eng
        .start_session(StartSession { profile: "mock".into(), title: "stall-suspend".into(), repo: base.clone(), worktree: false, ..Default::default() })
        .await
        .unwrap();

    eng.prompt(&s.id, r#"mock-turns: [{"fail": "upstream timed out", "wait_ms": 350}]"#).await.unwrap();
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { session_id, status: Status::Stalled } if session_id == &s.id)).await;
    wait_for(&mut rx, |e| matches!(e, EngineEvent::Status { session_id, status: Status::Idle } if session_id == &s.id)).await;

    // Once the failed turn returns to Idle without any trailing session/update, the previous stall must not block suspend or restart
    eng.suspend_session(&s.id).await.unwrap();
    assert!(!eng.is_running(&s.id));
    assert_eq!(eng.store().get_session(&s.id).unwrap().status, Status::Suspended);
    eng.close_session(&s.id).await.unwrap();
}
