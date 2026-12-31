//! The bundled Open Artifact runtime, MCP server, local editor, and persistent harness bridge.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use plyfold_acp::schema::{EnvVariable, McpServerStdio};
use plyfold_core::{CoreError, Engine, EngineEvent, Status};
use plyfold_store::SessionRecord;
use serde::Serialize;
use serde_json::{Value, json};
use tauri::{App, AppHandle, Emitter, Manager, State, Url, Webview};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};

use crate::{AppState, CmdResult};

/// Tauri event name for Open Artifact bridge actions forwarded to the UI.
pub const ARTIFACT_EVENT: &str = "artifact";

const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const SYNC_TIMEOUT: Duration = Duration::from_secs(5);
const BACKOFF_INITIAL: Duration = Duration::from_secs(1);
const BACKOFF_MAX: Duration = Duration::from_secs(15);

/// Events pushed from the Open Artifact harness bridge to the desktop UI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ArtifactEvent {
    /// Open an artifact view in `ArtifactPane` (from `host.open`).
    OpenArtifact { url: String },
    /// A prompt from Ask Agent started a turn on `session` (so the UI updates a loaded transcript).
    TurnStarted { session: String, text: String },
    /// `session` was busy when Ask Agent sent a message, so enqueue it in the UI queue.
    EnqueuePrompt { session: String, text: String },
}

#[derive(Debug, Clone)]
struct TrackedSession {
    title: String,
    status: &'static str,
}

#[derive(Debug)]
enum SyncOp {
    Attach { session: String, title: String, status: &'static str },
    Status { session: String, status: &'static str },
    Rename { session: String, title: String },
    Detach { session: String },
}

type PendingMap = HashMap<u64, oneshot::Sender<Result<Value, String>>>;

#[derive(Clone)]
struct BridgeConn {
    writer: mpsc::UnboundedSender<String>,
    pending: Arc<Mutex<PendingMap>>,
    next_id: Arc<AtomicU64>,
}

impl BridgeConn {
    fn new(writer: mpsc::UnboundedSender<String>) -> Self {
        Self { writer, pending: Arc::new(Mutex::new(HashMap::new())), next_id: Arc::new(AtomicU64::new(1)) }
    }

    async fn call(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let line = serde_json::to_string(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).map_err(|e| e.to_string())?;
        if self.writer.send(line).is_err() {
            self.pending.lock().unwrap().remove(&id);
            return Err("bridge disconnected".into());
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err("bridge disconnected".into()),
            Err(_) => {
                self.pending.lock().unwrap().remove(&id);
                Err("bridge request timed out".into())
            }
        }
    }

    fn respond(&self, id: Value, result: Value) {
        if let Ok(line) = serde_json::to_string(&json!({ "jsonrpc": "2.0", "id": id, "result": result })) {
            let _ = self.writer.send(line);
        }
    }

    fn respond_error(&self, id: Value, code: i64, message: &str) {
        if let Ok(line) = serde_json::to_string(&json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })) {
            let _ = self.writer.send(line);
        }
    }

    fn resolve_reply(&self, id: u64, reply: &Value) {
        if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
            let outcome = if let Some(result) = reply.get("result") {
                Ok(result.clone())
            } else {
                let message = reply.get("error").and_then(|e| e.get("message")).and_then(Value::as_str).unwrap_or("rpc error");
                Err(message.to_string())
            };
            let _ = tx.send(outcome);
        }
    }

    fn fail_all(&self) {
        let mut pending = self.pending.lock().unwrap();
        for (_, tx) in pending.drain() {
            let _ = tx.send(Err("bridge disconnected".into()));
        }
    }
}

struct RuntimeInner {
    node: PathBuf,
    cli: PathBuf,
    launcher: PathBuf,
    home: PathBuf,
    data_dir: PathBuf,
    sessions: Mutex<HashMap<String, TrackedSession>>,
    bridge: Mutex<Option<BridgeConn>>,
    sync_tx: Mutex<Option<mpsc::UnboundedSender<SyncOp>>>,
    started: AtomicBool,
}

#[derive(Clone)]
pub struct Runtime {
    inner: Arc<RuntimeInner>,
}

impl Runtime {
    pub fn find(app: &App, data_dir: &Path) -> Option<Self> {
        let resources = app.path().resource_dir().ok()?.join("artifact");
        let arch = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            _ => return None,
        };
        let native = if cfg!(target_os = "windows") {
            format!("win32-{arch}.exe")
        } else if cfg!(target_os = "macos") {
            format!("darwin-{arch}")
        } else {
            format!("linux-{arch}")
        };
        let mut roots = vec![resources];
        if cfg!(debug_assertions) {
            roots.insert(0, Path::new(env!("CARGO_MANIFEST_DIR")).join("resources/artifact"));
        }
        let runtime = roots.into_iter().find_map(|root| {
            let node = root.join("node").join(&native);
            let cli = root.join("cli/scripts/open-artifacts.mjs");
            let launcher = root.join("mcp.mjs");
            (node.is_file() && cli.is_file() && launcher.is_file()).then(|| Self {
                inner: Arc::new(RuntimeInner {
                    node,
                    cli,
                    launcher,
                    home: data_dir.join("open-artifact"),
                    data_dir: data_dir.to_path_buf(),
                    sessions: Mutex::new(HashMap::new()),
                    bridge: Mutex::new(None),
                    sync_tx: Mutex::new(None),
                    started: AtomicBool::new(false),
                }),
            })
        })?;
        // Before anything starts: workspaces inside Open Artifact's home cannot hold new artifacts
        plyfold_core::migrate_legacy_artifact_workspaces(data_dir);
        Some(runtime)
    }

    fn env(&self) -> [(&str, String); 3] {
        [
            ("OPEN_ARTIFACTS_HOME", self.inner.home.to_string_lossy().into_owned()),
            ("OPEN_ARTIFACTS_WORKSPACE_FOLDERS_ONLY", "1".into()),
            // Plyfold ships a patched Shell. Update the runtime with the app so the Shell and its host stay compatible.
            ("OPEN_ARTIFACTS_RUNTIME_UPDATE", "off".into()),
        ]
    }

    fn workspace_dir(&self, session: &str) -> String {
        plyfold_core::artifact_workspace(&self.inner.data_dir, session).to_string_lossy().into_owned()
    }

    pub fn mcp(&self) -> McpServerStdio {
        McpServerStdio::new("open-artifact", &self.inner.node)
            .args(vec![
                self.inner.launcher.to_string_lossy().into_owned(),
                plyfold_core::artifact_workspaces_root(&self.inner.data_dir).to_string_lossy().into_owned(),
                plyfold_core::legacy_artifact_workspaces_root(&self.inner.data_dir).to_string_lossy().into_owned(),
            ])
            .env(self.env().into_iter().map(|(name, value)| EnvVariable::new(name, value)).collect())
    }

    fn command(&self) -> Command {
        let mut command = Command::new(&self.inner.node);
        #[cfg(windows)]
        command.creation_flags(0x0800_0000);
        command.arg(&self.inner.cli).envs(self.env()).kill_on_drop(true).stderr(Stdio::null());
        command
    }

    /// Start the supervised persistent `harness --stdio` bridge and session-sync worker.
    pub fn start_bridge(&self, engine: Engine, app: AppHandle) {
        if self.inner.started.swap(true, Ordering::SeqCst) {
            return;
        }
        let (sync_tx, sync_rx) = mpsc::unbounded_channel();
        *self.inner.sync_tx.lock().unwrap() = Some(sync_tx);

        let sync_runtime = self.clone();
        let sync_engine = engine.clone();
        let sync_app = app.clone();
        tauri::async_runtime::spawn(async move {
            sync_runtime.run_sync_worker(sync_rx, sync_engine, sync_app).await;
        });

        let supervisor_runtime = self.clone();
        tauri::async_runtime::spawn(async move {
            supervisor_runtime.run_bridge_loop(engine, app).await;
        });
    }

    /// Mirror Plyfold engine lifecycle events into Open Artifact session state.
    pub fn on_engine_event(&self, event: &EngineEvent, engine: &Engine) {
        match event {
            EngineEvent::SessionCreated { session } => self.sync_session_created(session),
            EngineEvent::Status { session_id, status } => self.sync_session_status(session_id, *status, engine),
            EngineEvent::Renamed { session_id, title } => self.sync_session_renamed(session_id, title),
            _ => {}
        }
    }

    pub fn sync_session_created(&self, session: &SessionRecord) {
        if session.side_of.is_some() || session.trashed_at.is_some() {
            return;
        }
        let Some(status) = harness_status(session.status) else {
            return;
        };
        self.inner.sessions.lock().unwrap().insert(session.id.clone(), TrackedSession { title: session.title.clone(), status });
        self.enqueue_sync(SyncOp::Attach { session: session.id.clone(), title: session.title.clone(), status });
    }

    pub fn sync_session_status(&self, session_id: &str, status: Status, engine: &Engine) {
        let Some(mapped) = harness_status(status) else {
            let removed = self.inner.sessions.lock().unwrap().remove(session_id).is_some();
            if removed {
                self.enqueue_sync(SyncOp::Detach { session: session_id.to_string() });
            }
            return;
        };

        let existing = {
            let mut sessions = self.inner.sessions.lock().unwrap();
            if let Some(entry) = sessions.get_mut(session_id) {
                if entry.status == mapped {
                    return;
                }
                entry.status = mapped;
                true
            } else {
                false
            }
        };

        if existing {
            self.enqueue_sync(SyncOp::Status { session: session_id.to_string(), status: mapped });
            return;
        }

        // Session became live without SessionCreated (e.g. reopened after being closed).
        let Ok(record) = engine.store().get_session(session_id) else {
            return;
        };
        if record.side_of.is_some() || record.trashed_at.is_some() {
            return;
        }
        self.inner.sessions.lock().unwrap().insert(record.id.clone(), TrackedSession { title: record.title.clone(), status: mapped });
        self.enqueue_sync(SyncOp::Attach { session: record.id, title: record.title, status: mapped });
    }

    pub fn sync_session_renamed(&self, session_id: &str, title: &str) {
        let tracked = {
            let mut sessions = self.inner.sessions.lock().unwrap();
            if let Some(entry) = sessions.get_mut(session_id) {
                entry.title = title.to_string();
                true
            } else {
                false
            }
        };
        if tracked {
            self.enqueue_sync(SyncOp::Rename { session: session_id.to_string(), title: title.to_string() });
        }
    }

    fn enqueue_sync(&self, op: SyncOp) {
        if let Some(tx) = self.inner.sync_tx.lock().unwrap().as_ref() {
            let _ = tx.send(op);
        }
    }

    fn current_bridge(&self) -> Option<BridgeConn> {
        self.inner.bridge.lock().unwrap().clone()
    }

    async fn call_view_open(&self, reference: &str, id: &str) -> Option<Url> {
        let conn = self.current_bridge()?;
        let result = conn.call("view.open", json!({ "url": reference }), RPC_TIMEOUT).await.ok()?;
        local_view(result["view_url"].as_str()?, id)
    }

    async fn run_sync_worker(&self, mut rx: mpsc::UnboundedReceiver<SyncOp>, engine: Engine, app: AppHandle) {
        while let Some(op) = rx.recv().await {
            let Some(conn) = self.current_bridge() else {
                continue;
            };
            match op {
                SyncOp::Attach { session, title, status } => {
                    let params = self.attach_params(&session, &title, status);
                    if let Ok(result) = conn.call("session.attach", params, SYNC_TIMEOUT).await {
                        spawn_inbox_delivery(&result["inbox"], &session, &engine, &app);
                    }
                }
                SyncOp::Status { session, status } => {
                    let params = json!({
                        "session": session,
                        "workspace": self.workspace_dir(&session),
                        "status": status,
                    });
                    let _ = conn.call("session.status", params, SYNC_TIMEOUT).await;
                }
                SyncOp::Rename { session, title } => {
                    let params = json!({
                        "session": session,
                        "workspace": self.workspace_dir(&session),
                        "title": title,
                    });
                    let _ = conn.call("session.rename", params, SYNC_TIMEOUT).await;
                }
                SyncOp::Detach { session } => {
                    let params = json!({
                        "session": session,
                        "workspace": self.workspace_dir(&session),
                    });
                    let _ = conn.call("session.detach", params, SYNC_TIMEOUT).await;
                }
            }
        }
    }

    fn attach_params(&self, session: &str, title: &str, status: &str) -> Value {
        let mut params = json!({
            "session": session,
            "workspace": self.workspace_dir(session),
            "status": status,
        });
        if !title.is_empty() {
            params["title"] = Value::String(title.to_string());
        }
        params
    }

    async fn run_bridge_loop(&self, engine: Engine, app: AppHandle) {
        let mut backoff = BACKOFF_INITIAL;
        loop {
            let connected = self.run_bridge_once(&engine, &app).await;
            if connected {
                backoff = BACKOFF_INITIAL;
            }
            tokio::time::sleep(backoff).await;
            backoff = (backoff * 2).min(BACKOFF_MAX);
        }
    }

    async fn run_bridge_once(&self, engine: &Engine, app: &AppHandle) -> bool {
        let mut child = match self.command().args(["harness", "--stdio", "--harness", "plyfold"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn() {
            Ok(child) => child,
            Err(_) => return false,
        };
        let Some(mut stdin) = child.stdin.take() else {
            return false;
        };
        let Some(stdout) = child.stdout.take() else {
            return false;
        };

        let (writer_tx, mut writer_rx) = mpsc::unbounded_channel::<String>();
        let writer_task = tokio::spawn(async move {
            while let Some(line) = writer_rx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err() || stdin.write_all(b"\n").await.is_err() || stdin.flush().await.is_err() {
                    break;
                }
            }
        });

        let conn = BridgeConn::new(writer_tx);
        let reader_conn = conn.clone();
        let reader_engine = engine.clone();
        let reader_app = app.clone();
        let reader_task = tokio::spawn(async move {
            let mut lines = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if let Some(method) = message.get("method").and_then(Value::as_str) {
                    if let Some(req_id) = message.get("id").cloned() {
                        let method = method.to_string();
                        let params = message.get("params").cloned().unwrap_or(Value::Null);
                        let call_conn = reader_conn.clone();
                        let call_engine = reader_engine.clone();
                        let call_app = reader_app.clone();
                        tokio::spawn(async move {
                            handle_incoming_request(&method, &params, req_id, &call_conn, &call_engine, &call_app).await;
                        });
                    } else if method == "bridge.reattached" {
                        let params = message.get("params").unwrap_or(&Value::Null);
                        if let Some(session) = params.pointer("/params/session").and_then(Value::as_str) {
                            spawn_inbox_delivery(&params["inbox"], session, &reader_engine, &reader_app);
                        }
                    }
                } else if let Some(id) = message.get("id").and_then(Value::as_u64) {
                    reader_conn.resolve_reply(id, &message);
                }
            }
        });

        let hello_ok = conn.call("hello", hello_params(), RPC_TIMEOUT).await.is_ok();
        if hello_ok {
            *self.inner.bridge.lock().unwrap() = Some(conn.clone());
            // Re-attach any sessions that were already live before this connection came up.
            let snapshot: Vec<(String, TrackedSession)> =
                self.inner.sessions.lock().unwrap().iter().map(|(id, session)| (id.clone(), session.clone())).collect();
            for (session_id, info) in snapshot {
                let params = self.attach_params(&session_id, &info.title, info.status);
                if let Ok(result) = conn.call("session.attach", params, SYNC_TIMEOUT).await {
                    spawn_inbox_delivery(&result["inbox"], &session_id, engine, app);
                }
            }
            let _ = reader_task.await;
        } else {
            reader_task.abort();
        }

        *self.inner.bridge.lock().unwrap() = None;
        conn.fail_all();
        drop(conn);
        writer_task.abort();
        let _ = child.kill().await;
        let _ = child.wait().await;
        hello_ok
    }
}

fn hello_params() -> Value {
    let mut origins = vec!["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost"];
    if cfg!(debug_assertions) {
        origins.push("http://localhost:1420");
    }
    json!({
        "harness": "plyfold",
        "protocols": { "min": 1, "max": 1 },
        "caps": {
            "agentName": "Plyfold",
            "tools": "mcp",
            "wake": { "resume": true, "mode": "auto" },
            "open": {
                "embed": "frame",
                "origins": origins,
            },
        },
    })
}

fn harness_status(status: Status) -> Option<&'static str> {
    match status {
        // A suspended session wakes when it is prompted
        Status::Idle | Status::Suspended => Some("idle"),
        Status::Starting | Status::Working | Status::AwaitingPermission | Status::Stalled => Some("running"),
        Status::Closed | Status::Error => None,
    }
}

fn extract_inbox_wakes(inbox: &Value) -> Vec<String> {
    let Some(items) = inbox.as_array() else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| {
            let kind = item.get("kind").and_then(Value::as_str);
            if matches!(kind, Some(other) if other != "wake") {
                return None;
            }
            let text = item.get("text").and_then(Value::as_str)?.trim();
            (!text.is_empty()).then(|| text.to_string())
        })
        .collect()
}

fn spawn_inbox_delivery(inbox: &Value, session_id: &str, engine: &Engine, app: &AppHandle) {
    let messages = extract_inbox_wakes(inbox);
    if messages.is_empty() {
        return;
    }
    let session = session_id.to_string();
    let engine = engine.clone();
    let app = app.clone();
    tokio::spawn(async move {
        for text in messages {
            let _ = deliver_wake(&engine, &app, &session, &text).await;
        }
    });
}

async fn handle_incoming_request(method: &str, params: &Value, req_id: Value, conn: &BridgeConn, engine: &Engine, app: &AppHandle) {
    match method {
        "wake.deliver" => {
            let result = handle_wake_deliver(params, engine, app).await;
            conn.respond(req_id, result);
        }
        "host.open" => {
            let opened = resolve_host_open_url(params).is_some_and(|url| {
                let _ = app.emit(ARTIFACT_EVENT, ArtifactEvent::OpenArtifact { url: url.into() });
                true
            });
            conn.respond(req_id, json!({ "opened": opened }));
        }
        "shell.event" => {
            conn.respond(req_id, json!({ "ok": true }));
        }
        _ => {
            conn.respond_error(req_id, -32601, "method not found");
        }
    }
}

fn parse_wake_deliver(params: &Value) -> Option<(&str, &str)> {
    let session = params.get("session").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty())?;
    let text = params.get("text").and_then(Value::as_str).map(str::trim).filter(|t| !t.is_empty())?;
    Some((session, text))
}

async fn handle_wake_deliver(params: &Value, engine: &Engine, app: &AppHandle) -> Value {
    let Some((session, text)) = parse_wake_deliver(params) else {
        return json!({ "status": "failed" });
    };
    deliver_wake(engine, app, session, text).await
}

async fn deliver_wake(engine: &Engine, app: &AppHandle, session: &str, text: &str) -> Value {
    let Ok(record) = engine.store().get_session(session) else {
        return json!({ "status": "failed" });
    };
    if record.trashed_at.is_some() {
        return json!({ "status": "failed" });
    }

    match engine.prompt(session, text).await {
        // A stopped session is reopened and prompted once more
        Err(CoreError::NotRunning(_)) => match engine.reopen_session(session).await {
            Ok(()) | Err(CoreError::AlreadyRunning(_)) => wake_outcome(app, session, text, engine.prompt(session, text).await, "resumed"),
            Err(_) => json!({ "status": "failed" }),
        },
        sent => wake_outcome(app, session, text, sent, "delivered"),
    }
}

/// Tell the window what became of a wake prompt and answer the artifact: `started` when the turn began, "queued" when
/// the session was busy and the window holds the prompt until it is free
fn wake_outcome(app: &AppHandle, session: &str, text: &str, sent: Result<(), CoreError>, started: &str) -> Value {
    match sent {
        Ok(()) => {
            let _ = app.emit(ARTIFACT_EVENT, ArtifactEvent::TurnStarted { session: session.to_string(), text: text.to_string() });
            json!({ "status": started, "session": session })
        }
        Err(CoreError::Busy(_)) => {
            let _ = app.emit(ARTIFACT_EVENT, ArtifactEvent::EnqueuePrompt { session: session.to_string(), text: text.to_string() });
            json!({ "status": "queued", "session": session })
        }
        Err(_) => json!({ "status": "failed" }),
    }
}

fn resolve_host_open_url(params: &Value) -> Option<Url> {
    let reference = params.get("url").and_then(Value::as_str)?;
    let id = artifact_id(reference)?;
    let candidate = params.get("embed_url").and_then(Value::as_str).or_else(|| params.get("view_url").and_then(Value::as_str))?;
    local_view(candidate, id)
}

fn artifact_id(reference: &str) -> Option<&str> {
    // The second is the scheme from before Open Artifact was renamed, which older conversations hold
    let id = reference.strip_prefix("open-artifacts://artifact/").or_else(|| reference.strip_prefix("open-artifact://artifact/"))?;
    let suffix = id.strip_prefix("art_")?;
    ((10..=40).contains(&suffix.len()) && suffix.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())).then_some(id)
}

fn local_url(url: &str) -> Option<Url> {
    let url: Url = url.parse().ok()?;
    let matches = url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_some();
    matches.then_some(url)
}

fn local_view(url: &str, id: &str) -> Option<Url> {
    local_url(url).filter(|url| url.path().trim_end_matches('/') == format!("/a/{id}"))
}

async fn rpc(
    input: &mut (impl AsyncWriteExt + Unpin),
    output: &mut tokio::io::Lines<impl tokio::io::AsyncBufRead + Unpin>,
    id: u64,
    method: &str,
    params: Value,
) -> Option<Value> {
    let message = json!({"jsonrpc":"2.0", "id":id, "method":method, "params":params});
    input.write_all(format!("{message}\n").as_bytes()).await.ok()?;
    input.flush().await.ok()?;
    while let Some(line) = output.next_line().await.ok()? {
        let reply: Value = serde_json::from_str(&line).ok()?;
        if reply["id"].as_u64() == Some(id) {
            return reply.get("result").cloned();
        }
    }
    None
}

async fn resolve(reference: &str, id: &str, mut child: tokio::process::Child) -> Option<Url> {
    let mut input = child.stdin.take()?;
    // Protocol replies here should be small. A timeout and byte limit also apply to notifications.
    let mut output = BufReader::new(child.stdout.take()?.take(256 * 1024)).lines();
    let hello = rpc(&mut input, &mut output, 1, "hello", json!({"harness":"plyfold", "protocols":{"min":1,"max":1}, "caps":{}})).await?;
    if !hello["features"].as_array()?.iter().any(|feature| feature == "view.open") {
        return None;
    }
    let result = rpc(&mut input, &mut output, 2, "view.open", json!({"url":reference})).await?;
    local_view(result["view_url"].as_str()?, id)
}

fn runtime<'a>(window: &Webview, state: &'a AppState) -> CmdResult<&'a Runtime> {
    state.artifact.as_ref().filter(|_| window.label() == "main").ok_or_else(|| {
        plyfold_i18n::tr!(
            "アーティファクトを開く機能を使えません",
            "The artifact runtime is unavailable",
            "成果物运行时不可用",
            "El entorno de ejecución de artefactos no está disponible",
            "O runtime de artefatos não está disponível",
            "L'environnement d'exécution des artefacts n'est pas disponible",
            "아티팩트의 실행 시간이 사용할 수 없습니다",
            "Время выполнения артефакта недоступно"
        )
    })
}

fn unavailable() -> String {
    plyfold_i18n::tr!(
        "アーティファクトを開けませんでした",
        "Could not open artifacts",
        "无法打开成果物",
        "No se pudieron abrir los artefactos",
        "Não foi possível abrir os artefatos",
        "Impossible d'ouvrir les artefacts",
        "아티팩트를 열 수 없었습니다",
        "Не удалось открыть артефакты"
    )
}

#[tauri::command]
pub async fn open_artifact_view(window: Webview, state: State<'_, AppState>, reference: String) -> CmdResult<String> {
    let id = artifact_id(&reference).ok_or_else(unavailable)?;
    let rt = runtime(&window, &state)?;
    if let Some(url) = rt.call_view_open(&reference, id).await {
        return Ok(url.into());
    }
    let child =
        rt.command().args(["harness", "--stdio", "--harness", "plyfold"]).stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().map_err(|_| unavailable())?;
    tokio::time::timeout(RPC_TIMEOUT, resolve(&reference, id, child)).await.ok().flatten().map(Into::into).ok_or_else(|| {
        plyfold_i18n::tr!(
            "このアーティファクトを開けませんでした。アーティファクト一覧にあるか確認してください",
            "Could not open this artifact. Check whether it is in the artifact library",
            "无法打开此成果物。请检查成果物库中是否有该成果物",
            "No se pudo abrir este artefacto. Comprueba si está en la biblioteca de artefactos",
            "Não foi possível abrir este artefato. Verifique se ele está na biblioteca de artefatos",
            "Impossible d'ouvrir cet artefact. Vérifiez s'il se trouve dans la bibliothèque d'artefacts",
            "이 아티팩트를 열 수 없습니다. 해당 아티팩트가 아티팩트 라이브러리에 있는지 확인해 주세요.",
            "Не удалось открыть этот артефакт. Проверьте, находится ли он в библиотеке артефактов."
        )
    })
}

#[tauri::command]
pub async fn open_artifact_library(window: Webview, state: State<'_, AppState>) -> CmdResult<String> {
    let mut command = runtime(&window, &state)?.command();
    let url = tokio::time::timeout(RPC_TIMEOUT, async {
        let result = command.args(["daemon", "ensure", "--json"]).stdin(Stdio::null()).output().await.ok()?;
        if !result.status.success() {
            return None;
        }
        let value: Value = serde_json::from_slice(&result.stdout).ok()?;
        local_url(value["url"].as_str()?).filter(|url| url.path() == "/" && url.query().is_none() && url.fragment().is_none())
    })
    .await;
    url.ok().flatten().map(Into::into).ok_or_else(unavailable)
}

/// An artifact as the browser's start page lists it.
#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct ArtifactEntry {
    title: String,
    /// The artifact type's id (page, slides, whiteboard…)
    kind: String,
    url: String,
    /// RFC 3339
    updated_at: String,
}

const LIST_LIMIT: usize = 100;

/// The entries of an `artifact list` answer, newest first. Only addresses of the local editor are kept.
fn artifact_entries(value: &Value) -> Option<Vec<ArtifactEntry>> {
    let mut entries: Vec<ArtifactEntry> = value["artifacts"]
        .as_array()?
        .iter()
        .filter_map(|item| {
            let id = artifact_id(item["url"].as_str()?)?;
            Some(ArtifactEntry {
                title: item["title"].as_str().unwrap_or_default().to_string(),
                kind: item["type"].as_str().unwrap_or_default().to_string(),
                url: local_view(item["view_url"].as_str()?, id)?.into(),
                updated_at: item["updatedAt"].as_str().unwrap_or_default().to_string(),
            })
        })
        .collect();
    entries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    entries.truncate(LIST_LIMIT);
    Some(entries)
}

#[tauri::command]
pub async fn list_artifacts(window: Webview, state: State<'_, AppState>) -> CmdResult<Vec<ArtifactEntry>> {
    let mut command = runtime(&window, &state)?.command();
    let entries = tokio::time::timeout(RPC_TIMEOUT, async {
        let request = json!({ "action": "list", "scope": "all" }).to_string();
        let result = command.args(["artifact", &request]).stdin(Stdio::null()).output().await.ok()?;
        if !result.status.success() {
            return None;
        }
        artifact_entries(&serde_json::from_slice(&result.stdout).ok()?)
    })
    .await;
    entries.ok().flatten().ok_or_else(unavailable)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lists_artifacts_newest_first_and_only_from_the_local_editor() {
        let item = |id: &str, host: &str, at: &str| {
            json!({ "url": format!("open-artifacts://artifact/{id}"), "title": id, "type": "page",
                    "view_url": format!("http://{host}/a/{id}"), "updatedAt": at })
        };
        let list = json!({ "artifacts": [
            item("art_0123456789old", "127.0.0.1:4800", "2026-12-01T00:00:00.000Z"),
            item("art_0123456789new", "127.0.0.1:4800", "2026-12-24T00:00:00.000Z"),
            item("art_0123456789far", "example.com:4800", "2026-12-25T00:00:00.000Z"),
        ], "total": 3 });
        let titles: Vec<String> = artifact_entries(&list).unwrap().into_iter().map(|entry| entry.title).collect();
        assert_eq!(titles, ["art_0123456789new", "art_0123456789old"]);
        assert!(artifact_entries(&json!({ "error": {} })).is_none());
    }

    #[test]
    fn accepts_only_artifact_references_and_matching_loopback_views() {
        let id = artifact_id("open-artifacts://artifact/art_0123456789abc").unwrap();
        assert_eq!(artifact_id("open-artifact://artifact/art_0123456789abc"), Some(id));
        assert!(artifact_id("open-artifacts://type/slides").is_none());
        assert!(artifact_id("open-artifacts://artifact/art_0123456789abc?x=y").is_none());
        assert!(local_view("http://127.0.0.1:4800/a/art_0123456789abc", id).is_some());
        assert!(local_view("http://[::1]:4800/a/art_0123456789abc", id).is_some());
        assert!(local_view("http://localhost.example:4800/a/art_0123456789abc", id).is_none());
        assert!(local_view("http://user@localhost:4800/a/art_0123456789abc", id).is_none());
        assert!(local_view("http://127.0.0.1:4800/a/art_0123456789other", id).is_none());
    }

    #[test]
    fn maps_engine_statuses_to_harness_states() {
        assert_eq!(harness_status(Status::Idle), Some("idle"));
        assert_eq!(harness_status(Status::Starting), Some("running"));
        assert_eq!(harness_status(Status::Working), Some("running"));
        assert_eq!(harness_status(Status::AwaitingPermission), Some("running"));
        assert_eq!(harness_status(Status::Stalled), Some("running"));
        assert_eq!(harness_status(Status::Closed), None);
        assert_eq!(harness_status(Status::Error), None);
    }

    #[test]
    fn declares_wake_resume_and_frame_embed_origins_in_hello() {
        let params = hello_params();
        assert_eq!(params["harness"], "plyfold");
        assert_eq!(params["caps"]["agentName"], "Plyfold");
        assert_eq!(params["caps"]["tools"], "mcp");
        assert_eq!(params["caps"]["wake"]["resume"], true);
        assert_eq!(params["caps"]["wake"]["mode"], "auto");
        assert_eq!(params["caps"]["open"]["embed"], "frame");
        let origins = params["caps"]["open"]["origins"].as_array().unwrap();
        assert!(origins.iter().any(|o| o == "tauri://localhost"));
        assert!(origins.iter().any(|o| o == "http://tauri.localhost"));
    }

    #[test]
    fn resolves_host_open_preferring_embed_url_over_cloud_view_url() {
        let params = json!({
            "url": "open-artifacts://artifact/art_0123456789abc",
            "view_url": "https://openartifact.net/s/art_0123456789abc",
            "embed_url": "http://127.0.0.1:4800/a/art_0123456789abc",
        });
        assert_eq!(resolve_host_open_url(&params).unwrap().as_str(), "http://127.0.0.1:4800/a/art_0123456789abc");

        let fallback = json!({
            "url": "open-artifacts://artifact/art_0123456789abc",
            "view_url": "http://127.0.0.1:4800/a/art_0123456789abc",
        });
        assert_eq!(resolve_host_open_url(&fallback).unwrap().as_str(), "http://127.0.0.1:4800/a/art_0123456789abc");

        let rejected = json!({
            "url": "open-artifacts://artifact/art_0123456789abc",
            "embed_url": "https://evil.example/a/art_0123456789abc",
        });
        assert!(resolve_host_open_url(&rejected).is_none());
    }

    #[test]
    fn parses_wake_deliver_and_inbox_messages() {
        assert_eq!(parse_wake_deliver(&json!({ "session": "sess-1", "text": "Update slide 2" })), Some(("sess-1", "Update slide 2")));
        assert_eq!(parse_wake_deliver(&json!({ "session": "", "text": "Update slide 2" })), None);
        assert_eq!(parse_wake_deliver(&json!({ "session": "sess-1", "text": "   " })), None);

        let inbox = json!([
            { "kind": "wake", "text": "Fix heading" },
            { "kind": "note", "text": "Ignored" },
            { "kind": "wake", "text": "   " },
            { "text": "Implicit wake" },
        ]);
        assert_eq!(extract_inbox_wakes(&inbox), vec!["Fix heading", "Implicit wake"]);
    }
}
