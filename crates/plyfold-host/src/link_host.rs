//! Another computer's Plyfold working on this one's sessions: the side that is worked on.
//!
//! A linked computer shows this one's sessions beside its own, and what its page would ask of its own app about them is
//! asked here instead. Only a paired computer that someone at this one gave full control gets through, and only the commands
//! listed below: profiles, keys, plugins, settings, pairing, updating and quitting have no way in. Terminals do, so
//! full control is as good as sitting here.

use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;

use axum::Json;
use axum::body::Body;
use axum::extract::{Request, State as Shared};
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{broadcast, mpsc};

use crate::dispatch::{Reply, Sink, dispatch, stream as run_stream};
use crate::link::VERSION;
use crate::remote::Remote;
use crate::{Host, shell, terminal};

/// A prompt may carry several photos
const MAX_CALL: usize = 64 * 1024 * 1024;
const PULSE: Duration = Duration::from_secs(15);

/// What a linked computer may ask for. A new command stays out until it is added here
const ALLOWED: &[&str] = &[
    // Sessions
    "answer_form",
    "arrange_session",
    "background_command",
    "cancel",
    "cancel_resume",
    "cancel_subagent",
    "change_folder",
    "close_session",
    "close_side_chat",
    "context_breakdown",
    "delete_session",
    "drop_mail",
    "empty_trash",
    "fork_session",
    "fork_session_at",
    "get_approval_mode",
    "hand_over",
    "has_context_breakdown",
    "list_cli_sessions",
    "list_sessions",
    "open_side_chat",
    "prepare_profile_task",
    "prepare_session_message",
    "prompt",
    "prompt_image",
    "rename_session",
    "reopen_session",
    "reset_context",
    "respond_permission",
    "restart_session",
    "restore_session",
    "resume_now",
    "review_now",
    "rewind_session",
    "save_transcript_pages",
    "scheduled_resumes",
    "send_mail_now",
    "session_history",
    "session_info",
    "set_approval_mode",
    "set_by_category",
    "set_reviewer",
    "set_run_group",
    "steer_prompt",
    "suspend_session",
    "transcript_pages",
    "trash_session",
    "uncommitted_files",
    "unmerged_commits",
    "usage_summary",
    "waiting_mail",
    "worktree_sizes",
    "write_handoff",
    // Comparisons
    "candidate_diff_snapshot",
    "candidate_evidence",
    "check_report",
    "combine_comparison",
    "compare_candidates",
    "compare_summary",
    "compare_verdict",
    "comparison_history",
    "comparison_review",
    "comparison_revision",
    "comparison_selection",
    "delete_comparison",
    "preview_combine",
    "record_comparison",
    "save_candidate_checks",
    "set_comparison_reason",
    // Workflows
    "answer_workflow",
    "approve_workflow",
    "continue_ultra_workflow",
    "deny_workflow",
    "rename_workflow",
    "request_ultra_workflow",
    "stop_workflow",
    "ultra_runs",
    "workflow_activity",
    "workflow_script",
    "workflows",
    // Git
    "branch_status",
    "branches",
    "check_log",
    "commit_message",
    "commit_session",
    "create_pr",
    "diff_branches",
    "discard_session_changes",
    "folder_is_git",
    "gh_status",
    "git_abort",
    "git_checkout",
    "git_fetch",
    "git_history",
    "git_info",
    "git_pull",
    "git_push",
    "git_sync",
    "init_git",
    "merge_session",
    "pr_feedback",
    "pull_request",
    "rename_branch",
    "session_diff",
    "session_diff_stats",
    "set_pull_request",
    "start_branches",
    "trust_repo",
    "untrusted_repo",
    "worktree_status",
    // Files and folders
    "answer_setup",
    "complete_dirs",
    "file_hash",
    "file_patch",
    "file_states",
    "list_dir",
    "list_repos",
    "list_skills",
    "list_tasks",
    "read_file_bytes",
    "read_image",
    "read_text_file",
    "rename_repo",
    "repo_file_config",
    "rerun_setup",
    "save_repo_settings",
    "save_tasks",
    "search_contents",
    "search_files",
    "setup_progress",
    "write_text_file",
    // The terminal and `!command`, once started
    "resize_terminal",
    "stop_shell",
    "stop_terminal",
    "write_terminal",
    // Read only: what the page needs to show
    "agents",
    "app_info",
    "expand_plugin_command",
    "get_settings",
    "list_plugins",
    "list_profiles",
    "list_providers",
    "plugin_commands",
    "profile_options",
    "profile_quota",
    "provider_models",
    "source_items",
];

/// The same, of the commands that report while they run
const ALLOWED_STREAMS: &[&str] = &["adopt_cli_session", "start_chat", "start_session", "start_shell", "start_terminal"];

#[derive(Deserialize)]
struct Call {
    cmd: String,
    #[serde(default)]
    args: Value,
}

pub(crate) fn routes() -> axum::Router<Arc<Remote>> {
    axum::Router::new()
        .route("/api/link/invoke", post(invoke))
        .route("/api/link/stream", post(stream))
        .route("/api/link/events", get(events))
        .route("/api/link/errand", post(errand))
        .route_layer(axum::middleware::from_fn(same_version))
        // Any version may ask which this one is, and unlink
        .route("/api/link/hello", get(hello))
        .route("/api/link/leave", post(leave))
}

/// Asked at every call: either side may be updated after the two were linked
async fn same_version(request: Request, next: axum::middleware::Next) -> Response {
    if request.headers().get(VERSION).is_some_and(|v| v == env!("CARGO_PKG_VERSION")) {
        return next.run(request).await;
    }
    (StatusCode::UPGRADE_REQUIRED, [(VERSION, env!("CARGO_PKG_VERSION"))]).into_response()
}

/// Both sides must be the same version: the page of one talks to the app of the other
async fn hello(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap) -> Response {
    Json(json!({ "version": env!("CARGO_PKG_VERSION"), "full": remote.controls(&headers).is_ok() })).into_response()
}

/// The other computer unlinked this one, or refused while this one was still linking with it
async fn leave(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap) -> StatusCode {
    let Some(device) = remote.devices.leaves(&headers) else { return StatusCode::NO_CONTENT };
    let Some(host) = remote.host() else { return StatusCode::SERVICE_UNAVAILABLE };
    crate::link::left(&host, &device).map_or(StatusCode::INTERNAL_SERVER_ERROR, |()| StatusCode::NO_CONTENT)
}

/// Read a call, once the sender is known to have full control
async fn call(remote: &Remote, request: Request) -> Result<(String, Call), StatusCode> {
    let device = remote.controls(request.headers())?;
    let bytes = axum::body::to_bytes(request.into_body(), MAX_CALL).await.map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    Ok((device, serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?))
}

async fn invoke(Shared(remote): Shared<Arc<Remote>>, request: Request) -> Response {
    let (_, call) = match call(&remote, request).await {
        Ok(call) => call,
        Err(status) => return status.into_response(),
    };
    if !ALLOWED.contains(&call.cmd.as_str()) {
        return StatusCode::NOT_FOUND.into_response();
    }
    let Some(host) = remote.host() else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    match dispatch(&host, &call.cmd, call.args).await {
        Ok(Reply::Json(text)) => ([(header::CONTENT_TYPE, "application/json")], text).into_response(),
        Ok(Reply::Bytes(bytes)) => ([(header::CONTENT_TYPE, "application/octet-stream")], bytes).into_response(),
        Err(error) => (StatusCode::UNPROCESSABLE_ENTITY, Json(error)).into_response(),
    }
}

/// Work a person at the other computer sent here by naming a profile of this one (plyfold_core::errand)
#[derive(Deserialize, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ErrandCall {
    /// The agent and the repository here for it
    Place {
        profile: String,
        origin: Option<String>,
        folder: String,
    },
    Start(plyfold_core::errand::Errand),
    /// How it ended, null while it works
    Ended {
        session: String,
    },
}

async fn errand(Shared(remote): Shared<Arc<Remote>>, request: Request) -> Response {
    if let Err(status) = remote.controls(request.headers()) {
        return status.into_response();
    }
    let Ok(bytes) = axum::body::to_bytes(request.into_body(), MAX_CALL).await else { return StatusCode::PAYLOAD_TOO_LARGE.into_response() };
    let Ok(call) = serde_json::from_slice::<ErrandCall>(&bytes) else { return StatusCode::BAD_REQUEST.into_response() };
    let engine = remote.engine().clone();
    let to_json = |v: Result<Value, serde_json::Error>| v.map_err(|e| e.to_string());
    let answer = match call {
        // Asks git about each known repository
        ErrandCall::Place { profile, origin, folder } => {
            tokio::task::spawn_blocking(move || engine.errand_place(&profile, origin.as_deref(), &folder).map(|place| json!(place)).map_err(crate::err))
                .await
                .unwrap_or_else(|e| Err(e.to_string()))
        }
        ErrandCall::Start(errand) => {
            // On its own, so a connection that ends does not leave it half started
            let started = tokio::spawn(async move { engine.start_errand(errand).await.map_err(crate::err) });
            started.await.unwrap_or_else(|e| Err(e.to_string())).and_then(|r| to_json(serde_json::to_value(r)))
        }
        ErrandCall::Ended { session } => tokio::task::spawn_blocking(move || engine.errand_ended(&session).map_err(crate::err))
            .await
            .unwrap_or_else(|e| Err(e.to_string()))
            .and_then(|r| to_json(serde_json::to_value(r))),
    };
    match answer {
        Ok(value) => Json(value).into_response(),
        Err(error) => (StatusCode::UNPROCESSABLE_ENTITY, Json(Value::from(error))).into_response(),
    }
}

/// One line of a stream: what the command sent on its channel (`c`, or bytes as `b`), then what it returned (`r`/`e`)
fn line(value: &Value) -> Vec<u8> {
    let mut line = value.to_string().into_bytes();
    line.push(b'\n');
    line
}

fn sink(tx: &mpsc::UnboundedSender<Vec<u8>>) -> Sink {
    let tx = tx.clone();
    Sink::new(move |reply| {
        let line = match reply {
            // Already JSON: put it in as it is
            Reply::Json(text) => format!("{{\"c\":{text}}}\n").into_bytes(),
            Reply::Bytes(bytes) => line(&json!({ "b": base64::engine::general_purpose::STANDARD.encode(bytes) })),
        };
        tx.send(line).is_ok()
    })
}

/// What a stream leaves running here if the other computer goes away
#[derive(Clone, Copy)]
enum Left {
    Terminal(u32),
    Shell(u32),
}

/// The commands that report while they run
async fn start(host: &Arc<Host>, call: Call, tx: &mpsc::UnboundedSender<Vec<u8>>) -> Result<(Value, Option<Left>), Value> {
    if !ALLOWED_STREAMS.contains(&call.cmd.as_str()) {
        return Err("Unknown command".into());
    }
    let value: Value = match run_stream(host, &call.cmd, call.args, sink(tx)).await? {
        Reply::Json(text) => serde_json::from_str(&text).map_err(|e| e.to_string())?,
        Reply::Bytes(_) => return Err("Not an answer".into()),
    };
    let id = value.as_u64().and_then(|id| u32::try_from(id).ok());
    let left = match call.cmd.as_str() {
        "start_shell" => id.map(Left::Shell),
        "start_terminal" => id.map(Left::Terminal),
        _ => None,
    };
    Ok((value, left))
}

async fn stream(Shared(remote): Shared<Arc<Remote>>, request: Request) -> Response {
    let (device, call) = match call(&remote, request).await {
        Ok(call) => call,
        Err(status) => return status.into_response(),
    };
    let Some(host) = remote.host() else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(async move {
        let (reply, left) = match start(&host, call, &tx).await {
            Ok((value, left)) => (json!({ "r": value }), left),
            Err(error) => (json!({ "e": error }), None),
        };
        let _ = tx.send(line(&reply));
        let Some(left) = left else { return };
        // Until the other side closes it, or may no longer be here
        let mut epoch = remote.epoch();
        loop {
            tokio::select! {
                () = tx.closed() => break,
                changed = epoch.changed() => if changed.is_err() || !remote.in_control(&device) { break },
            }
        }
        let _ = match left {
            Left::Terminal(id) => terminal::stop_terminal(&host, id).await,
            Left::Shell(id) => shell::stop_shell(&host, id).await,
        };
    });
    lines(rx)
}

fn lines(rx: mpsc::UnboundedReceiver<Vec<u8>>) -> Response {
    let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|l| (Ok::<_, Infallible>(l), rx)) });
    ([(header::CONTENT_TYPE, "application/x-ndjson")], Body::from_stream(stream)).into_response()
}

/// Everything the engine reports, one event a line, as this app's own window gets it. Ends when the device may no
/// longer be here, and when it fell too far behind: it then starts over with what is stored
async fn events(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap) -> Response {
    let device = match remote.controls(&headers) {
        Ok(device) => device,
        Err(status) => return status.into_response(),
    };
    remote.seen(&device);
    let (tx, rx) = mpsc::channel::<Vec<u8>>(256);
    let mut feed = remote.engine().subscribe();
    let mut epoch = remote.epoch();
    tokio::spawn(async move {
        // At once, so the other side knows it is connected
        let mut next = b"\n".to_vec();
        loop {
            if tx.send(next).await.is_err() {
                return;
            }
            next = tokio::select! {
                event = feed.recv() => match event {
                    Ok(event) => match serde_json::to_value(&event) {
                        Ok(value) => line(&value),
                        Err(_) => continue_line(),
                    },
                    Err(broadcast::error::RecvError::Lagged(_) | broadcast::error::RecvError::Closed) => return,
                },
                changed = epoch.changed() => {
                    if changed.is_err() || !remote.in_control(&device) {
                        return;
                    }
                    continue_line()
                }
                () = tokio::time::sleep(PULSE) => continue_line(),
            };
        }
    });
    let stream = futures_util::stream::unfold(rx, |mut rx| async move { rx.recv().await.map(|l| (Ok::<_, Infallible>(l), rx)) });
    ([(header::CONTENT_TYPE, "application/x-ndjson")], Body::from_stream(stream)).into_response()
}

/// An empty line: still here
fn continue_line() -> Vec<u8> {
    b"\n".to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_changes_this_computers_setup_has_no_way_in() {
        for cmd in [
            "save_settings",
            "save_profile",
            "delete_profile",
            "set_profile_key",
            "profile_detail",
            "endpoint_models",
            "profile_models",
            "set_profile_model",
            "save_agent",
            "update_agent",
            "add_registry_agent",
            "shared_mcp",
            "save_shared_mcp",
            "approve_plugin",
            "install_plugin_package",
            "set_plugin_secret",
            "set_plugin_hooks",
            "remote_pair",
            "remote_status",
            "remote_set_access",
            "remote_unpair",
            "remote_waiting",
            "remote_rename",
            "link_add",
            "link_found",
            "link_invoke",
            "quit_now",
            "browser_open",
            "open_url",
            "open_in_editor",
            "open_file_default",
        ] {
            assert!(!ALLOWED.contains(&cmd), "{cmd}");
        }
        // The person at the other computer works here as at this one, and may trust a repository
        assert!(ALLOWED.contains(&"untrusted_repo") && ALLOWED.contains(&"trust_repo"));
        // These report while they run: they have a way in of their own, `stream`
        for cmd in ["start_session", "start_chat", "adopt_cli_session", "start_shell", "start_terminal"] {
            assert!(!ALLOWED.contains(&cmd), "{cmd}");
        }
    }

    #[test]
    fn work_for_this_computer_arrives_as_it_was_sent() {
        let request: plyfold_core::delegate::DelegateRequest =
            serde_json::from_value(json!({ "profile": "codex", "prompt": "x\ny", "access": "read_only", "wait_seconds": 0 })).unwrap();
        let errand = plyfold_core::errand::Errand { asker: "s1".into(), repo: "/code/app".into(), request };
        let sent = serde_json::to_string(&ErrandCall::Start(errand)).unwrap();
        let Ok(ErrandCall::Start(got)) = serde_json::from_str(&sent) else { panic!("{sent}") };
        assert_eq!((got.asker.as_str(), got.repo.as_str(), got.request.prompt.as_str()), ("s1", "/code/app", "x\ny"));
        assert_eq!(got.request.access, plyfold_store::Access::ReadOnly);
    }

    #[test]
    fn a_sink_passes_json_and_bytes_on_as_lines() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        assert!(sink(&tx).json(&json!({ "a": "x\ny" })));
        assert!(sink(&tx).bytes(vec![0u8, 255]));
        assert_eq!(rx.try_recv().unwrap(), b"{\"c\":{\"a\":\"x\\ny\"}}\n");
        assert_eq!(rx.try_recv().unwrap(), b"{\"b\":\"AP8=\"}\n");
        drop(rx);
        assert!(!sink(&tx).json(&json!(1)));
    }

    /// A request as a linked computer sends it
    fn request(cookie: &str, cmd: &str, args: &Value) -> Request {
        Request::builder().header(header::COOKIE, cookie).body(json!({ "cmd": cmd, "args": args }).to_string().into()).unwrap()
    }

    async fn body(response: Response) -> Vec<u8> {
        axum::body::to_bytes(response.into_body(), MAX_CALL).await.unwrap().to_vec()
    }

    #[test]
    fn what_is_listed_exists() {
        use crate::dispatch::{COMMANDS, STREAMS};
        // "branches" has never been a command: listed or not, it is not found
        let unknown: Vec<_> = ALLOWED.iter().filter(|cmd| !COMMANDS.contains(cmd)).collect();
        assert_eq!(unknown, [&"branches"]);
        // Every command that reports, but for the one that passes on to yet another computer
        let mut streams: Vec<_> = STREAMS.iter().filter(|cmd| **cmd != "link_stream").copied().collect();
        streams.sort_unstable();
        assert_eq!(streams, ALLOWED_STREAMS);
        for cmd in COMMANDS.iter().filter(|cmd| cmd.starts_with("remote_") || cmd.starts_with("link_")) {
            assert!(!ALLOWED.contains(cmd), "{cmd}");
        }
    }

    #[tokio::test]
    async fn a_linked_computer_gets_no_further_than_the_list() {
        use crate::dispatch::{COMMANDS, STREAMS};
        let (host, dir) = crate::host::empty().await;
        let remote = host.remote.clone();
        let (id, cookie) = remote.devices.add_linking("Desk".into()).unwrap();
        let call = async |cmd: &str, args: Value| invoke(Shared(remote.clone()), request(&cookie, cmd, &args)).await;

        // Not while someone is still linking with it
        assert_eq!(call("list_sessions", json!({})).await.status(), StatusCode::UNAUTHORIZED);
        assert!(remote.devices.let_in(&id).unwrap());

        let answer = call("list_sessions", json!({})).await;
        assert_eq!((answer.status(), body(answer).await), (StatusCode::OK, b"[]".to_vec()));
        let file = dir.path().join("a.bin");
        std::fs::write(&file, [0u8, 255]).unwrap();
        let answer = call("read_file_bytes", json!({ "path": file, "max": 9 })).await;
        assert_eq!(answer.headers()[header::CONTENT_TYPE], "application/octet-stream");
        assert_eq!(body(answer).await, [0, 255]);
        let answer = call("read_file_bytes", json!({ "path": file })).await;
        assert_eq!(answer.status(), StatusCode::UNPROCESSABLE_ENTITY);
        assert!(serde_json::from_slice::<String>(&body(answer).await).unwrap().contains("missing required key max"));

        for cmd in COMMANDS.iter().chain(STREAMS).filter(|cmd| !ALLOWED.contains(cmd)) {
            assert_eq!(call(cmd, json!({})).await.status(), StatusCode::NOT_FOUND, "{cmd}");
        }
        for cmd in ["link_stream", "save_settings", "list_sessions"] {
            let answer = stream(Shared(remote.clone()), request(&cookie, cmd, &json!({}))).await;
            assert_eq!(body(answer).await, b"{\"e\":\"Unknown command\"}\n", "{cmd}");
        }

        remote.devices.forget(&id).unwrap();
        assert_eq!(call("list_sessions", json!({})).await.status(), StatusCode::UNAUTHORIZED);
    }
}
