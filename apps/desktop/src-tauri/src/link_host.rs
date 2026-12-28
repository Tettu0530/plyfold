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
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tauri::ipc::{CallbackFn, Channel, InvokeBody, InvokeResponse, InvokeResponseBody};
use tauri::webview::InvokeRequest;
use tauri::{AppHandle, Manager};
use tokio::sync::{broadcast, mpsc, oneshot};

use crate::link::VERSION;
use crate::remote::Remote;
use crate::{AppState, commands, shell, terminal};

/// A prompt may carry several photos
const MAX_CALL: usize = 64 * 1024 * 1024;
const PULSE: Duration = Duration::from_secs(15);

/// What a linked computer may ask for. A new command stays out until it is added here
const ALLOWED: &[&str] = &[
    // Sessions
    "answer_form",
    "arrange_session",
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
    "pull_request",
    "rename_branch",
    "session_diff",
    "session_diff_stats",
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
    crate::link::left(remote.app(), &remote, &device).map_or(StatusCode::INTERNAL_SERVER_ERROR, |()| StatusCode::NO_CONTENT)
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
    match run(remote.app(), call).await {
        Ok(InvokeResponseBody::Json(text)) => ([(header::CONTENT_TYPE, "application/json")], text).into_response(),
        Ok(InvokeResponseBody::Raw(bytes)) => ([(header::CONTENT_TYPE, "application/octet-stream")], bytes).into_response(),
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
        ErrandCall::Place { profile, origin, folder } => tauri::async_runtime::spawn_blocking(move || {
            engine.errand_place(&profile, origin.as_deref(), &folder).map(|place| json!(place)).map_err(crate::err)
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string())),
        ErrandCall::Start(errand) => {
            // On its own, so a connection that ends does not leave it half started
            let started = tauri::async_runtime::spawn(async move { engine.start_errand(errand).await.map_err(crate::err) });
            started.await.unwrap_or_else(|e| Err(e.to_string())).and_then(|r| to_json(serde_json::to_value(r)))
        }
        ErrandCall::Ended { session } => tauri::async_runtime::spawn_blocking(move || engine.errand_ended(&session).map_err(crate::err))
            .await
            .unwrap_or_else(|e| Err(e.to_string()))
            .and_then(|r| to_json(serde_json::to_value(r))),
    };
    match answer {
        Ok(value) => Json(value).into_response(),
        Err(error) => (StatusCode::UNPROCESSABLE_ENTITY, Json(Value::from(error))).into_response(),
    }
}

/// Run a command as this app's own window would
async fn run(app: &AppHandle, call: Call) -> Result<InvokeResponseBody, Value> {
    let window = app.get_webview("main").ok_or("The main window is closed")?;
    let request = InvokeRequest {
        cmd: call.cmd,
        // Nothing in the window answers to these: the reply goes to the responder below
        callback: CallbackFn(0),
        error: CallbackFn(0),
        url: window.url().map_err(|e| e.to_string())?,
        body: InvokeBody::Json(call.args),
        headers: HeaderMap::new(),
        invoke_key: app.invoke_key().to_string(),
    };
    let (tx, rx) = oneshot::channel();
    // A command that is not async runs on the thread that hands it over
    tauri::async_runtime::spawn_blocking(move || {
        window.on_message(
            request,
            Box::new(move |_, _, response, _, _| {
                let _ = tx.send(response);
            }),
        );
    })
    .await
    .map_err(|e| e.to_string())?;
    match rx.await {
        Ok(InvokeResponse::Ok(body)) => Ok(body),
        Ok(InvokeResponse::Err(error)) => Err(error.0),
        Err(_) => Err("The command did not answer".into()),
    }
}

/// One line of a stream: what the command sent on its channel (`c`, or bytes as `b`), then what it returned (`r`/`e`)
fn line(value: &Value) -> Vec<u8> {
    let mut line = value.to_string().into_bytes();
    line.push(b'\n');
    line
}

fn channel<T: tauri::ipc::IpcResponse>(tx: &mpsc::UnboundedSender<Vec<u8>>) -> Channel<T> {
    let tx = tx.clone();
    Channel::new(move |body| {
        let sent = match body {
            // Already JSON: put it in as it is
            InvokeResponseBody::Json(text) => tx.send(format!("{{\"c\":{text}}}\n").into_bytes()),
            InvokeResponseBody::Raw(bytes) => tx.send(line(&json!({ "b": base64::engine::general_purpose::STANDARD.encode(bytes) }))),
        };
        sent.map_err(|_| std::io::Error::from(std::io::ErrorKind::BrokenPipe).into())
    })
}

fn args<T: DeserializeOwned>(args: Value) -> Result<T, String> {
    serde_json::from_value(args).map_err(|e| e.to_string())
}

#[derive(Deserialize)]
struct StartSessionArgs {
    profile: String,
    repo: String,
    title: String,
    worktree: bool,
    branch: Option<commands::sessions::StartBranch>,
}

#[derive(Deserialize)]
struct StartChatArgs {
    profile: String,
    title: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdoptArgs {
    profile: String,
    repo: String,
    acp_session_id: String,
    title: String,
    worktree: bool,
}

#[derive(Deserialize)]
struct ShellArgs {
    session: String,
    command: String,
}

#[derive(Deserialize)]
struct TerminalArgs {
    session: String,
    rows: u16,
    cols: u16,
}

/// What a stream leaves running here if the other computer goes away
#[derive(Clone, Copy)]
enum Left {
    Terminal(u32),
    Shell(u32),
}

/// The commands that report while they run. A channel made from the other window's arguments would write into this
/// app's window, so these are called with one of ours
async fn start(app: &AppHandle, call: Call, tx: &mpsc::UnboundedSender<Vec<u8>>) -> Result<(Value, Option<Left>), String> {
    let state = app.state::<AppState>();
    let window = || app.get_webview("main").ok_or("The main window is closed");
    let record = |r| serde_json::to_value(r).map_err(|e| e.to_string());
    Ok(match call.cmd.as_str() {
        "start_session" => {
            let a: StartSessionArgs = args(call.args)?;
            (record(commands::sessions::start_session(state, a.profile, a.repo, a.title, a.worktree, a.branch, channel(tx)).await?)?, None)
        }
        "start_chat" => {
            let a: StartChatArgs = args(call.args)?;
            (record(commands::sessions::start_chat(state, a.profile, a.title, channel(tx)).await?)?, None)
        }
        "adopt_cli_session" => {
            let a: AdoptArgs = args(call.args)?;
            (record(commands::sessions::adopt_cli_session(state, a.profile, a.repo, a.acp_session_id, a.title, a.worktree, channel(tx)).await?)?, None)
        }
        "start_shell" => {
            let a: ShellArgs = args(call.args)?;
            let id = shell::start_shell(window()?, state, a.session, a.command, channel(tx)).await?;
            (id.into(), Some(Left::Shell(id)))
        }
        "start_terminal" => {
            let a: TerminalArgs = args(call.args)?;
            let id = terminal::start_terminal(window()?, state, a.session, a.rows, a.cols, channel(tx)).await?;
            (id.into(), Some(Left::Terminal(id)))
        }
        _ => return Err("Unknown command".into()),
    })
}

async fn stream(Shared(remote): Shared<Arc<Remote>>, request: Request) -> Response {
    let (device, call) = match call(&remote, request).await {
        Ok(call) => call,
        Err(status) => return status.into_response(),
    };
    let (tx, rx) = mpsc::unbounded_channel();
    tauri::async_runtime::spawn(async move {
        let app = remote.app().clone();
        let (reply, left) = match start(&app, call, &tx).await {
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
        let state = app.state::<AppState>();
        if let Some(window) = app.get_webview("main") {
            let _ = match left {
                Left::Terminal(id) => terminal::stop_terminal(window, state, id).await,
                Left::Shell(id) => shell::stop_shell(window, state, id).await,
            };
        }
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
    tauri::async_runtime::spawn(async move {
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
        // These take a channel: through `invoke` it would write into this app's window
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
    fn a_channel_passes_json_and_bytes_on_as_lines() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        channel::<Value>(&tx).send(json!({ "a": "x\ny" })).unwrap();
        channel::<tauri::ipc::Response>(&tx).send(tauri::ipc::Response::new(vec![0u8, 255])).unwrap();
        assert_eq!(rx.try_recv().unwrap(), b"{\"c\":{\"a\":\"x\\ny\"}}\n");
        assert_eq!(rx.try_recv().unwrap(), b"{\"b\":\"AP8=\"}\n");
        drop(rx);
        assert!(channel::<Value>(&tx).send(json!(1)).is_err());
    }
}
