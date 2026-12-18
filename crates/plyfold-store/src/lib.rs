//! Storage for sessions and the event log (SQLite)
//!
//! A session is Plyfold's unit of record. It outlives the pane that displays it.
//! Rather than relying on each CLI's own history (session/load), all ACP traffic is recorded here.
//! A conversation adopted from the CLI is the exception: its history is the resend from session/load, copied out of that resend so it can be shown.

use std::collections::HashSet;
use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};

mod usage_archive;

/// Notes around the updates sent to rebuild a session's existing transcript.
pub const REPLAY_BEGIN: &str = "replay:begin";
pub const REPLAY_END: &str = "replay:end";

fn replay_mark(kind: EventKind, payload: &str) -> Option<bool> {
    match (kind, payload) {
        (EventKind::Note, REPLAY_BEGIN) => Some(true),
        (EventKind::Note, REPLAY_END) | (EventKind::Status, "starting") => Some(false),
        _ => None,
    }
}

const PROMPT_METHOD: &str = r#""method":"session/prompt""#;

/// `usage_kind` of a prompt copied into a fork. Not counted as usage
const FORK_PROMPT: &str = "fork_prompt";

/// Payload given to usage readers in place of a prompt: they only count prompts, and a prompt can hold
/// megabytes of images
const PROMPT_STUB: &str = r#"{"method":"session/prompt"}"#;

/// Tag the small subset of events needed by usage/budget queries so they can be fetched via a partial index
/// without scanning streaming text chunks with `LIKE '%...%'`.
pub(crate) fn usage_kind(kind: EventKind, payload: &str) -> Option<&'static str> {
    match kind {
        // The method itself, not the words in a message: frames are written compact, and quotes inside a string are
        // escaped, so only a real `method` field matches
        EventKind::FrameOut if payload.contains(PROMPT_METHOD) => Some("prompt"),
        // Copied prompts of a fork: not usage, tagged only so prompt lookups use the index
        EventKind::ForkOut if payload.contains(PROMPT_METHOD) => Some(FORK_PROMPT),
        EventKind::FrameIn if payload.contains("\"usage_update\"") => Some("usage"),
        EventKind::FrameIn if payload.contains("\"stopReason\"") => Some("stop"),
        EventKind::Note if payload == REPLAY_BEGIN || payload == REPLAY_END => Some("replay"),
        EventKind::Status if payload == "starting" => Some("replay"),
        _ => None,
    }
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("{}", plyfold_i18n::tr!("データベースのエラー: {}", "Database error: {}", "数据库错误：{}", "Error de base de datos: {}", "Erro de banco de dados: {}", "Erreur de base de données : {}", "데이터베이스 오류: {0}", "Ошибка в базе данных: {0}", .0))]
    Sql(#[from] rusqlite::Error),
    #[error("{}", plyfold_i18n::tr!("セッション {} がありません", "Session {} not found", "会话 {} 不存在", "No se encontró la sesión {}", "Sessão {} não encontrada", "Session {} introuvable", "세션 {}을 찾을 수 없습니다", "Сеанс {} не найден", .0))]
    NotFound(String),
    #[error("{}", plyfold_i18n::tr!("比較の記録がありません", "Comparison record not found", "找不到比较记录", "No se encontró el registro de comparación", "Registro de comparação não encontrado", "Enregistrement de comparaison introuvable", "비교 기록을 찾을 수 없습니다", "Запись сравнения не найдена"))]
    ComparisonNotFound,
    #[error("{}", plyfold_i18n::tr!("比較の検証結果のエラー: {}", "Comparison verification error: {}", "候选验证结果错误：{}", "Error de verificación de la comparación: {}", "Erro de verificação da comparação: {}", "Erreur de vérification de la comparaison : {}", "비교 확인 오류: {0}", "Ошибка при сравнении: {0}", .0))]
    ComparisonVerification(#[from] serde_json::Error),
    #[error("{}", plyfold_i18n::tr!("ディレクトリを作れません: {}", "Cannot create the directory: {}", "无法创建目录：{}", "No se puede crear el directorio: {}", "Não é possível criar o diretório: {}", "Impossible de créer le répertoire : {}", "{0} 디렉터리를 생성할 수 없습니다", "Невозможно создать каталог: {0}", .0))]
    Io(#[from] std::io::Error),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    /// The agent is starting
    Starting,
    /// Waiting for input
    Idle,
    /// In the middle of a turn
    Working,
    /// Waiting for a permission answer
    AwaitingPermission,
    /// Mid-turn, but nothing has arrived for a while
    Stalled,
    /// The agent crashed or failed to start
    Error,
    /// The agent was stopped (the record remains)
    Closed,
    /// Left idle long enough that Plyfold stopped its agent to free memory. Shown as idle; the next prompt
    /// reopens it (session/load) first
    Suspended,
}

impl SessionStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Starting => "starting",
            Self::Idle => "idle",
            Self::Working => "working",
            Self::AwaitingPermission => "awaiting_permission",
            Self::Stalled => "stalled",
            Self::Error => "error",
            Self::Closed => "closed",
            Self::Suspended => "suspended",
        }
    }

    pub fn parse(s: &str) -> Self {
        match s {
            "starting" => Self::Starting,
            "idle" => Self::Idle,
            "working" => Self::Working,
            "awaiting_permission" => Self::AwaitingPermission,
            "stalled" => Self::Stalled,
            "error" => Self::Error,
            "suspended" => Self::Suspended,
            _ => Self::Closed,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct SessionRecord {
    pub id: String,
    pub title: String,
    pub profile: String,
    pub agent: String,
    pub repo_path: Option<String>,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    /// The agent-side session ID (used for session/load)
    pub acp_session_id: Option<String>,
    pub status: SessionStatus,
    pub created_at: i64,
    pub updated_at: i64,
    /// For a side chat: the session it was forked from. Side chats are read-only, kept out of the session list,
    /// and deleted when closed
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_of: Option<String>,
    /// An everyday conversation rather than work in a repository: it runs in its own empty folder, and may search and
    /// read the web but not edit or run commands
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub chat: bool,
    /// When it was moved to the trash (ms). A trashed session keeps its record and worktree until it is deleted for
    /// good, so it can be restored as it was
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trashed_at: Option<i64>,
    /// The port given to this session's dev servers (PORT in the agent's environment); kept for its lifetime
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    /// Sessions started together from one prompt to compare share this id
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_group: Option<String>,
    /// The profile that reviews this session's diff after each turn (None: no review)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reviewer: Option<String>,
    /// A side session that reviews the session in side_of (rather than a side chat)
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub review: bool,
    /// When it was pinned to the top of the sidebar (ms); None when it is not pinned
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_at: Option<i64>,
    /// Place in the sidebar's manual order (smaller is higher); None until the session has been placed by hand
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_rank: Option<f64>,
    /// Last configured model value for this session (restored when reopening)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Last configured thought_level / effort value for this session (restored when reopening)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// The session whose agent started this one through Plyfold's delegate tool
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delegate_of: Option<String>,
}

/// Where a Superweave run is
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowStatus {
    /// Waiting for the person to allow it
    Pending,
    Running,
    Done,
    Failed,
    Stopped,
    /// The person declined it
    Denied,
}

impl WorkflowStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Stopped => "stopped",
            Self::Denied => "denied",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "pending" => Self::Pending,
            "running" => Self::Running,
            "done" => Self::Done,
            "stopped" => Self::Stopped,
            "denied" => Self::Denied,
            _ => Self::Failed,
        }
    }
    pub fn finished(self) -> bool {
        !matches!(self, Self::Pending | Self::Running)
    }
}

/// A Superweave run: a program an agent wrote, the sessions it started and what it returned
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct WorkflowRecord {
    pub id: String,
    /// The session whose agent asked for it
    pub session_id: String,
    pub title: String,
    pub script: String,
    /// JSON passed to the program as `inputs`
    pub inputs: serde_json::Value,
    /// The profile `plyfold.agent` uses when a call names none
    pub profile: Option<String>,
    /// Sessions working at once
    pub concurrency: u32,
    pub status: WorkflowStatus,
    pub phase: Option<String>,
    /// `plyfold.log` lines, the latest kept
    pub log: Vec<String>,
    /// The sessions it started, in order, with what each was asked
    pub agents: Vec<WorkflowAgent>,
    pub result: Option<serde_json::Value>,
    pub error: Option<String>,
    pub created_at: i64,
    pub finished_at: Option<i64>,
    /// What its sessions may do and use, as the person allowed it
    #[serde(default)]
    pub governance: WorkflowGovernance,
    /// What happened, in order: sessions started and ended, tool requests declined, the budget
    #[serde(default)]
    pub audit: Vec<AuditEntry>,
    /// Tokens its sessions used so far (input and output, as the agents report them)
    #[serde(default)]
    pub tokens: u64,
    /// A question `plyfold.ask` put to the person, while the program waits for the answer
    #[serde(default)]
    pub question: Option<WorkflowQuestion>,
    /// Values the program and its sessions share by key (`plyfold.state`, and the sessions' workflow_state tools)
    #[serde(default)]
    pub state: serde_json::Map<String, serde_json::Value>,
}

/// A question a workflow's program asks the person, with the choices it offers
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkflowQuestion {
    pub question: String,
    pub options: Vec<WorkflowOption>,
    /// Several choices may be picked
    pub multiple: bool,
    /// A written answer is accepted besides the choices (always, when there are no choices)
    pub other: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkflowOption {
    pub label: String,
    pub description: Option<String>,
}

/// What a workflow's sessions may do without asking: read only, edit their own folder, or also run commands.
/// Plyfold answers their tool requests by this; nothing outside it reaches the person
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    Read,
    #[default]
    Edit,
    Commands,
}

impl Access {
    pub fn as_str(self) -> &'static str {
        match self {
            Access::Read => "read",
            Access::Edit => "edit",
            Access::Commands => "commands",
        }
    }
}

/// The limits a workflow runs under. The agent proposes them; the person can change the access before allowing it
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct WorkflowGovernance {
    pub access: Access,
    /// Profiles plyfold.agent may use; empty for any
    pub profiles: Vec<String>,
    /// Sessions it may start (0 for the engine's limit)
    pub max_sessions: u32,
    /// Tokens its sessions may use in all; past it, nothing more starts and the workflow stops
    pub budget_tokens: Option<u64>,
    /// Commands `plyfold.run` may run, exactly as declared and shown to the person
    #[serde(default)]
    pub commands: Vec<String>,
}

/// One line of a workflow's record of what happened
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct AuditEntry {
    pub at: i64,
    /// "allowed", "started", "ended", "declined", "budget", "stopped", ...
    pub kind: String,
    pub session: Option<String>,
    pub text: String,
}

/// One `plyfold.agent` call of a workflow
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct WorkflowAgent {
    /// The session it started; `pending:<token>` while it waits for a free place
    pub session: String,
    /// The workflow's phase when it was called
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub title: String,
    /// What the program asked it (the first prompt)
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub profile: String,
    /// Model and effort the program asked for, if any
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    /// When its session started, and when its latest turn ended
    #[serde(default)]
    pub started_at: Option<i64>,
    #[serde(default)]
    pub finished_at: Option<i64>,
}

impl WorkflowAgent {
    pub fn queued(&self) -> bool {
        self.session.starts_with("pending:")
    }
}

/// What a session did with its tools: calls by kind, and the files it read and changed
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ToolActivity {
    pub tools: std::collections::BTreeMap<String, u32>,
    pub read: u32,
    pub written: u32,
}

/// Tool calls counted so far for one session, read on from `last_id`
#[derive(Debug, Default)]
pub struct ToolTally {
    last_id: i64,
    /// Each call's kind (a later update may name it) and the files it touched, in the order the calls began
    calls: std::collections::HashMap<String, (String, std::collections::BTreeSet<String>)>,
    order: Vec<String>,
}

impl ToolTally {
    fn add(&mut self, payload: &str) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(payload) else { return };
        let update = &value["params"]["update"];
        let Some(id) = update["toolCallId"].as_str() else { return };
        if !self.calls.contains_key(id) {
            if update["sessionUpdate"] != "tool_call" {
                return;
            }
            self.order.push(id.to_string());
            self.calls.insert(id.to_string(), ("other".into(), Default::default()));
        }
        let call = self.calls.get_mut(id).expect("inserted above");
        if let Some(kind) = update["kind"].as_str() {
            call.0 = kind.to_string();
        }
        if let Some(locations) = update["locations"].as_array() {
            call.1.extend(locations.iter().filter_map(|l| l["path"].as_str().map(str::to_string)));
        }
    }

    pub fn activity(&self) -> ToolActivity {
        let mut tools = std::collections::BTreeMap::new();
        let (mut read, mut written) = (std::collections::BTreeSet::new(), std::collections::BTreeSet::new());
        for id in &self.order {
            let (kind, paths) = &self.calls[id];
            *tools.entry(kind.clone()).or_default() += 1;
            match kind.as_str() {
                "read" => read.extend(paths.iter()),
                "edit" | "delete" | "move" => written.extend(paths.iter()),
                _ => {}
            }
        }
        ToolActivity { tools, read: read.len() as u32, written: written.len() as u32 }
    }
}

/// Agents as saved; rows from before agents carried details saved bare session ids
fn parse_agents(text: &str) -> Vec<WorkflowAgent> {
    let Ok(values) = serde_json::from_str::<Vec<serde_json::Value>>(text) else { return Vec::new() };
    values
        .into_iter()
        .filter_map(|v| match v {
            serde_json::Value::String(session) => Some(WorkflowAgent { session, ..Default::default() }),
            v => serde_json::from_value(v).ok(),
        })
        .collect()
}

#[derive(Debug, Clone, Default)]
pub struct NewSession {
    pub title: String,
    pub profile: String,
    pub agent: String,
    pub repo_path: Option<String>,
    pub worktree_path: Option<String>,
    pub branch: Option<String>,
    pub base_ref: Option<String>,
    pub side_of: Option<String>,
    pub chat: bool,
    pub review: bool,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub delegate_of: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EventKind {
    /// JSON-RPC received from the agent (redacted)
    FrameIn,
    /// JSON-RPC sent to the agent (redacted)
    FrameOut,
    /// A transcript copy that is not usage: a fork, or history resent when a CLI conversation is adopted
    ForkIn,
    /// A frame copied from the session this one was forked from. Kept out of usage totals
    ForkOut,
    /// A status change
    Status,
    /// Plyfold's own notes (launch, errors, stall detection, ...)
    Note,
    /// A note about something that went well (a commit, a merge, ...)
    NoteSuccess,
    /// A note about something that did not work, or may not have
    NoteWarning,
    /// A note about a failure
    NoteError,
    /// Notes about git work Plyfold did for the session (each succeeded)
    NoteCommit,
    NoteMerge,
    NotePush,
    NotePull,
    NotePullRequest,
    /// What a turn changed in the session's folder (JSON: the trees before and after, and counts)
    TurnChanges,
}

impl EventKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::FrameIn => "frame_in",
            Self::FrameOut => "frame_out",
            Self::ForkIn => "fork_in",
            Self::ForkOut => "fork_out",
            Self::Status => "status",
            Self::Note => "note",
            Self::NoteSuccess => "note_success",
            Self::NoteWarning => "note_warning",
            Self::NoteError => "note_error",
            Self::NoteCommit => "note_commit",
            Self::NoteMerge => "note_merge",
            Self::NotePush => "note_push",
            Self::NotePull => "note_pull",
            Self::NotePullRequest => "note_pull_request",
            Self::TurnChanges => "turn_changes",
        }
    }
    fn parse(s: &str) -> Self {
        match s {
            "frame_in" => Self::FrameIn,
            "frame_out" => Self::FrameOut,
            "fork_in" => Self::ForkIn,
            "fork_out" => Self::ForkOut,
            "status" => Self::Status,
            "note_success" => Self::NoteSuccess,
            "note_warning" => Self::NoteWarning,
            "note_error" => Self::NoteError,
            "note_commit" => Self::NoteCommit,
            "note_merge" => Self::NoteMerge,
            "note_push" => Self::NotePush,
            "note_pull" => Self::NotePull,
            "turn_changes" => Self::TurnChanges,
            "note_pull_request" => Self::NotePullRequest,
            _ => Self::Note,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct EventRecord {
    pub id: i64,
    pub session_id: String,
    pub ts: i64,
    pub kind: EventKind,
    pub payload: String,
}

struct PendingEvent {
    session_id: String,
    profile: Option<String>,
    ts: i64,
    kind: EventKind,
    payload: String,
}

enum BatchCmd {
    Event(PendingEvent),
    Flush(std::sync::mpsc::Sender<()>),
    Shutdown,
}

const BATCH_CHANNEL_CAP: usize = 4096;
const BATCH_MAX_SIZE: usize = 128;
const BATCH_MAX_WAIT: std::time::Duration = std::time::Duration::from_millis(25);

struct EventBatcher {
    tx: std::sync::mpsc::SyncSender<BatchCmd>,
    pending: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl EventBatcher {
    fn spawn(conn: std::sync::Arc<Mutex<Connection>>) -> Self {
        let (tx, rx) = std::sync::mpsc::sync_channel::<BatchCmd>(BATCH_CHANNEL_CAP);
        let pending = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let pending_bg = std::sync::Arc::clone(&pending);
        let handle =
            std::thread::Builder::new().name("plyfold-store-writer".into()).spawn(move || Self::run(conn, rx, pending_bg)).expect("spawn plyfold-store-writer");
        Self { tx, pending, handle: Some(handle) }
    }

    fn flush_batch(
        conn: &Mutex<Connection>,
        buf: &mut Vec<PendingEvent>,
        pending: &std::sync::atomic::AtomicUsize,
        waiters: &mut Vec<std::sync::mpsc::Sender<()>>,
    ) {
        if !buf.is_empty() {
            let count = buf.len();
            let mut guard = conn.lock().unwrap();
            if let Ok(tx) = guard.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate) {
                for ev in buf.drain(..) {
                    let uk = usage_kind(ev.kind, &ev.payload);
                    match ev.profile {
                        Some(ref profile) => {
                            if let Ok(mut stmt) =
                                tx.prepare_cached("INSERT INTO events (session_id, ts, kind, payload, profile, usage_kind) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
                            {
                                let _ = stmt.execute(params![ev.session_id, ev.ts, ev.kind.as_str(), ev.payload, profile, uk]);
                            }
                        }
                        None => {
                            if let Ok(mut stmt) = tx.prepare_cached(
                                "INSERT INTO events (session_id, ts, kind, payload, profile, usage_kind)
                                 VALUES (?1, ?2, ?3, ?4, (SELECT profile FROM sessions WHERE id = ?1), ?5)",
                            ) {
                                let _ = stmt.execute(params![ev.session_id, ev.ts, ev.kind.as_str(), ev.payload, uk]);
                            }
                        }
                    }
                }
                let _ = tx.commit();
            } else {
                buf.clear();
            }
            pending.fetch_sub(count, std::sync::atomic::Ordering::Release);
        }
        for reply in waiters.drain(..) {
            let _ = reply.send(());
        }
    }

    fn run(conn: std::sync::Arc<Mutex<Connection>>, rx: std::sync::mpsc::Receiver<BatchCmd>, pending: std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        let mut buf: Vec<PendingEvent> = Vec::with_capacity(BATCH_MAX_SIZE);
        let mut waiters: Vec<std::sync::mpsc::Sender<()>> = Vec::new();
        while let Ok(cmd) = rx.recv() {
            match cmd {
                BatchCmd::Event(ev) => {
                    buf.push(ev);
                    let deadline = std::time::Instant::now() + BATCH_MAX_WAIT;
                    let mut shutdown = false;
                    while buf.len() < BATCH_MAX_SIZE {
                        let Some(remaining) = deadline.checked_duration_since(std::time::Instant::now()) else {
                            break;
                        };
                        match rx.recv_timeout(remaining) {
                            Ok(BatchCmd::Event(ev)) => buf.push(ev),
                            Ok(BatchCmd::Flush(reply)) => {
                                waiters.push(reply);
                                break;
                            }
                            Ok(BatchCmd::Shutdown) | Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                                shutdown = true;
                                break;
                            }
                            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => break,
                        }
                    }
                    Self::flush_batch(&conn, &mut buf, &pending, &mut waiters);
                    if shutdown {
                        break;
                    }
                }
                BatchCmd::Flush(reply) => {
                    waiters.push(reply);
                    Self::flush_batch(&conn, &mut buf, &pending, &mut waiters);
                }
                BatchCmd::Shutdown => {
                    Self::flush_batch(&conn, &mut buf, &pending, &mut waiters);
                    break;
                }
            }
        }
        Self::flush_batch(&conn, &mut buf, &pending, &mut waiters);
    }

    fn enqueue(&self, ev: PendingEvent) -> Result<(), PendingEvent> {
        self.pending.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if let Err(std::sync::mpsc::SendError(BatchCmd::Event(ev))) = self.tx.send(BatchCmd::Event(ev)) {
            self.pending.fetch_sub(1, std::sync::atomic::Ordering::Release);
            return Err(ev);
        }
        Ok(())
    }

    fn flush(&self) {
        if self.pending.load(std::sync::atomic::Ordering::Acquire) == 0 {
            return;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        if self.tx.send(BatchCmd::Flush(tx)).is_ok() {
            let _ = rx.recv();
        }
    }
}

impl Drop for EventBatcher {
    fn drop(&mut self) {
        let _ = self.tx.send(BatchCmd::Shutdown);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

struct OptimizeOnDrop(std::sync::Arc<Mutex<Connection>>);

impl Drop for OptimizeOnDrop {
    fn drop(&mut self) {
        if let Ok(conn) = self.0.lock() {
            let _ = conn.execute_batch("PRAGMA optimize;");
        }
    }
}

pub struct Store {
    /// Declared first so the background writer drains and releases its `Arc<Mutex<Connection>>` before `optimize_on_drop` / `conn` drop.
    batcher: Option<EventBatcher>,
    /// Runs `PRAGMA optimize` on file-backed stores once the batcher has drained.
    optimize_on_drop: Option<OptimizeOnDrop>,
    conn: std::sync::Arc<Mutex<Connection>>,
    /// Separate read-only WAL connection for file-backed stores so concurrent readers do not block writers.
    reader: Option<Mutex<Connection>>,
}

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn new_id() -> String {
    use std::hash::{BuildHasher, RandomState};
    let r = RandomState::new().hash_one(now_ms());
    format!("s{:x}{:08x}", now_ms(), r as u32)
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    profile TEXT NOT NULL,
    agent TEXT NOT NULL,
    repo_path TEXT,
    worktree_path TEXT,
    branch TEXT,
    base_ref TEXT,
    acp_session_id TEXT,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    ts INTEGER NOT NULL,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    profile TEXT,
    usage_kind TEXT
);
CREATE INDEX IF NOT EXISTS events_by_session ON events(session_id, id);
CREATE TABLE IF NOT EXISTS deleted_usage (
    event_id INTEGER PRIMARY KEY,
    session_id TEXT NOT NULL,
    profile TEXT NOT NULL,
    agent TEXT NOT NULL,
    ts INTEGER NOT NULL,
    payload TEXT NOT NULL,
    deleted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deleted_usage_by_session ON deleted_usage(session_id, ts);
CREATE TABLE IF NOT EXISTS dismissed_conversations (
    acp_session_id TEXT PRIMARY KEY
);
CREATE TABLE IF NOT EXISTS comparisons (
    run_group TEXT PRIMARY KEY,
    repo_path TEXT,
    title TEXT NOT NULL,
    instruction TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    taken_session TEXT,
    taken_reason TEXT,
    verdict_session TEXT,
    verdict_run TEXT,
    runs TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS candidate_checks (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    revision TEXT NOT NULL,
    results TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS candidate_review_revisions (
    session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    revision TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS transcript_pages (
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    page INTEGER NOT NULL,
    format TEXT NOT NULL,
    upto INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (session_id, page)
);
CREATE TABLE IF NOT EXISTS workflows (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    script TEXT NOT NULL,
    inputs TEXT NOT NULL,
    profile TEXT,
    concurrency INTEGER NOT NULL,
    status TEXT NOT NULL,
    phase TEXT,
    log TEXT NOT NULL DEFAULT '[]',
    sessions TEXT NOT NULL DEFAULT '[]',
    result TEXT,
    error TEXT,
    created_at INTEGER NOT NULL,
    finished_at INTEGER,
    governance TEXT NOT NULL DEFAULT '{}',
    audit TEXT NOT NULL DEFAULT '[]',
    tokens INTEGER NOT NULL DEFAULT 0,
    question TEXT,
    state TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS workflows_by_session ON workflows(session_id, created_at);
";

const WORKFLOW_COLUMNS: &str = "SELECT id, session_id, title, script, inputs, profile, concurrency, status, phase, log, sessions, result, error, created_at, finished_at, governance, audit, tokens, question, state FROM workflows";

fn workflow_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<WorkflowRecord> {
    let json = |i: usize| -> rusqlite::Result<String> { r.get(i) };
    Ok(WorkflowRecord {
        id: r.get(0)?,
        session_id: r.get(1)?,
        title: r.get(2)?,
        script: r.get(3)?,
        inputs: serde_json::from_str(&json(4)?).unwrap_or(serde_json::Value::Null),
        profile: r.get(5)?,
        concurrency: r.get(6)?,
        status: WorkflowStatus::parse(&json(7)?),
        phase: r.get(8)?,
        log: serde_json::from_str(&json(9)?).unwrap_or_default(),
        agents: parse_agents(&json(10)?),
        result: r.get::<_, Option<String>>(11)?.and_then(|s| serde_json::from_str(&s).ok()),
        error: r.get(12)?,
        created_at: r.get(13)?,
        finished_at: r.get(14)?,
        governance: serde_json::from_str(&json(15)?).unwrap_or_default(),
        audit: serde_json::from_str(&json(16)?).unwrap_or_default(),
        tokens: r.get::<_, i64>(17)?.max(0) as u64,
        question: r.get::<_, Option<String>>(18)?.and_then(|s| serde_json::from_str(&s).ok()),
        state: serde_json::from_str(&json(19)?).unwrap_or_default(),
    })
}

const EXTRA_INDEXES: &str = "
CREATE INDEX IF NOT EXISTS events_usage_idx ON events(session_id, id) WHERE usage_kind IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_by_updated ON sessions(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_by_side_of ON sessions(side_of) WHERE side_of IS NOT NULL;
CREATE INDEX IF NOT EXISTS deleted_usage_by_deleted_at ON deleted_usage(deleted_at);
CREATE INDEX IF NOT EXISTS comparisons_by_recorded ON comparisons(recorded_at DESC, run_group);
CREATE INDEX IF NOT EXISTS comparisons_by_repo ON comparisons(repo_path, recorded_at DESC, run_group);
";

const INSERT_SESSION_SQL: &str = "INSERT INTO sessions (id, title, profile, agent, repo_path, worktree_path, branch, base_ref, acp_session_id, status, created_at, updated_at, side_of, chat, trashed_at, port, run_group, reviewer, review, pinned_at, sort_rank, model, effort, delegate_of) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24)";
const SELECT_SESSION_SQL: &str = "SELECT id, title, profile, agent, repo_path, worktree_path, branch, base_ref, acp_session_id, status, created_at, updated_at, side_of, chat, trashed_at, port, run_group, reviewer, review, pinned_at, sort_rank, model, effort, delegate_of FROM sessions WHERE id = ?1";
const LIST_SESSIONS_SQL: &str = "SELECT id, title, profile, agent, repo_path, worktree_path, branch, base_ref, acp_session_id, status, created_at, updated_at, side_of, chat, trashed_at, port, run_group, reviewer, review, pinned_at, sort_rank, model, effort, delegate_of FROM sessions ORDER BY updated_at DESC, id DESC";

fn row_to_session(r: &rusqlite::Row) -> rusqlite::Result<SessionRecord> {
    Ok(SessionRecord {
        id: r.get(0)?,
        title: r.get(1)?,
        profile: r.get(2)?,
        agent: r.get(3)?,
        repo_path: r.get(4)?,
        worktree_path: r.get(5)?,
        branch: r.get(6)?,
        base_ref: r.get(7)?,
        acp_session_id: r.get(8)?,
        status: SessionStatus::parse(r.get_ref(9)?.as_str()?),
        created_at: r.get(10)?,
        updated_at: r.get(11)?,
        side_of: r.get(12)?,
        chat: r.get::<_, i64>(13)? != 0,
        trashed_at: r.get(14)?,
        port: r.get(15)?,
        run_group: r.get(16)?,
        reviewer: r.get(17)?,
        review: r.get::<_, i64>(18)? != 0,
        pinned_at: r.get(19)?,
        sort_rank: r.get(20)?,
        model: r.get(21)?,
        effort: r.get(22)?,
        delegate_of: r.get(23)?,
    })
}

impl Store {
    pub fn open(path: &Path) -> Result<Self, StoreError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // The log holds conversations and the agents' output: readable by this user only (SQLite gives the -wal and
        // -shm files the database file's mode)
        #[cfg(unix)]
        {
            use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
            std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(path)?;
            for p in [path.to_path_buf(), path.with_extension("db-wal"), path.with_extension("db-shm")] {
                if p.exists() {
                    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o600))?;
                }
            }
        }
        let conn = Connection::open(path)?;
        conn.pragma_update(None, "auto_vacuum", "INCREMENTAL")?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        // A checkpoint empties the WAL but leaves the file at its largest size; cut it back to this afterwards
        // (one long-running app had a 544 MB WAL file)
        conn.pragma_update(None, "journal_size_limit", 33_554_432)?;
        conn.pragma_update(None, "busy_timeout", 5000)?;
        conn.pragma_update(None, "cache_size", -16000)?;
        conn.pragma_update(None, "temp_store", "MEMORY")?;
        conn.pragma_update(None, "mmap_size", 67_108_864)?;
        let mut store = Self::init(conn)?;
        store.optimize_on_drop = Some(OptimizeOnDrop(std::sync::Arc::clone(&store.conn)));

        let reader = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        reader.pragma_update(None, "query_only", "ON")?;
        reader.pragma_update(None, "busy_timeout", 5000)?;
        reader.pragma_update(None, "cache_size", -16000)?;
        reader.pragma_update(None, "temp_store", "MEMORY")?;
        reader.pragma_update(None, "mmap_size", 67_108_864)?;
        store.reader = Some(Mutex::new(reader));
        Ok(store)
    }

    pub fn open_in_memory() -> Result<Self, StoreError> {
        Self::init(Connection::open_in_memory()?)
    }

    fn read_conn(&self) -> MutexGuard<'_, Connection> {
        self.reader.as_ref().unwrap_or(&self.conn).lock().unwrap()
    }

    fn init(conn: Connection) -> Result<Self, StoreError> {
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.execute_batch(SCHEMA)?;
        let cols_of = |table: &str| -> Result<HashSet<String>, rusqlite::Error> {
            let mut stmt = conn.prepare(&format!("SELECT name FROM pragma_table_info('{table}')"))?;
            stmt.query_map([], |r| r.get(0))?.collect()
        };
        let session_cols = cols_of("sessions")?;
        // Columns added later (missing from older records)
        for (col, ddl) in [
            ("title_locked", "ALTER TABLE sessions ADD COLUMN title_locked INTEGER NOT NULL DEFAULT 0"),
            ("side_of", "ALTER TABLE sessions ADD COLUMN side_of TEXT"),
            ("chat", "ALTER TABLE sessions ADD COLUMN chat INTEGER NOT NULL DEFAULT 0"),
            ("trashed_at", "ALTER TABLE sessions ADD COLUMN trashed_at INTEGER"),
            ("port", "ALTER TABLE sessions ADD COLUMN port INTEGER"),
            ("run_group", "ALTER TABLE sessions ADD COLUMN run_group TEXT"),
            ("reviewer", "ALTER TABLE sessions ADD COLUMN reviewer TEXT; ALTER TABLE sessions ADD COLUMN review INTEGER NOT NULL DEFAULT 0"),
            ("pinned_at", "ALTER TABLE sessions ADD COLUMN pinned_at INTEGER; ALTER TABLE sessions ADD COLUMN sort_rank REAL"),
            ("model", "ALTER TABLE sessions ADD COLUMN model TEXT"),
            ("effort", "ALTER TABLE sessions ADD COLUMN effort TEXT"),
            ("delegate_of", "ALTER TABLE sessions ADD COLUMN delegate_of TEXT"),
        ] {
            if !session_cols.contains(col) {
                conn.execute_batch(ddl)?;
            }
        }
        let workflow_cols = cols_of("workflows")?;
        for (col, ddl) in [
            ("governance", "ALTER TABLE workflows ADD COLUMN governance TEXT NOT NULL DEFAULT '{}'"),
            ("audit", "ALTER TABLE workflows ADD COLUMN audit TEXT NOT NULL DEFAULT '[]'"),
            ("tokens", "ALTER TABLE workflows ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0"),
            ("question", "ALTER TABLE workflows ADD COLUMN question TEXT"),
            ("state", "ALTER TABLE workflows ADD COLUMN state TEXT NOT NULL DEFAULT '{}'"),
        ] {
            if !workflow_cols.contains(col) {
                conn.execute_batch(ddl)?;
            }
        }
        let event_cols = cols_of("events")?;
        if !event_cols.contains("profile") {
            conn.execute_batch("ALTER TABLE events ADD COLUMN profile TEXT")?;
        }
        if !event_cols.contains("usage_kind") {
            conn.execute_batch("ALTER TABLE events ADD COLUMN usage_kind TEXT")?;
            conn.execute(
                "UPDATE events SET usage_kind = CASE
                   WHEN kind = 'frame_out' AND instr(payload, '\"method\":\"session/prompt\"') > 0 THEN 'prompt'
                   WHEN kind = 'fork_out' AND instr(payload, '\"method\":\"session/prompt\"') > 0 THEN 'fork_prompt'
                   WHEN kind = 'frame_in' AND instr(payload, '\"usage_update\"') > 0 THEN 'usage'
                   WHEN kind = 'frame_in' AND instr(payload, '\"stopReason\"') > 0 THEN 'stop'
                   WHEN (kind = 'note' AND payload IN (?1, ?2)) OR (kind = 'status' AND payload = 'starting') THEN 'replay'
                   ELSE NULL
                 END",
                params![REPLAY_BEGIN, REPLAY_END],
            )?;
        }
        // Version 1: prompts copied into forks are tagged too. Tag the ones written before
        let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
        if version < 1 {
            conn.execute_batch(
                "UPDATE events SET usage_kind = 'fork_prompt'
                 WHERE kind = 'fork_out' AND usage_kind IS NULL AND instr(payload, '\"method\":\"session/prompt\"') > 0;
                 PRAGMA user_version = 1;",
            )?;
        }
        // Version 2: a prompt is a frame whose method is session/prompt, not any frame that mentions it
        if version < 2 {
            conn.execute_batch(
                "UPDATE events SET usage_kind = NULL
                 WHERE usage_kind IN ('prompt', 'fork_prompt') AND instr(payload, '\"method\":\"session/prompt\"') = 0;
                 PRAGMA user_version = 2;",
            )?;
        }
        let comparison_cols = cols_of("comparisons")?;
        if !comparison_cols.contains("taken_reason") {
            conn.execute_batch("ALTER TABLE comparisons ADD COLUMN taken_reason TEXT")?;
        }
        conn.execute_batch(EXTRA_INDEXES)?;
        usage_archive::prune(&conn, now_ms())?;
        let conn = std::sync::Arc::new(Mutex::new(conn));
        let batcher = Some(EventBatcher::spawn(std::sync::Arc::clone(&conn)));
        Ok(Self { batcher, optimize_on_drop: None, conn, reader: None })
    }

    pub fn create_session(&self, s: NewSession) -> Result<SessionRecord, StoreError> {
        let now = now_ms();
        let rec = SessionRecord {
            id: new_id(),
            title: s.title,
            profile: s.profile,
            agent: s.agent,
            repo_path: s.repo_path,
            worktree_path: s.worktree_path,
            branch: s.branch,
            base_ref: s.base_ref,
            acp_session_id: None,
            status: SessionStatus::Starting,
            created_at: now,
            updated_at: now,
            side_of: s.side_of,
            chat: s.chat,
            trashed_at: None,
            port: None,
            run_group: None,
            reviewer: None,
            review: s.review,
            pinned_at: None,
            sort_rank: None,
            model: s.model,
            effort: s.effort,
            delegate_of: s.delegate_of,
        };
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(INSERT_SESSION_SQL)?;
        stmt.execute(params![
            rec.id,
            rec.title,
            rec.profile,
            rec.agent,
            rec.repo_path,
            rec.worktree_path,
            rec.branch,
            rec.base_ref,
            rec.acp_session_id,
            rec.status.as_str(),
            rec.created_at,
            rec.updated_at,
            rec.side_of,
            rec.chat as i64,
            rec.trashed_at,
            rec.port,
            rec.run_group,
            rec.reviewer,
            rec.review as i64,
            rec.pinned_at,
            rec.sort_rank,
            rec.model,
            rec.effort,
            rec.delegate_of
        ])?;
        Ok(rec)
    }

    pub fn get_session(&self, id: &str) -> Result<SessionRecord, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(SELECT_SESSION_SQL)?;
        stmt.query_row([id], row_to_session).optional()?.ok_or_else(|| StoreError::NotFound(id.into()))
    }

    /// Most recently updated first
    pub fn list_sessions(&self) -> Result<Vec<SessionRecord>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(LIST_SESSIONS_SQL)?;
        let rows = stmt.query_map([], row_to_session)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    fn update_sql(&self, sql: &str, id: &str, value: &dyn rusqlite::ToSql) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(sql)?;
        let n = stmt.execute(params![value, now_ms(), id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        Ok(())
    }

    pub fn set_status(&self, id: &str, status: SessionStatus) -> Result<(), StoreError> {
        self.flush();
        let now = now_ms();
        let s = status.as_str();
        let uk = usage_kind(EventKind::Status, s);
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let n = tx.prepare_cached("UPDATE sessions SET status = ?1, updated_at = ?2 WHERE id = ?3")?.execute(params![s, now, id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        tx.prepare_cached(
            "INSERT INTO events (session_id, ts, kind, payload, profile, usage_kind)
             VALUES (?1, ?2, ?3, ?4, (SELECT profile FROM sessions WHERE id = ?1), ?5)",
        )?
        .execute(params![id, now, EventKind::Status.as_str(), s, uk])?;
        tx.commit()?;
        Ok(())
    }

    /// Continue the session with another profile (another key of the same agent)
    pub fn set_profile(&self, id: &str, profile: &str) -> Result<(), StoreError> {
        self.flush();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        // Older frames only know the session's profile. Keep that attribution when it switches.
        tx.prepare_cached(
            "UPDATE events SET profile = (SELECT profile FROM sessions WHERE id = ?1)
             WHERE session_id = ?1 AND profile IS NULL AND kind IN ('frame_in', 'frame_out')",
        )?
        .execute([id])?;
        let n = tx.prepare_cached("UPDATE sessions SET profile = ?1, updated_at = ?2 WHERE id = ?3")?.execute(params![profile, now_ms(), id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        tx.commit()?;
        Ok(())
    }

    /// The profile that reviews the session after each turn (None turns review off)
    pub fn set_reviewer(&self, id: &str, profile: Option<&str>) -> Result<(), StoreError> {
        self.update_sql("UPDATE sessions SET reviewer = ?1, updated_at = ?2 WHERE id = ?3", id, &profile)
    }

    pub fn set_run_group(&self, id: &str, group: Option<&str>) -> Result<(), StoreError> {
        self.update_sql("UPDATE sessions SET run_group = ?1, updated_at = ?2 WHERE id = ?3", id, &group)
    }

    pub fn set_port(&self, id: &str, port: u16) -> Result<(), StoreError> {
        self.update_sql("UPDATE sessions SET port = ?1, updated_at = ?2 WHERE id = ?3", id, &port)
    }

    /// Move to the trash (Some(now)) or back out of it (None)
    pub fn set_trashed(&self, id: &str, at: Option<i64>) -> Result<(), StoreError> {
        self.update_sql("UPDATE sessions SET trashed_at = ?1, updated_at = ?2 WHERE id = ?3", id, &at)
    }

    /// Pin to the sidebar's top (Some(at)) or unpin (None), and place it in the manual order. Leaves updated_at alone:
    /// arranging the list is not activity in the session
    pub fn set_arrangement(&self, id: &str, pinned_at: Option<i64>, sort_rank: Option<f64>) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.prepare_cached("UPDATE sessions SET pinned_at = ?1, sort_rank = ?2 WHERE id = ?3")?.execute(params![pinned_at, sort_rank, id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        Ok(())
    }

    /// Remember the session's model choice without changing updated_at (so sidebar ordering stays stable)
    pub fn set_session_model(&self, id: &str, model: Option<&str>) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.prepare_cached("UPDATE sessions SET model = ?1 WHERE id = ?2")?.execute(params![model, id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        Ok(())
    }

    /// Remember the session's thought_level / effort choice without changing updated_at
    pub fn set_session_effort(&self, id: &str, effort: Option<&str>) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.prepare_cached("UPDATE sessions SET effort = ?1 WHERE id = ?2")?.execute(params![effort, id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        Ok(())
    }

    pub fn set_acp_session_id(&self, id: &str, acp_session_id: &str) -> Result<(), StoreError> {
        self.update_sql("UPDATE sessions SET acp_session_id = ?1, updated_at = ?2 WHERE id = ?3", id, &acp_session_id)
    }

    /// Records the working directory after the worktree is created
    pub fn set_workspace(
        &self,
        id: &str,
        repo_path: Option<&str>,
        worktree_path: Option<&str>,
        branch: Option<&str>,
        base_ref: Option<&str>,
    ) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn
            .prepare_cached("UPDATE sessions SET repo_path = ?1, worktree_path = ?2, branch = ?3, base_ref = ?4, updated_at = ?5 WHERE id = ?6")?
            .execute(params![repo_path, worktree_path, branch, base_ref, now_ms(), id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        Ok(())
    }

    pub fn set_title(&self, id: &str, title: &str) -> Result<(), StoreError> {
        self.update_sql("UPDATE sessions SET title = ?1, updated_at = ?2 WHERE id = ?3", id, &title)
    }

    /// The user renamed it. From now on, agent-provided titles no longer overwrite it
    pub fn rename_by_user(&self, id: &str, title: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let n =
            conn.prepare_cached("UPDATE sessions SET title = ?1, title_locked = 1, updated_at = ?2 WHERE id = ?3")?.execute(params![title, now_ms(), id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        Ok(())
    }

    /// A title from the agent. Applied unless the user has renamed the session (sort order is unchanged). Returns true if applied
    /// Remember that the session `parent`'s agent started this one (see plyfold-core's delegate)
    pub fn set_delegate_of(&self, id: &str, parent: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.prepare_cached("UPDATE sessions SET delegate_of = ?1 WHERE id = ?2")?.execute(params![parent, id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        Ok(())
    }

    pub fn set_title_from_agent(&self, id: &str, title: &str) -> Result<bool, StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.prepare_cached("UPDATE sessions SET title = ?1 WHERE id = ?2 AND title_locked = 0 AND title <> ?1")?.execute(params![title, id])?;
        Ok(n > 0)
    }

    /// Delete the conversation, keeping only recent numeric usage for the daily limit.
    pub fn delete_session(&self, id: &str) -> Result<(), StoreError> {
        self.flush();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let now = now_ms();
        usage_archive::prune(&tx, now)?;
        usage_archive::archive(&tx, id, now)?;
        tx.prepare_cached("DELETE FROM sessions WHERE id = ?1")?.execute([id])?;
        tx.commit()?;
        let _ = conn.pragma_update(None, "incremental_vacuum", 200);
        Ok(())
    }

    /// Remember an agent-side conversation Plyfold made and threw away (a closed side chat), so it is not offered
    /// as a conversation to open from the CLI
    pub fn dismiss_conversation(&self, acp_session_id: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("INSERT OR IGNORE INTO dismissed_conversations (acp_session_id) VALUES (?1)")?.execute([acp_session_id])?;
        Ok(())
    }

    pub fn dismissed_conversations(&self) -> Result<Vec<String>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT acp_session_id FROM dismissed_conversations")?;
        let rows = stmt.query_map([], |r| r.get(0))?.collect::<Result<Vec<String>, _>>()?;
        Ok(rows)
    }

    /// Wait until all queued async events have been committed to SQLite.
    /// Fast-paths without synchronization when the queue is empty.
    pub fn flush(&self) {
        if let Some(batcher) = &self.batcher {
            batcher.flush();
        }
    }

    /// Queue an event for batched persistence on the background writer thread without blocking the caller on SQLite.
    pub fn enqueue_event(&self, session_id: &str, kind: EventKind, payload: &str) {
        if let Some(batcher) = &self.batcher {
            let ev = PendingEvent { session_id: session_id.to_string(), profile: None, ts: now_ms(), kind, payload: payload.to_string() };
            if let Err(ev) = batcher.enqueue(ev) {
                let _ = self.append_event(&ev.session_id, ev.kind, &ev.payload);
            }
        } else {
            let _ = self.append_event(session_id, kind, payload);
        }
    }

    /// Queue an event whose profile is already known for batched persistence on the background writer thread.
    pub fn enqueue_event_with_profile(&self, session_id: &str, profile: &str, kind: EventKind, payload: &str) {
        if let Some(batcher) = &self.batcher {
            let ev = PendingEvent { session_id: session_id.to_string(), profile: Some(profile.to_string()), ts: now_ms(), kind, payload: payload.to_string() };
            if let Err(ev) = batcher.enqueue(ev) {
                let _ = self.append_event_with_profile(&ev.session_id, profile, ev.kind, &ev.payload);
            }
        } else {
            let _ = self.append_event_with_profile(session_id, profile, kind, payload);
        }
    }

    pub fn append_event(&self, session_id: &str, kind: EventKind, payload: &str) -> Result<i64, StoreError> {
        self.flush();
        let uk = usage_kind(kind, payload);
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached(
            "INSERT INTO events (session_id, ts, kind, payload, profile, usage_kind)
             VALUES (?1, ?2, ?3, ?4, (SELECT profile FROM sessions WHERE id = ?1), ?5)",
        )?;
        stmt.execute(params![session_id, now_ms(), kind.as_str(), payload, uk])?;
        Ok(conn.last_insert_rowid())
    }

    /// Append an event when the caller already knows the session's profile (avoids the correlated subquery).
    pub fn append_event_with_profile(&self, session_id: &str, profile: &str, kind: EventKind, payload: &str) -> Result<i64, StoreError> {
        self.flush();
        let uk = usage_kind(kind, payload);
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare_cached("INSERT INTO events (session_id, ts, kind, payload, profile, usage_kind) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")?;
        stmt.execute(params![session_id, now_ms(), kind.as_str(), payload, profile, uk])?;
        Ok(conn.last_insert_rowid())
    }

    /// The history `session/load` resent between these notes is inside the load request, so the transcript skips it.
    /// Rewrite those updates so they are not usage, and append a copy after the notes so the transcript can show it.
    /// Used when adopting a CLI conversation, which has no earlier copy of its own.
    pub fn keep_resent_history(&self, session_id: &str, begin_note: &str, end_note: &str) -> Result<(), StoreError> {
        self.flush();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let begin: Option<i64> = tx
            .prepare_cached("SELECT MAX(id) FROM events WHERE session_id = ?1 AND kind = 'note' AND payload = ?2")?
            .query_row(params![session_id, begin_note], |r| r.get(0))?;
        let Some(begin) = begin else { return Ok(()) };
        let end: Option<i64> = tx
            .prepare_cached("SELECT MAX(id) FROM events WHERE session_id = ?1 AND id > ?2 AND kind = 'note' AND payload = ?3")?
            .query_row(params![session_id, begin, end_note], |r| r.get(0))?;
        let Some(end) = end else { return Ok(()) };
        tx.prepare_cached(
            "INSERT INTO events (session_id, ts, kind, payload)
             SELECT session_id, ts, 'fork_in', payload
             FROM events
             WHERE session_id = ?1 AND id > ?2 AND id < ?3 AND kind = 'frame_in' AND instr(payload, 'session/update') > 0
             ORDER BY id",
        )?
        .execute(params![session_id, begin, end])?;
        tx.prepare_cached(
            "UPDATE events SET kind = 'fork_in', usage_kind = NULL
             WHERE session_id = ?1 AND id > ?2 AND id < ?3 AND kind = 'frame_in' AND instr(payload, 'session/update') > 0",
        )?
        .execute(params![session_id, begin, end])?;
        tx.commit()?;
        Ok(())
    }

    /// Copies the source session's ACP frames so the fork shows the same conversation.
    /// Stored as `fork_in` / `fork_out` so usage totals are not counted twice. Timestamps are kept.
    pub fn copy_transcript(&self, from: &str, to: &str) -> Result<usize, StoreError> {
        self.flush();
        let conn = self.conn.lock().unwrap();
        let n = conn
            .prepare_cached(
                "INSERT INTO events (session_id, ts, kind, payload, usage_kind)
                 SELECT ?1, ts, CASE kind WHEN 'frame_in' THEN 'fork_in' ELSE 'fork_out' END, payload,
                        CASE usage_kind WHEN 'prompt' THEN 'fork_prompt' END
                 FROM events WHERE session_id = ?2 AND kind IN ('frame_in', 'frame_out')
                 ORDER BY id",
            )?
            .execute(params![to, from])?;
        Ok(n)
    }

    /// Events after `after`, oldest first (from the start if `after` is None)
    pub fn events(&self, session_id: &str, after: Option<i64>, limit: usize) -> Result<Vec<EventRecord>, StoreError> {
        self.flush();
        self.events_flushed(session_id, after, limit)
    }

    /// `events` without waiting for queued events; the caller has flushed
    fn events_flushed(&self, session_id: &str, after: Option<i64>, limit: usize) -> Result<Vec<EventRecord>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT id, session_id, ts, kind, payload FROM events WHERE session_id = ?1 AND id > ?2 ORDER BY id LIMIT ?3")?;
        let rows = stmt
            .query_map(params![session_id, after.unwrap_or(0), limit as i64], |r| {
                Ok(EventRecord { id: r.get(0)?, session_id: r.get(1)?, ts: r.get(2)?, kind: EventKind::parse(r.get_ref(3)?.as_str()?), payload: r.get(4)? })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// One event by its id
    pub fn event(&self, id: i64) -> Result<Option<EventRecord>, StoreError> {
        self.flush();
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT id, session_id, ts, kind, payload FROM events WHERE id = ?1")?;
        let mut rows = stmt.query_map([id], |r| {
            Ok(EventRecord { id: r.get(0)?, session_id: r.get(1)?, ts: r.get(2)?, kind: EventKind::parse(r.get_ref(3)?.as_str()?), payload: r.get(4)? })
        })?;
        Ok(rows.next().transpose()?)
    }

    /// The id of the session's latest prompt sent to its agent
    pub fn last_prompt_id(&self, session_id: &str) -> Result<Option<i64>, StoreError> {
        self.flush();
        let conn = self.read_conn();
        Ok(conn
            .prepare_cached("SELECT max(id) FROM events WHERE session_id = ?1 AND usage_kind = 'prompt' AND kind = 'frame_out'")?
            .query_row([session_id], |r| r.get(0))?)
    }

    /// The id of the session's latest event (0 when it has none)
    pub fn last_event_id(&self, session_id: &str) -> Result<i64, StoreError> {
        self.flush();
        let conn = self.read_conn();
        Ok(conn.prepare_cached("SELECT coalesce(max(id), 0) FROM events WHERE session_id = ?1")?.query_row([session_id], |r| r.get(0))?)
    }

    /// The session's log as the window rebuilds its transcript from it, read page by page so the updates it does
    /// not need (history resent on reopen, superseded command lists) are let go of as they are read
    pub fn history(&self, session_id: &str) -> Result<History, StoreError> {
        let mut kept: Vec<Option<EventRecord>> = Vec::new();
        let mut replaying = false;
        let mut last_list: Option<usize> = None;
        let mut after = None;
        let mut upto = 0;
        self.flush();
        loop {
            let page = self.events_flushed(session_id, after, 2000)?;
            let Some(last) = page.last() else { break };
            after = Some(last.id);
            upto = last.id;
            for ev in page {
                if let Some(mark) = replay_mark(ev.kind, &ev.payload) {
                    replaying = mark;
                } else if replaying && is_resent_update(&ev) {
                    continue;
                } else if is_command_list(&ev) {
                    if let Some(i) = last_list {
                        kept[i] = None;
                    }
                    last_list = Some(kept.len());
                }
                kept.push(Some(ev));
            }
        }
        Ok(History { events: coalesce_chunks(kept.into_iter().flatten().collect()), upto })
    }

    /// A saved transcript, when it was saved in this `format` and the log has not grown since. The pages in order:
    /// the first holds everything but the items, the rest hold the items
    pub fn transcript_pages(&self, session_id: &str, format: &str) -> Result<Option<Vec<String>>, StoreError> {
        let last = self.last_event_id(session_id)?;
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT page, format, upto, body FROM transcript_pages WHERE session_id = ?1 ORDER BY page")?;
        let rows = stmt
            .query_map([session_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?, r.get::<_, String>(3)?)))?
            .collect::<Result<Vec<_>, _>>()?;
        let complete = !rows.is_empty() && rows.iter().enumerate().all(|(i, (page, f, upto, _))| *page == i as i64 && f == format && *upto == last);
        Ok(complete.then(|| rows.into_iter().map(|(.., body)| body).collect()))
    }

    /// Save a transcript built from the log up to event `upto`, replacing any earlier one. Refused (Ok(false)) when
    /// `upto` is not an event of this session's log
    pub fn save_transcript_pages(&self, session_id: &str, format: &str, upto: i64, pages: &[String]) -> Result<bool, StoreError> {
        if pages.is_empty() || upto > self.last_event_id(session_id)? {
            return Ok(false);
        }
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.prepare_cached("DELETE FROM transcript_pages WHERE session_id = ?1")?.execute([session_id])?;
        {
            let mut insert = tx.prepare_cached("INSERT INTO transcript_pages (session_id, page, format, upto, body) VALUES (?1, ?2, ?3, ?4, ?5)")?;
            for (i, body) in pages.iter().enumerate() {
                insert.execute(params![session_id, i as i64, format, upto, body])?;
            }
        }
        tx.commit()?;
        Ok(true)
    }

    pub fn insert_workflow(&self, w: &WorkflowRecord) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached(
            "INSERT INTO workflows (id, session_id, title, script, inputs, profile, concurrency, status, phase, log, sessions, result, error, created_at, finished_at, governance, audit, tokens, question, state) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)",
        )?
        .execute(params![
            w.id,
            w.session_id,
            w.title,
            w.script,
            w.inputs.to_string(),
            w.profile,
            w.concurrency,
            w.status.as_str(),
            w.phase,
            serde_json::to_string(&w.log).unwrap_or_default(),
            serde_json::to_string(&w.agents).unwrap_or_default(),
            w.result.as_ref().map(|r| r.to_string()),
            w.error,
            w.created_at,
            w.finished_at,
            serde_json::to_string(&w.governance).unwrap_or_default(),
            serde_json::to_string(&w.audit).unwrap_or_default(),
            i64::try_from(w.tokens).unwrap_or(i64::MAX),
            w.question.as_ref().map(|q| serde_json::to_string(q).unwrap_or_default()),
            serde_json::Value::Object(w.state.clone()).to_string()
        ])?;
        Ok(())
    }

    /// Save what changes while a workflow runs
    pub fn update_workflow(&self, w: &WorkflowRecord) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn
            .prepare_cached(
                "UPDATE workflows SET status = ?2, phase = ?3, log = ?4, sessions = ?5, result = ?6, error = ?7, finished_at = ?8, governance = ?9, audit = ?10, tokens = ?11, question = ?12, state = ?13 WHERE id = ?1",
            )?
            .execute(params![
                w.id,
                w.status.as_str(),
                w.phase,
                serde_json::to_string(&w.log).unwrap_or_default(),
                serde_json::to_string(&w.agents).unwrap_or_default(),
                w.result.as_ref().map(|r| r.to_string()),
                w.error,
                w.finished_at,
                serde_json::to_string(&w.governance).unwrap_or_default(),
                serde_json::to_string(&w.audit).unwrap_or_default(),
                i64::try_from(w.tokens).unwrap_or(i64::MAX),
                w.question.as_ref().map(|q| serde_json::to_string(q).unwrap_or_default()),
                serde_json::to_string(&w.state).unwrap_or_else(|_| "{}".into())
            ])?;
        if n == 0 {
            return Err(StoreError::NotFound(w.id.clone()));
        }
        Ok(())
    }

    pub fn get_workflow(&self, id: &str) -> Result<WorkflowRecord, StoreError> {
        let conn = self.read_conn();
        conn.prepare_cached(&format!("{WORKFLOW_COLUMNS} WHERE id = ?1"))?
            .query_row([id], workflow_row)
            .optional()?
            .ok_or_else(|| StoreError::NotFound(id.to_string()))
    }

    /// What a session did with its tools, from the tool calls its agent reported
    pub fn tool_activity(&self, session_id: &str) -> Result<ToolActivity, StoreError> {
        let mut tally = ToolTally::default();
        self.tally_tools(session_id, &mut tally)?;
        Ok(tally.activity())
    }

    /// Add the tool calls a session reported since the tally last looked
    pub fn tally_tools(&self, session_id: &str, tally: &mut ToolTally) -> Result<(), StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, payload FROM events WHERE session_id = ?1 AND id > ?2 AND kind = 'frame_in' AND payload LIKE '%\"sessionUpdate\":\"tool_call%' ORDER BY id",
        )?;
        let rows = stmt.query_map(params![session_id, tally.last_id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))?;
        for row in rows {
            let (id, payload) = row?;
            tally.last_id = id;
            tally.add(&payload);
        }
        Ok(())
    }

    /// Move a workflow from one status to another; false when it was no longer in `from` (someone else moved it)
    pub fn transition_workflow(&self, id: &str, from: WorkflowStatus, to: WorkflowStatus) -> Result<bool, StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.prepare_cached("UPDATE workflows SET status = ?3 WHERE id = ?1 AND status = ?2")?.execute(params![id, from.as_str(), to.as_str()])?;
        Ok(n == 1)
    }

    /// Workflows a session asked for, oldest first
    pub fn workflows_of(&self, session_id: &str) -> Result<Vec<WorkflowRecord>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(&format!("{WORKFLOW_COLUMNS} WHERE session_id = ?1 ORDER BY created_at, id"))?;
        Ok(stmt.query_map([session_id], workflow_row)?.collect::<Result<Vec<_>, _>>()?)
    }

    /// Workflows left running or waiting when Plyfold last closed: their programs are gone
    pub fn fail_unfinished_workflows(&self, reason: &str) -> Result<Vec<WorkflowRecord>, StoreError> {
        let ids: Vec<String> = {
            let conn = self.read_conn();
            let mut stmt = conn.prepare("SELECT id FROM workflows WHERE status IN ('pending', 'running')")?;
            stmt.query_map([], |r| r.get(0))?.collect::<Result<_, _>>()?
        };
        let mut out = Vec::new();
        for id in ids {
            let mut w = self.get_workflow(&id)?;
            w.status = WorkflowStatus::Failed;
            w.error = Some(reason.to_string());
            w.finished_at = Some(now_ms());
            self.update_workflow(&w)?;
            out.push(w);
        }
        Ok(out)
    }

    /// Up to `limit` most recent prompt events (`frame_out` / `fork_out`) for a session, oldest first.
    pub fn recent_prompt_events(&self, session_id: &str, limit: usize) -> Result<Vec<EventRecord>, StoreError> {
        self.flush();
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, session_id, ts, kind, payload FROM events
             WHERE session_id = ?1 AND usage_kind IN ('prompt', 'fork_prompt') AND kind IN ('frame_out', 'fork_out')
             ORDER BY id DESC LIMIT ?2",
        )?;
        let mut rows = stmt
            .query_map(params![session_id, limit as i64], |r| {
                Ok(EventRecord { id: r.get(0)?, session_id: r.get(1)?, ts: r.get(2)?, kind: EventKind::parse(r.get_ref(3)?.as_str()?), payload: r.get(4)? })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        rows.reverse();
        Ok(rows)
    }
}

/// An event used for usage totals, attributed to the profile that recorded it.
#[derive(Debug, Clone)]
pub struct UsageEvent {
    pub session_id: String,
    pub profile: String,
    pub agent: String,
    pub ts: i64,
    pub kind: EventKind,
    /// The frame. A prompt's is only `{"method":"session/prompt"}`, not what was sent
    pub payload: String,
}

/// One run of a recorded comparison: a snapshot of its numbers, kept after its session is deleted
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ComparisonRun {
    pub session_id: String,
    pub profile: String,
    pub agent: String,
    pub branch: String,
    pub elapsed_ms: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens_available: Option<bool>,
    pub cost_amount: Option<f64>,
    pub cost_currency: Option<String>,
    pub files: i64,
    pub added: i64,
    pub removed: i64,
    /// None for older records, which kept counts without recording whether the diff could be read
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff_available: Option<bool>,
    /// How the verification commands went in this run's worktree (empty when none were run)
    pub checks: Vec<CheckRecord>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_revision: Option<String>,
}

/// One verification command's outcome, kept with the comparison. Passing is evidence, not a verdict on quality
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct CheckRecord {
    pub command: String,
    /// "passed", "failed", "timeout", "interrupted", "not_run", "queued" (waiting for a slot) or "canceled" (stopped before it started)
    pub status: String,
    pub exit_code: Option<i32>,
    pub duration_ms: i64,
    /// The end of what it printed (the start is dropped when it was long)
    pub output: String,
    pub truncated: bool,
    /// What a plugin report read from it (counts and failures), when a plugin reads this command
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<serde_json::Value>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CandidateChecks {
    pub revision: String,
    pub results: Vec<CheckRecord>,
}

impl Store {
    pub fn save_candidate_checks(&self, id: &str, checks: &CandidateChecks) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute(
            "INSERT INTO candidate_checks (session_id, revision, results) VALUES (?1, ?2, ?3)
             ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision, results = excluded.results",
            params![id, checks.revision, serde_json::to_string(&checks.results)?],
        )?;
        Ok(())
    }

    pub fn candidate_checks(&self, id: &str) -> Result<Option<CandidateChecks>, StoreError> {
        let row: Option<(String, String)> = self
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT revision, results FROM candidate_checks WHERE session_id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()?;
        let Some((revision, results)) = row else { return Ok(None) };
        Ok(Some(CandidateChecks { revision, results: serde_json::from_str(&results)? }))
    }

    pub fn save_candidate_review_revision(&self, id: &str, revision: &str) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute("INSERT INTO candidate_review_revisions (session_id, revision) VALUES (?1, ?2)", params![id, revision])?;
        Ok(())
    }

    pub fn candidate_review_revisions(&self, id: &str) -> Result<std::collections::HashMap<String, String>, StoreError> {
        let conn = self.conn.lock().unwrap();
        let mut stmt =
            conn.prepare("SELECT r.session_id, r.revision FROM candidate_review_revisions r JOIN sessions s ON s.id = r.session_id WHERE s.side_of = ?1")?;
        Ok(stmt.query_map([id], |row| Ok((row.get(0)?, row.get(1)?)))?.collect::<Result<_, _>>()?)
    }
}

/// A comparison (sessions started together from one prompt) once one of its runs was taken
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct ComparisonRecord {
    pub run_group: String,
    pub repo_path: Option<String>,
    pub title: String,
    /// What every run was asked
    pub instruction: String,
    /// When it was recorded (0 on the way in: the store fills in the time)
    pub recorded_at: i64,
    /// The session id of the run that was taken
    pub taken_session: Option<String>,
    pub taken_reason: Option<String>,
    /// The session that judged it, and the session id of the run it named
    pub verdict_session: Option<String>,
    pub verdict_run: Option<String>,
    pub runs: Vec<ComparisonRun>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComparisonOutcome {
    Passed,
    Failed,
    Incomplete,
    Unverified,
}

#[derive(Default, Deserialize)]
#[serde(default)]
pub struct ComparisonFilter {
    pub repo: Option<String>,
    pub profile: Option<String>,
    pub outcome: Option<ComparisonOutcome>,
    pub offset: usize,
}

#[derive(Serialize)]
pub struct ComparisonHistory {
    pub records: Vec<ComparisonRecord>,
    pub repositories: Vec<String>,
    pub profiles: Vec<String>,
    pub has_more: bool,
}

fn comparison_outcome(record: &ComparisonRecord) -> ComparisonOutcome {
    let Some(run) = record.runs.iter().find(|run| Some(run.session_id.as_str()) == record.taken_session.as_deref()) else {
        return ComparisonOutcome::Unverified;
    };
    if run.checks.is_empty() {
        ComparisonOutcome::Unverified
    } else if run.checks.iter().any(|check| check.status == "failed") {
        ComparisonOutcome::Failed
    } else if run.checks.iter().all(|check| check.status == "passed") {
        ComparisonOutcome::Passed
    } else {
        ComparisonOutcome::Incomplete
    }
}

fn row_to_comparison(r: &rusqlite::Row) -> rusqlite::Result<ComparisonRecord> {
    let runs: String = r.get(9)?;
    Ok(ComparisonRecord {
        run_group: r.get(0)?,
        repo_path: r.get(1)?,
        title: r.get(2)?,
        instruction: r.get(3)?,
        recorded_at: r.get(4)?,
        taken_session: r.get(5)?,
        taken_reason: r.get(6)?,
        verdict_session: r.get(7)?,
        verdict_run: r.get(8)?,
        // Older runs lack some fields. An unreadable runs list still leaves the comparison record accessible.
        runs: serde_json::from_str(&runs).unwrap_or_default(),
    })
}

const COMPARISON_ROWS_ALL: &str = "SELECT run_group, repo_path, title, instruction, recorded_at, taken_session, taken_reason, verdict_session, verdict_run, runs FROM comparisons ORDER BY recorded_at DESC, run_group";
const COMPARISON_ROWS_REPO: &str = "SELECT run_group, repo_path, title, instruction, recorded_at, taken_session, taken_reason, verdict_session, verdict_run, runs FROM comparisons WHERE repo_path = ?1 ORDER BY recorded_at DESC, run_group";
const COMPARISON_ROWS_ALL_LIMIT: &str = "SELECT run_group, repo_path, title, instruction, recorded_at, taken_session, taken_reason, verdict_session, verdict_run, runs FROM comparisons ORDER BY recorded_at DESC, run_group LIMIT ?1";
const COMPARISON_ROWS_REPO_LIMIT: &str = "SELECT run_group, repo_path, title, instruction, recorded_at, taken_session, taken_reason, verdict_session, verdict_run, runs FROM comparisons WHERE repo_path = ?1 ORDER BY recorded_at DESC, run_group LIMIT ?2";

impl Store {
    /// Keep (or update) the record of a comparison. The first time it is recorded sets its time
    pub fn save_comparison(&self, rec: &ComparisonRecord) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let at = if rec.recorded_at > 0 { rec.recorded_at } else { now_ms() };
        let runs = serde_json::to_string(&rec.runs).expect("runs serialize");
        conn.prepare_cached(
            "INSERT INTO comparisons (run_group, repo_path, title, instruction, recorded_at, taken_session, taken_reason, verdict_session, verdict_run, runs)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT(run_group) DO UPDATE SET repo_path=excluded.repo_path, title=excluded.title, instruction=excluded.instruction,
               taken_session=excluded.taken_session, taken_reason=CASE
                 WHEN comparisons.taken_session IS excluded.taken_session THEN coalesce(excluded.taken_reason, comparisons.taken_reason)
                 ELSE excluded.taken_reason END,
               verdict_session=excluded.verdict_session, verdict_run=excluded.verdict_run, runs=excluded.runs",
        )?
        .execute(params![
            rec.run_group,
            rec.repo_path,
            rec.title,
            rec.instruction,
            at,
            rec.taken_session,
            rec.taken_reason.as_deref().map(str::trim).filter(|s| !s.is_empty()),
            rec.verdict_session,
            rec.verdict_run,
            runs
        ])?;
        Ok(())
    }

    /// Recorded comparisons, newest first. With `repo`, only that repository's
    pub fn list_comparisons(&self, repo: Option<&str>, limit: usize) -> Result<Vec<ComparisonRecord>, StoreError> {
        let conn = self.read_conn();
        let rows = match repo {
            Some(repo) => {
                conn.prepare_cached(COMPARISON_ROWS_REPO_LIMIT)?.query_map(params![repo, limit as i64], row_to_comparison)?.collect::<Result<Vec<_>, _>>()?
            }
            None => conn.prepare_cached(COMPARISON_ROWS_ALL_LIMIT)?.query_map(params![limit as i64], row_to_comparison)?.collect::<Result<Vec<_>, _>>()?,
        };
        Ok(rows)
    }

    pub fn comparison_history(&self, filter: &ComparisonFilter, limit: usize) -> Result<ComparisonHistory, StoreError> {
        let conn = self.read_conn();
        let repositories = conn
            .prepare_cached("SELECT DISTINCT repo_path FROM comparisons WHERE repo_path IS NOT NULL ORDER BY repo_path")?
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let profiles = conn
            .prepare_cached(
                "SELECT DISTINCT CASE WHEN type = 'object' THEN value ->> '$.profile' END AS profile FROM comparisons, json_each(
                CASE WHEN json_valid(runs) THEN runs ELSE '[]' END)
             WHERE typeof(profile) = 'text' AND profile != '' ORDER BY profile",
            )?
            .query_map([], |r| r.get(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let mut stmt = match filter.repo {
            Some(_) => conn.prepare_cached(COMPARISON_ROWS_REPO)?,
            None => conn.prepare_cached(COMPARISON_ROWS_ALL)?,
        };
        let mut rows = match filter.repo.as_deref() {
            Some(repo) => stmt.query(params![repo])?,
            None => stmt.query([])?,
        };
        let mut records = Vec::new();
        let mut skipped = 0;
        while let Some(row) = rows.next()? {
            let record = row_to_comparison(row)?;
            if filter.profile.as_ref().is_some_and(|profile| !record.runs.iter().any(|run| &run.profile == profile))
                || filter.outcome.is_some_and(|outcome| comparison_outcome(&record) != outcome)
            {
                continue;
            }
            if skipped < filter.offset {
                skipped += 1;
                continue;
            }
            if records.len() == limit {
                return Ok(ComparisonHistory { records, repositories, profiles, has_more: true });
            }
            records.push(record);
        }
        Ok(ComparisonHistory { records, repositories, profiles, has_more: false })
    }

    pub fn set_comparison_reason(&self, group: &str, reason: &str) -> Result<(), StoreError> {
        let reason = Some(reason.trim()).filter(|reason| !reason.is_empty());
        let conn = self.conn.lock().unwrap();
        let updated = conn.prepare_cached("UPDATE comparisons SET taken_reason=?2 WHERE run_group=?1")?.execute(params![group, reason])?;
        if updated == 0 {
            return Err(StoreError::ComparisonNotFound);
        }
        Ok(())
    }

    pub fn delete_comparison(&self, run_group: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached("DELETE FROM comparisons WHERE run_group = ?1")?.execute(params![run_group])?;
        Ok(())
    }

    /// Prompt, turn-result and usage-update events of sessions active since `since`, oldest first.
    /// Include older costs as baselines for cumulative totals. Skip history replayed by session/load.
    pub fn usage_events(&self, since: i64) -> Result<Vec<UsageEvent>, StoreError> {
        self.flush();
        Self::read_usage_events(&self.read_conn(), since)
    }

    /// Include the recent usage of deleted sessions in the daily budget.
    pub fn daily_usage_events(&self, since: i64) -> Result<Vec<UsageEvent>, StoreError> {
        self.flush();
        let mut conn = self.read_conn();
        let tx = conn.transaction()?;
        let mut events = Self::read_usage_events(&tx, since)?;
        events.extend(usage_archive::events(&tx, since)?);
        tx.commit()?;
        Ok(events)
    }

    /// The usage events of these sessions only (a Superweave's), by the index on each session's events
    pub fn usage_events_of(&self, sessions: &[String]) -> Result<Vec<UsageEvent>, StoreError> {
        self.flush();
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT e.session_id, COALESCE(e.profile, s.profile), s.agent, e.ts, e.kind,
                    CASE e.usage_kind WHEN 'prompt' THEN ?2 ELSE e.payload END
             FROM events e JOIN sessions s ON s.id = e.session_id
             WHERE e.session_id = ?1 AND e.usage_kind IS NOT NULL AND e.usage_kind <> 'fork_prompt'
             ORDER BY e.id",
        )?;
        let mut events = Vec::new();
        for session in sessions {
            let rows = stmt.query_map(params![session, PROMPT_STUB], usage_row)?;
            Self::without_replays(rows, &mut events)?;
        }
        Ok(events)
    }

    fn without_replays(rows: impl Iterator<Item = rusqlite::Result<UsageEvent>>, events: &mut Vec<UsageEvent>) -> Result<(), StoreError> {
        let mut replaying = HashSet::new();
        for row in rows {
            let event = row?;
            match replay_mark(event.kind, &event.payload) {
                Some(true) => {
                    replaying.insert(event.session_id);
                }
                Some(false) => {
                    replaying.remove(&event.session_id);
                }
                None if !replaying.contains(&event.session_id) => events.push(event),
                None => {}
            }
        }
        Ok(())
    }

    fn read_usage_events(conn: &Connection, since: i64) -> Result<Vec<UsageEvent>, StoreError> {
        let mut stmt = conn.prepare_cached(
            "WITH active_sessions AS MATERIALIZED (
               SELECT id, profile, agent FROM sessions s
               WHERE s.updated_at >= ?1
                  OR (SELECT recent.ts FROM events recent WHERE recent.session_id = s.id ORDER BY recent.id DESC LIMIT 1) >= ?1
             )
             SELECT e.session_id, COALESCE(e.profile, s.profile), s.agent, e.ts, e.kind,
                    CASE e.usage_kind WHEN 'prompt' THEN ?2 ELSE e.payload END
             FROM events e JOIN active_sessions s ON s.id = e.session_id
             WHERE e.usage_kind IS NOT NULL AND e.usage_kind <> 'fork_prompt'
             ORDER BY e.id",
        )?;
        let rows = stmt.query_map(params![since, PROMPT_STUB], usage_row)?;
        let mut events = Vec::new();
        Self::without_replays(rows, &mut events)?;
        Ok(events)
    }
}

struct ParsedTextChunk {
    jsonrpc: Option<String>,
    acp_session_id: Option<String>,
    update_kind: &'static str,
    text: String,
}

fn parse_coalesceable_chunk(ev: &EventRecord) -> Option<ParsedTextChunk> {
    if !matches!(ev.kind, EventKind::FrameIn | EventKind::ForkIn) {
        return None;
    }
    if !ev.payload.contains("\"agent_message_chunk\"") && !ev.payload.contains("\"agent_thought_chunk\"") {
        return None;
    }
    let val: serde_json::Value = serde_json::from_str(&ev.payload).ok()?;
    let obj = val.as_object()?;
    if obj.contains_key("id") || obj.get("method").and_then(|v| v.as_str()) != Some("session/update") {
        return None;
    }
    // Only touch standard JSON-RPC notifications without unexpected top-level keys.
    for key in obj.keys() {
        if key != "jsonrpc" && key != "method" && key != "params" {
            return None;
        }
    }
    let jsonrpc = match obj.get("jsonrpc") {
        None => None,
        Some(v) => Some(v.as_str()?.to_owned()),
    };
    let params = obj.get("params")?.as_object()?;
    for key in params.keys() {
        if key != "sessionId" && key != "update" {
            return None;
        }
    }
    let acp_session_id = match params.get("sessionId") {
        None | Some(serde_json::Value::Null) => None,
        Some(v) => Some(v.as_str()?.to_owned()),
    };
    let update = params.get("update")?.as_object()?;
    if update.len() != 2 {
        return None;
    }
    let update_kind = match update.get("sessionUpdate")?.as_str()? {
        "agent_message_chunk" => "agent_message_chunk",
        "agent_thought_chunk" => "agent_thought_chunk",
        _ => return None,
    };
    let content = update.get("content")?.as_object()?;
    if content.len() != 2 || content.get("type").and_then(|v| v.as_str()) != Some("text") {
        return None;
    }
    let text = content.get("text")?.as_str()?.to_owned();
    Some(ParsedTextChunk { jsonrpc, acp_session_id, update_kind, text })
}

struct PendingChunkRun {
    record: EventRecord,
    jsonrpc: Option<String>,
    acp_session_id: Option<String>,
    update_kind: &'static str,
    text: String,
    count: usize,
}

impl PendingChunkRun {
    fn into_event(mut self) -> EventRecord {
        if self.count <= 1 {
            return self.record;
        }
        let mut params = serde_json::Map::with_capacity(2);
        if let Some(sid) = self.acp_session_id {
            params.insert("sessionId".into(), serde_json::Value::String(sid));
        }
        params.insert(
            "update".into(),
            serde_json::json!({
                "sessionUpdate": self.update_kind,
                "content": { "type": "text", "text": self.text }
            }),
        );
        let mut root = serde_json::Map::with_capacity(3);
        if let Some(v) = self.jsonrpc {
            root.insert("jsonrpc".into(), serde_json::Value::String(v));
        }
        root.insert("method".into(), serde_json::Value::String("session/update".into()));
        root.insert("params".into(), serde_json::Value::Object(params));
        if let Ok(serialized) = serde_json::to_string(&serde_json::Value::Object(root)) {
            self.record.payload = serialized;
        }
        self.record
    }
}

/// A conversation update (not a request, a response or a command list) that, between the replay markers, the
/// agent resent
fn is_resent_update(ev: &EventRecord) -> bool {
    ev.kind == EventKind::FrameIn
        && ev.payload.contains("\"session/update\"")
        && !ev.payload.contains("available_commands_update")
        && serde_json::from_str::<serde_json::Value>(&ev.payload).is_ok_and(|v| v.get("id").is_none() && v["method"] == "session/update")
}

/// Drop the conversation updates an agent resent between the replay markers (a session/load or fork): the
/// transcript skips them, and older logs hold a whole copy of the conversation for every reopen. The requests,
/// responses, notes and states in between stay, since the transcript reads those
fn drop_resent_updates(events: Vec<EventRecord>) -> Vec<EventRecord> {
    let mut replaying = false;
    events
        .into_iter()
        .filter(|ev| {
            if let Some(mark) = replay_mark(ev.kind, &ev.payload) {
                replaying = mark;
                return true;
            }
            !(replaying && is_resent_update(ev))
        })
        .collect()
}

/// Whether the event is an agent's slash-command list (`available_commands_update`). Agents resend the whole list
/// (often 50 KB or more) every few turns, and only the latest matters.
fn is_command_list(ev: &EventRecord) -> bool {
    if !matches!(ev.kind, EventKind::FrameIn | EventKind::ForkIn) || !ev.payload.contains("available_commands_update") {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(&ev.payload).is_ok_and(|v| v["params"]["update"]["sessionUpdate"] == "available_commands_update")
}

/// Keep only the last command list. A history of a few thousand turns carries a few hundred copies of it, a quarter
/// of everything sent to the window when a session opens.
fn drop_superseded_command_lists(events: Vec<EventRecord>) -> Vec<EventRecord> {
    let Some(last) = events.iter().rposition(is_command_list) else { return events };
    events.into_iter().enumerate().filter(|(i, ev)| *i == last || !is_command_list(ev)).map(|(_, ev)| ev).collect()
}

/// Coalesce consecutive streaming text/thought chunks (`agent_message_chunk` / `agent_thought_chunk`)
/// A session's log as the window reads it, and the id of the latest event it covers (some of the latest may have
/// been dropped as not needed)
#[derive(Debug, Clone, Serialize)]
pub struct History {
    pub events: Vec<EventRecord>,
    pub upto: i64,
}

/// so history replay sends far fewer IPC events and JSON-parse calls without altering transcript semantics.
pub fn coalesce_history_events(events: Vec<EventRecord>) -> Vec<EventRecord> {
    coalesce_chunks(drop_superseded_command_lists(drop_resent_updates(events)))
}

fn coalesce_chunks(events: Vec<EventRecord>) -> Vec<EventRecord> {
    let mut out = Vec::with_capacity(events.len());
    let mut pending: Option<PendingChunkRun> = None;

    for ev in events {
        if let Some(chunk) = parse_coalesceable_chunk(&ev) {
            if let Some(run) = pending.as_mut()
                && run.record.kind == ev.kind
                && run.record.session_id == ev.session_id
                && run.acp_session_id == chunk.acp_session_id
                && run.update_kind == chunk.update_kind
                && run.jsonrpc == chunk.jsonrpc
            {
                run.text.push_str(&chunk.text);
                run.count += 1;
                continue;
            }
            if let Some(prev) = pending.take() {
                out.push(prev.into_event());
            }
            pending = Some(PendingChunkRun {
                record: ev,
                jsonrpc: chunk.jsonrpc,
                acp_session_id: chunk.acp_session_id,
                update_kind: chunk.update_kind,
                text: chunk.text,
                count: 1,
            });
        } else {
            if let Some(prev) = pending.take() {
                out.push(prev.into_event());
            }
            out.push(ev);
        }
    }
    if let Some(prev) = pending.take() {
        out.push(prev.into_event());
    }
    out
}

fn usage_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<UsageEvent> {
    Ok(UsageEvent {
        session_id: r.get(0)?,
        profile: r.get(1)?,
        agent: r.get(2)?,
        ts: r.get(3)?,
        kind: EventKind::parse(r.get_ref(4)?.as_str()?),
        payload: r.get(5)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn new(store: &Store, title: &str) -> SessionRecord {
        store.create_session(NewSession { title: title.into(), profile: "p".into(), agent: "mock".into(), ..Default::default() }).unwrap()
    }

    #[test]
    fn workflows_are_saved_updated_and_failed_after_a_restart() {
        let store = Store::open_in_memory().unwrap();
        let rec = new(&store, "t");
        let mut w = WorkflowRecord {
            id: "w1".into(),
            session_id: rec.id.clone(),
            title: "Fan out".into(),
            script: "return 1;".into(),
            inputs: serde_json::json!({"files": ["a"]}),
            profile: None,
            concurrency: 4,
            status: WorkflowStatus::Pending,
            phase: None,
            log: vec![],
            agents: vec![],
            result: None,
            error: None,
            created_at: 1,
            finished_at: None,
            governance: WorkflowGovernance {
                access: Access::Read,
                profiles: vec!["claude".into()],
                max_sessions: 3,
                budget_tokens: Some(1000),
                commands: vec!["npm test".into()],
            },
            audit: vec![],
            tokens: 0,
            question: Some(WorkflowQuestion {
                question: "Which?".into(),
                options: vec![WorkflowOption { label: "A".into(), description: Some("first".into()) }],
                multiple: false,
                other: true,
            }),
            state: serde_json::json!({ "claimed": ["a.rs"], "count": 2 }).as_object().unwrap().clone(),
        };
        store.insert_workflow(&w).unwrap();
        assert_eq!(store.get_workflow("w1").unwrap(), w);
        w.status = WorkflowStatus::Running;
        w.phase = Some("Tests".into());
        w.log.push("started".into());
        w.agents.push(WorkflowAgent { session: "s9".into(), ..Default::default() });
        w.audit.push(AuditEntry { at: 2, kind: "started".into(), session: Some("s9".into()), text: "claude".into() });
        w.tokens = 420;
        store.update_workflow(&w).unwrap();
        assert_eq!(store.workflows_of(&rec.id).unwrap(), vec![w.clone()]);
        let failed = store.fail_unfinished_workflows("closed").unwrap();
        assert_eq!(failed.len(), 1);
        let after = store.get_workflow("w1").unwrap();
        assert_eq!((after.status, after.error.as_deref()), (WorkflowStatus::Failed, Some("closed")));
        assert!(store.fail_unfinished_workflows("closed").unwrap().is_empty());
        // Only one of two moves from the same status wins
        let mut p = w.clone();
        p.id = "w2".into();
        p.status = WorkflowStatus::Pending;
        store.insert_workflow(&p).unwrap();
        assert!(store.transition_workflow("w2", WorkflowStatus::Pending, WorkflowStatus::Running).unwrap());
        assert!(!store.transition_workflow("w2", WorkflowStatus::Pending, WorkflowStatus::Denied).unwrap());
    }

    #[test]
    fn tool_activity_counts_calls_by_kind_and_the_files_they_touched() {
        let store = Store::open_in_memory().unwrap();
        let rec = new(&store, "t");
        let update =
            |u: serde_json::Value| serde_json::json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "a", "update": u}}).to_string();
        for u in [
            serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "1", "kind": "read", "title": "Read", "locations": [{"path": "/r/a.js"}]}),
            serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "2", "title": "Read"}),
            serde_json::json!({"sessionUpdate": "tool_call_update", "toolCallId": "2", "kind": "read", "locations": [{"path": "/r/a.js"}, {"path": "/r/b.js"}]}),
            serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "3", "kind": "edit", "locations": [{"path": "/r/a.js"}]}),
            serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "4", "kind": "execute"}),
            serde_json::json!({"sessionUpdate": "tool_call_update", "toolCallId": "4", "status": "completed"}),
            serde_json::json!({"sessionUpdate": "tool_call_update", "toolCallId": "unknown", "kind": "edit"}),
            serde_json::json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "tool_call"}}),
        ] {
            store.append_event(&rec.id, EventKind::FrameIn, &update(u)).unwrap();
        }
        store.flush();
        let activity = store.tool_activity(&rec.id).unwrap();
        // Read on from where it stopped: a later call adds to the counts
        let mut tally = ToolTally::default();
        store.tally_tools(&rec.id, &mut tally).unwrap();
        store
            .append_event(&rec.id, EventKind::FrameIn, &update(serde_json::json!({"sessionUpdate": "tool_call", "toolCallId": "5", "kind": "execute"})))
            .unwrap();
        store.flush();
        store.tally_tools(&rec.id, &mut tally).unwrap();
        assert_eq!(tally.activity().tools["execute"], 2);
        let tools: Vec<(&str, u32)> = activity.tools.iter().map(|(k, v)| (k.as_str(), *v)).collect();
        assert_eq!(tools, vec![("edit", 1), ("execute", 1), ("read", 2)]);
        assert_eq!((activity.read, activity.written), (2, 1));
    }

    #[test]
    fn pinning_and_placing_a_session_is_not_activity() {
        let store = Store::open_in_memory().unwrap();
        let rec = new(&store, "t");
        assert_eq!((rec.pinned_at, rec.sort_rank), (None, None));
        std::thread::sleep(std::time::Duration::from_millis(5));
        store.set_arrangement(&rec.id, Some(42), Some(1.5)).unwrap();
        let after = store.get_session(&rec.id).unwrap();
        assert_eq!((after.pinned_at, after.sort_rank), (Some(42), Some(1.5)));
        assert_eq!(after.updated_at, rec.updated_at);
        store.set_arrangement(&rec.id, None, None).unwrap();
        assert_eq!(store.get_session(&rec.id).unwrap().pinned_at, None);
        assert!(matches!(store.set_arrangement("missing", None, None), Err(StoreError::NotFound(_))));
    }

    #[test]
    fn session_model_and_effort_persist_and_migrate_without_touching_updated_at() {
        let mut store = Store::open_in_memory().unwrap();
        let rec = store
            .create_session(NewSession {
                title: "t".into(),
                profile: "p".into(),
                agent: "mock".into(),
                model: Some("sonnet".into()),
                effort: Some("medium".into()),
                ..Default::default()
            })
            .unwrap();
        assert_eq!((rec.model.as_deref(), rec.effort.as_deref()), (Some("sonnet"), Some("medium")));
        store.set_session_model(&rec.id, Some("haiku")).unwrap();
        store.set_session_effort(&rec.id, Some("high")).unwrap();
        let after = store.get_session(&rec.id).unwrap();
        assert_eq!((after.model.as_deref(), after.effort.as_deref()), (Some("haiku"), Some("high")));
        assert_eq!(after.updated_at, rec.updated_at);
        assert!(matches!(store.set_session_model("missing", Some("x")), Err(StoreError::NotFound(_))));
        assert!(matches!(store.set_session_effort("missing", Some("x")), Err(StoreError::NotFound(_))));

        // Simulate migrating an older database without model/effort columns
        store.batcher.take();
        let conn = std::sync::Arc::try_unwrap(store.conn).unwrap().into_inner().unwrap();
        conn.execute_batch("ALTER TABLE sessions DROP COLUMN model; ALTER TABLE sessions DROP COLUMN effort;").unwrap();
        let migrated = Store::init(conn).unwrap();
        let old = migrated.get_session(&rec.id).unwrap();
        assert_eq!((old.model, old.effort), (None, None));
        migrated.set_session_model(&rec.id, Some("opus")).unwrap();
        assert_eq!(migrated.get_session(&rec.id).unwrap().model.as_deref(), Some("opus"));
    }

    #[test]
    fn verification_results_are_kept_and_older_records_still_read() {
        let store = Store::open_in_memory().unwrap();
        let check = CheckRecord {
            command: "npm test".into(),
            status: "failed".into(),
            exit_code: Some(1),
            duration_ms: 1200,
            output: "boom".into(),
            truncated: false,
            report: None,
        };
        let run = ComparisonRun {
            session_id: "a".into(),
            tokens_available: Some(false),
            diff_available: Some(false),
            checks: vec![check.clone()],
            ..Default::default()
        };
        let rec = ComparisonRecord { run_group: "g".into(), title: "t".into(), runs: vec![run], ..Default::default() };
        store.save_comparison(&rec).unwrap();
        let saved = &store.list_comparisons(None, 10).unwrap()[0].runs[0];
        assert_eq!(saved.checks, vec![check]);
        assert_eq!(saved.diff_available, Some(false));
        assert_eq!(saved.tokens_available, Some(false));
        // A run recorded before verification existed has no `checks`
        let old: ComparisonRun = serde_json::from_str(r#"{"session_id":"b","profile":"p"}"#).unwrap();
        assert!(old.checks.is_empty());
        assert_eq!(old.diff_available, None);
        assert_eq!(old.tokens_available, None);
    }

    #[test]
    fn comparisons_are_kept_listed_and_updated() {
        let store = Store::open_in_memory().unwrap();
        let run =
            |id: &str, ms: i64| ComparisonRun { session_id: id.into(), profile: "p".into(), elapsed_ms: ms, cost_amount: Some(0.5), ..Default::default() };
        let rec = |group: &str, repo: &str, taken: Option<&str>, at: i64| ComparisonRecord {
            run_group: group.into(),
            repo_path: Some(repo.into()),
            title: "t".into(),
            instruction: "do it".into(),
            recorded_at: at,
            taken_session: taken.map(Into::into),
            runs: vec![run("a", 10), run("b", 20)],
            ..Default::default()
        };
        store.save_comparison(&rec("g1", "/r1", Some("a"), 100)).unwrap();
        store.save_comparison(&rec("g2", "/r2", None, 200)).unwrap();
        // Newest first, and filtered by repository
        assert_eq!(store.list_comparisons(None, 10).unwrap().iter().map(|c| c.run_group.as_str()).collect::<Vec<_>>(), ["g2", "g1"]);
        let only = store.list_comparisons(Some("/r1"), 10).unwrap();
        assert_eq!(only.len(), 1);
        assert_eq!(only[0].runs, vec![run("a", 10), run("b", 20)]);
        assert_eq!(only[0].taken_session.as_deref(), Some("a"));
        // Recording again updates the record and keeps its first time
        store.save_comparison(&rec("g1", "/r1", Some("b"), 999)).unwrap();
        let again = &store.list_comparisons(Some("/r1"), 10).unwrap()[0];
        assert_eq!((again.taken_session.as_deref(), again.recorded_at), (Some("b"), 100));
        // A time of 0 means now
        store.save_comparison(&rec("g3", "/r1", None, 0)).unwrap();
        assert!(store.list_comparisons(Some("/r1"), 10).unwrap().iter().any(|c| c.run_group == "g3" && c.recorded_at > 0));
        store.delete_comparison("g2").unwrap();
        assert_eq!(store.list_comparisons(None, 10).unwrap().len(), 2);
        assert_eq!(store.list_comparisons(None, 1).unwrap().len(), 1);
    }

    #[test]
    fn history_migrates_old_records_and_filters_before_paginating() {
        let mut store = Store::open_in_memory().unwrap();
        store.batcher.take();
        let conn = std::sync::Arc::try_unwrap(store.conn).unwrap().into_inner().unwrap();
        conn.execute_batch(
            r#"ALTER TABLE comparisons DROP COLUMN taken_reason;
               INSERT INTO comparisons (run_group, repo_path, title, instruction, recorded_at, taken_session, runs)
               VALUES ('old', '/r1', 'Old', '', 30, 'a', '[{"session_id":"a","profile":"p"}]');"#,
        )
        .unwrap();
        let store = Store::init(conn).unwrap();
        let all = store.comparison_history(&ComparisonFilter::default(), 10).unwrap();
        assert_eq!(all.records[0].taken_reason, None);
        assert_eq!(all.profiles, ["p"]);
        assert_eq!(comparison_outcome(&all.records[0]), ComparisonOutcome::Unverified);
        store.set_comparison_reason("old", "  Fewer changes  ").unwrap();
        store.save_comparison(&all.records[0]).unwrap();
        assert_eq!(store.list_comparisons(None, 10).unwrap()[0].taken_reason.as_deref(), Some("Fewer changes"));
        store.set_comparison_reason("old", "  ").unwrap();
        assert_eq!(store.list_comparisons(None, 10).unwrap()[0].taken_reason, None);

        for (group, repo, at, status) in [
            ("pass", "/r1", 20, "passed"),
            ("older", "/r1", 10, "passed"),
            ("fail", "/r1", 40, "failed"),
            ("timeout", "/r1", 50, "timeout"),
            ("other", "/r2", 60, "passed"),
        ] {
            let run = |id: &str, profile: &str, status: &str| ComparisonRun {
                session_id: id.into(),
                profile: profile.into(),
                checks: vec![CheckRecord { status: status.into(), ..Default::default() }],
                ..Default::default()
            };
            store
                .save_comparison(&ComparisonRecord {
                    run_group: group.into(),
                    repo_path: Some(repo.into()),
                    recorded_at: at,
                    taken_session: Some("a".into()),
                    runs: vec![run("a", "p", status), run("b", "q", "failed")],
                    ..Default::default()
                })
                .unwrap();
        }
        let mut filter = ComparisonFilter { repo: Some("/r1".into()), profile: Some("q".into()), outcome: Some(ComparisonOutcome::Passed), offset: 0 };
        let first = store.comparison_history(&filter, 1).unwrap();
        assert_eq!(first.records[0].run_group, "pass");
        assert_eq!(first.repositories, ["/r1", "/r2"]);
        assert_eq!(first.profiles, ["p", "q"]);
        assert!(first.has_more);
        filter.offset = 1;
        let next = store.comparison_history(&filter, 1).unwrap();
        assert_eq!(next.records[0].run_group, "older");
        assert!(!next.has_more);
    }

    #[test]
    fn errors_follow_the_language() {
        plyfold_i18n::set_lang("en");
        assert_eq!(StoreError::NotFound("s1".into()).to_string(), "Session s1 not found");
        plyfold_i18n::set_lang("ja");
        assert_eq!(StoreError::NotFound("s1".into()).to_string(), "セッション s1 がありません");
    }

    #[test]
    fn agent_titles_do_not_override_user_names() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "最初の指示");
        assert!(store.set_title_from_agent(&s.id, "リポジトリの概要").unwrap());
        assert!(!store.set_title_from_agent(&s.id, "リポジトリの概要").unwrap(), "an identical title is not rewritten");
        store.rename_by_user(&s.id, "自分で付けた名前").unwrap();
        assert!(!store.set_title_from_agent(&s.id, "別のタイトル").unwrap());
        assert_eq!(store.get_session(&s.id).unwrap().title, "自分で付けた名前");
    }

    #[test]
    fn usage_events_keep_only_prompts_results_and_usage() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "t");
        store.append_event(&s.id, EventKind::FrameOut, r#"{"method":"session/prompt"}"#).unwrap();
        store.append_event(&s.id, EventKind::FrameIn, r#"{"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk"}}}"#).unwrap();
        store.append_event(&s.id, EventKind::FrameIn, r#"{"params":{"update":{"sessionUpdate":"usage_update"}}}"#).unwrap();
        store.append_event(&s.id, EventKind::FrameIn, r#"{"result":{"stopReason":"end_turn"}}"#).unwrap();
        store.append_event(&s.id, EventKind::Note, "session/prompt").unwrap();
        let got = store.usage_events(0).unwrap();
        assert_eq!(got.len(), 3);
        assert_eq!(got[0].profile, "p");
        assert!(store.usage_events(now_ms() + 60_000).unwrap().is_empty());
    }

    #[test]
    fn usage_keeps_the_profile_that_sent_each_turn_after_a_switch() {
        let mut store = Store::open_in_memory().unwrap();
        let s = new(&store, "t");
        let prompt = r#"{"method":"session/prompt"}"#;
        let result = r#"{"result":{"stopReason":"end_turn"}}"#;
        store.append_event(&s.id, EventKind::FrameOut, prompt).unwrap();
        store.batcher.take();
        let legacy = std::sync::Arc::try_unwrap(store.conn).unwrap().into_inner().unwrap();
        legacy.execute_batch("ALTER TABLE events DROP COLUMN profile").unwrap();
        let store = Store::init(legacy).unwrap();
        store.append_event(&s.id, EventKind::FrameIn, result).unwrap();
        store.set_profile(&s.id, "fallback").unwrap();
        store.append_event(&s.id, EventKind::FrameOut, prompt).unwrap();
        store.append_event(&s.id, EventKind::FrameIn, result).unwrap();
        store.set_profile(&s.id, "third").unwrap();
        let usage = store.usage_events(0).unwrap();
        assert_eq!(usage.iter().map(|event| event.profile.as_str()).collect::<Vec<_>>(), ["p", "p", "fallback", "fallback"]);
    }

    #[test]
    fn deleting_a_session_keeps_numeric_usage_and_its_baseline_for_the_daily_limit() {
        let store = Store::open_in_memory().unwrap();
        let session = new(&store, "t");
        let baseline = store
            .append_event(&session.id, EventKind::FrameIn, r#"{"params":{"update":{"sessionUpdate":"usage_update","cost":{"amount":3,"currency":"USD"}}}}"#)
            .unwrap();
        let now = now_ms();
        store.conn.lock().unwrap().execute("UPDATE events SET ts = ?1 WHERE id = ?2", params![now - 3 * 86_400_000, baseline]).unwrap();
        store
            .append_event(
                &session.id,
                EventKind::FrameIn,
                r#"{"params":{"update":{"sessionUpdate":"usage_update","cost":{"amount":4,"currency":"USD"},"private":"secret"}}}"#,
            )
            .unwrap();
        store.append_event(&session.id, EventKind::FrameIn, r#"{"result":{"stopReason":"end_turn","usage":{"inputTokens":120,"extra":"secret"}}}"#).unwrap();
        store.append_event(&session.id, EventKind::FrameOut, r#"{"method":"session/prompt","private":"secret"}"#).unwrap();
        store.append_event(&session.id, EventKind::Note, REPLAY_BEGIN).unwrap();
        store
            .append_event(&session.id, EventKind::FrameIn, r#"{"params":{"update":{"sessionUpdate":"usage_update","cost":{"amount":4,"currency":"USD"}}}}"#)
            .unwrap();
        store.append_event(&session.id, EventKind::Note, REPLAY_END).unwrap();
        assert_eq!(store.usage_events(now).unwrap().len(), 4);
        store.delete_session(&session.id).unwrap();
        assert!(store.usage_events(0).unwrap().is_empty());
        let archived = store.daily_usage_events(now).unwrap();
        assert_eq!(archived.len(), 3);
        assert!(archived[0].ts < now);
        assert!(archived.iter().all(|event| event.profile == "p" && !event.payload.contains("secret")));
        assert!(store.daily_usage_events(now + 60_000).unwrap().is_empty());
    }

    #[test]
    fn session_lifecycle() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "first");
        assert_eq!(s.status, SessionStatus::Starting);
        store.set_acp_session_id(&s.id, "acp-1").unwrap();
        store.set_status(&s.id, SessionStatus::Idle).unwrap();
        let got = store.get_session(&s.id).unwrap();
        assert_eq!(got.acp_session_id.as_deref(), Some("acp-1"));
        assert_eq!(got.status, SessionStatus::Idle);
        assert!(matches!(store.get_session("nope"), Err(StoreError::NotFound(_))));
        assert!(matches!(store.set_title("nope", "x"), Err(StoreError::NotFound(_))));
    }

    #[test]
    fn events_paging_and_cascade() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "a");
        let other = new(&store, "b");
        for i in 0..5 {
            store.append_event(&s.id, EventKind::FrameIn, &format!("{{\"n\":{i}}}")).unwrap();
        }
        store.append_event(&other.id, EventKind::Note, "x").unwrap();
        let first = store.events(&s.id, None, 2).unwrap();
        assert_eq!(first.len(), 2);
        let rest = store.events(&s.id, Some(first[1].id), 100).unwrap();
        assert_eq!(rest.len(), 3);
        assert!(rest.iter().all(|e| e.kind == EventKind::FrameIn && e.session_id == s.id));
        store.delete_session(&s.id).unwrap();
        assert!(store.events(&s.id, None, 100).unwrap().is_empty());
        assert_eq!(store.events(&other.id, None, 100).unwrap().len(), 1);
    }

    #[test]
    fn copied_transcript_keeps_the_text_and_stays_out_of_usage() {
        let store = Store::open_in_memory().unwrap();
        let src = new(&store, "src");
        let prompt = r#"{"method":"session/prompt"}"#;
        store.append_event(&src.id, EventKind::FrameOut, prompt).unwrap();
        store.append_event(&src.id, EventKind::Note, "skip").unwrap();
        let dst = new(&store, "dst");
        assert_eq!(store.copy_transcript(&src.id, &dst.id).unwrap(), 1);
        let copied = store.events(&dst.id, None, 10).unwrap();
        assert_eq!(copied.len(), 1);
        assert_eq!(copied[0].kind, EventKind::ForkOut);
        assert_eq!(copied[0].payload, prompt);
        assert_eq!(copied[0].session_id, dst.id);
        let usage = store.usage_events(0).unwrap();
        assert!(usage.iter().all(|e| e.session_id == src.id));
    }

    #[test]
    fn list_orders_by_update() {
        let store = Store::open_in_memory().unwrap();
        let a = new(&store, "a");
        std::thread::sleep(std::time::Duration::from_millis(5));
        let b = new(&store, "b");
        assert_eq!(store.list_sessions().unwrap()[0].id, b.id);
        std::thread::sleep(std::time::Duration::from_millis(5));
        store.set_title(&a.id, "a2").unwrap();
        let list = store.list_sessions().unwrap();
        assert_eq!(list[0].id, a.id);
        assert_eq!(list[0].title, "a2");
    }

    #[cfg(unix)]
    #[test]
    fn the_database_is_readable_by_its_user_only() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = std::env::temp_dir().join(format!("plyfold-store-mode-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let db = dir.join("plyfold.db");
        let store = Store::open(&db).unwrap();
        store.create_session(NewSession::default()).unwrap();
        for p in [db.clone(), db.with_extension("db-wal")] {
            if p.exists() {
                assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600, "{}", p.display());
            }
        }
    }

    #[test]
    fn persists_on_disk() {
        let path = std::env::temp_dir().join(format!("plyfold-store-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let id = {
            let store = Store::open(&path).unwrap();
            let s = new(&store, "disk");
            store.append_event(&s.id, EventKind::Note, "hello").unwrap();
            s.id
        };
        let store = Store::open(&path).unwrap();
        assert_eq!(store.get_session(&id).unwrap().title, "disk");
        assert_eq!(store.events(&id, None, 10).unwrap()[0].payload, "hello");
    }

    #[test]
    fn async_batched_events_preserve_order_usage_and_flush_on_drop() {
        let path = std::env::temp_dir().join(format!("plyfold-store-batch-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let id = {
            let store = Store::open(&path).unwrap();
            let s = new(&store, "batch");
            // Queue more than one batch worth of events + interleaved synchronous marker
            for i in 0..150 {
                store.enqueue_event_with_profile(&s.id, "p", EventKind::FrameIn, &format!("{{\"chunk\":{i}}}"));
            }
            store.append_event(&s.id, EventKind::Note, REPLAY_BEGIN).unwrap();
            store.enqueue_event_with_profile(&s.id, "p", EventKind::FrameOut, r#"{"method":"session/prompt"}"#);
            store.append_event(&s.id, EventKind::Note, REPLAY_END).unwrap();
            // Queue a trailing event and drop Store without calling flush() explicitly
            store.enqueue_event_with_profile(&s.id, "p", EventKind::FrameIn, r#"{"result":{"stopReason":"end_turn"}}"#);
            s.id
        };
        let store = Store::open(&path).unwrap();
        let all = store.events(&id, None, 500).unwrap();
        assert_eq!(all.len(), 154);
        assert_eq!(all[0].payload, "{\"chunk\":0}");
        assert_eq!(all[149].payload, "{\"chunk\":149}");
        assert_eq!(all[150].payload, REPLAY_BEGIN);
        assert_eq!(all[151].payload, r#"{"method":"session/prompt"}"#);
        assert_eq!(all[152].payload, REPLAY_END);
        assert_eq!(all[153].payload, r#"{"result":{"stopReason":"end_turn"}}"#);
        // Verify usage_kind index was populated for batched events (the trailing stop event is outside the replay markers)
        let usage = store.usage_events(0).unwrap();
        assert_eq!(usage.len(), 1);
        assert_eq!(usage[0].payload, r#"{"result":{"stopReason":"end_turn"}}"#);
    }

    #[test]
    fn history_drops_updates_resent_between_replay_markers() {
        let ev = |id: i64, kind: EventKind, payload: &str| EventRecord { id, session_id: "s".into(), ts: id, kind, payload: payload.into() };
        let update = |text: &str| {
            format!(
                r#"{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"a","update":{{"sessionUpdate":"user_message_chunk","content":{{"type":"text","text":"{text}"}}}}}}}}"#
            )
        };
        let load = r#"{"jsonrpc":"2.0","id":7,"method":"session/load","params":{"sessionId":"a"}}"#;
        let loaded = r#"{"jsonrpc":"2.0","id":7,"result":{}}"#;
        let out = coalesce_history_events(vec![
            ev(1, EventKind::FrameIn, &update("first")),
            ev(2, EventKind::Note, REPLAY_BEGIN),
            ev(3, EventKind::FrameOut, load),
            ev(4, EventKind::FrameIn, &update("first again")),
            ev(5, EventKind::FrameIn, loaded),
            ev(6, EventKind::Note, REPLAY_END),
            ev(7, EventKind::FrameIn, &update("second")),
        ]);
        let ids: Vec<i64> = out.iter().map(|e| e.id).collect();
        assert_eq!(ids, vec![1, 2, 3, 5, 6, 7]);
    }

    #[test]
    fn history_read_page_by_page_matches_the_whole_log_filtered() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "history");
        let update = |text: &str| {
            format!(
                r#"{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"a","update":{{"sessionUpdate":"agent_message_chunk","content":{{"type":"text","text":"{text}"}}}}}}}}"#
            )
        };
        let list = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"a","update":{"sessionUpdate":"available_commands_update","availableCommands":[]}}}"#;
        // More than one page (2000 events), with a replay and command lists on both sides of the page boundary
        for i in 0..2500 {
            match i {
                10 | 2400 => store.append_event(&s.id, EventKind::FrameIn, list).unwrap(),
                1990 => store.append_event(&s.id, EventKind::Note, REPLAY_BEGIN).unwrap(),
                2010 => store.append_event(&s.id, EventKind::Note, REPLAY_END).unwrap(),
                _ => store.append_event(&s.id, EventKind::FrameIn, &update(&format!("t{i} "))).unwrap(),
            };
        }
        let all = store.events(&s.id, None, 10_000).unwrap();
        let history = store.history(&s.id).unwrap();
        assert_eq!(history.upto, all.last().unwrap().id);
        assert_eq!(history.events, coalesce_history_events(all));
    }

    #[test]
    fn saved_transcript_is_used_only_while_the_log_has_not_grown() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "pages");
        let first = store.append_event(&s.id, EventKind::Note, "hello").unwrap();
        let pages = vec![r#"{"meta":1}"#.to_string(), r#"[{"kind":"agent","text":"hi"}]"#.to_string()];
        assert!(!store.save_transcript_pages(&s.id, "v1", first + 100, &pages).unwrap(), "upto beyond the log is refused");
        assert!(store.save_transcript_pages(&s.id, "v1", first, &pages).unwrap());
        assert_eq!(store.transcript_pages(&s.id, "v1").unwrap(), Some(pages.clone()));
        assert_eq!(store.transcript_pages(&s.id, "v2").unwrap(), None, "another format is not used");
        store.append_event(&s.id, EventKind::Note, "more").unwrap();
        assert_eq!(store.transcript_pages(&s.id, "v1").unwrap(), None, "the log grew");
        // Saving again replaces every page, including ones the new save does not have
        let last = store.last_event_id(&s.id).unwrap();
        assert!(store.save_transcript_pages(&s.id, "v1", last, &pages[..1]).unwrap());
        assert_eq!(store.transcript_pages(&s.id, "v1").unwrap(), Some(pages[..1].to_vec()));
        store.delete_session(&s.id).unwrap();
        assert_eq!(store.transcript_pages(&s.id, "v1").unwrap(), None);
    }

    #[test]
    fn history_keeps_only_the_last_command_list() {
        let ev = |id: i64, payload: &str| EventRecord { id, session_id: "s".into(), ts: id, kind: EventKind::FrameIn, payload: payload.into() };
        let list = |names: &str| {
            format!(
                r#"{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"a","update":{{"sessionUpdate":"available_commands_update","availableCommands":[{names}]}}}}}}"#
            )
        };
        // User text that merely mentions the update name is not a command list
        let mention = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"a","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"available_commands_update"}}}}"#;
        let out = coalesce_history_events(vec![
            ev(1, &list(r#"{"name":"old"}"#)),
            ev(2, mention),
            ev(3, &list(r#"{"name":"mid"}"#)),
            ev(4, &list(r#"{"name":"new"}"#)),
            ev(5, mention),
        ]);
        let ids: Vec<i64> = out.iter().map(|e| e.id).collect();
        assert_eq!(ids, vec![2, 4, 5]);
    }

    #[test]
    fn coalesce_history_events_merges_consecutive_text_and_thought_chunks_safely() {
        let mk = |id: i64, ts: i64, kind: EventKind, payload: &str| EventRecord { id, session_id: "s1".into(), ts, kind, payload: payload.into() };
        let chunk = |sid: &str, update: &str, text: &str| {
            format!(
                r#"{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"{sid}","update":{{"sessionUpdate":"{update}","content":{{"type":"text","text":"{text}"}}}}}}}}"#
            )
        };
        let events = vec![
            mk(1, 100, EventKind::FrameIn, &chunk("p", "agent_thought_chunk", "plan ")),
            mk(2, 105, EventKind::FrameIn, &chunk("p", "agent_thought_chunk", "step 1")),
            mk(3, 110, EventKind::FrameIn, &chunk("p", "agent_message_chunk", "Hel")),
            mk(4, 115, EventKind::FrameIn, &chunk("p", "agent_message_chunk", "lo ")),
            mk(5, 120, EventKind::FrameIn, &chunk("p", "agent_message_chunk", "world")),
            // Subagent chunk with different ACP sessionId must not merge with parent
            mk(6, 125, EventKind::FrameIn, &chunk("child", "agent_message_chunk", "sub ")),
            mk(7, 130, EventKind::FrameIn, &chunk("child", "agent_message_chunk", "msg")),
            // A replay marker breaks runs (the end marker: updates after a begin marker are dropped as resent)
            mk(8, 135, EventKind::Note, REPLAY_END),
            mk(9, 140, EventKind::FrameIn, &chunk("p", "agent_message_chunk", "after")),
            // Non-text content chunk is preserved untouched
            mk(
                10,
                145,
                EventKind::FrameIn,
                r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"p","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"image","data":"abc"}}}}"#,
            ),
        ];

        let out = coalesce_history_events(events);
        assert_eq!(out.len(), 6);
        assert_eq!(out[0].id, 1);
        assert_eq!(out[0].ts, 100);
        let v0: serde_json::Value = serde_json::from_str(&out[0].payload).unwrap();
        assert_eq!(v0["params"]["update"]["sessionUpdate"], "agent_thought_chunk");
        assert_eq!(v0["params"]["update"]["content"]["text"], "plan step 1");

        assert_eq!(out[1].id, 3);
        assert_eq!(out[1].ts, 110);
        let v1: serde_json::Value = serde_json::from_str(&out[1].payload).unwrap();
        assert_eq!(v1["params"]["update"]["content"]["text"], "Hello world");

        assert_eq!(out[2].id, 6);
        let v2: serde_json::Value = serde_json::from_str(&out[2].payload).unwrap();
        assert_eq!(v2["params"]["sessionId"], "child");
        assert_eq!(v2["params"]["update"]["content"]["text"], "sub msg");

        assert_eq!(out[3].payload, REPLAY_END);
        assert_eq!(out[4].id, 9);
        assert_eq!(out[5].id, 10);
    }

    #[test]
    fn new_file_store_enables_incremental_auto_vacuum_and_deletes_cleanly() {
        let path = std::env::temp_dir().join(format!("plyfold-store-vacuum-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let store = Store::open(&path).unwrap();
        let mode: i64 = store.conn.lock().unwrap().pragma_query_value(None, "auto_vacuum", |r| r.get(0)).unwrap();
        // SQLite auto_vacuum: 0 = NONE, 1 = FULL, 2 = INCREMENTAL
        assert_eq!(mode, 2);
        let s = new(&store, "vac");
        for i in 0..50 {
            store.append_event(&s.id, EventKind::Note, &format!("payload-{i}-{}", "x".repeat(512))).unwrap();
        }
        store.delete_session(&s.id).unwrap();
        drop(store);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn prompt_lookups_use_the_usage_index_and_find_fork_prompts() {
        let mut store = Store::open_in_memory().unwrap();
        let from = new(&store, "from");
        let prompt = r#"{"method":"session/prompt","params":{"prompt":[{"type":"text","text":"hi"}]}}"#;
        let first = store.append_event(&from.id, EventKind::FrameOut, prompt).unwrap();
        store.append_event(&from.id, EventKind::FrameOut, r#"{"method":"session/cancel"}"#).unwrap();
        // Mentions the prompt method without being a prompt
        store.append_event(&from.id, EventKind::FrameOut, r#"{"method":"session/set_config_option","params":{"after":"session/prompt"}}"#).unwrap();
        store.append_event(&from.id, EventKind::FrameIn, r#"{"result":{"stopReason":"end_turn"}}"#).unwrap();
        let to = new(&store, "to");
        assert_eq!(store.copy_transcript(&from.id, &to.id).unwrap(), 4);
        let own = store.append_event(&to.id, EventKind::FrameOut, prompt).unwrap();
        store.append_event(&to.id, EventKind::ForkOut, prompt).unwrap();
        let expect = |store: &Store| {
            assert_eq!(store.last_prompt_id(&from.id).unwrap(), Some(first));
            assert_eq!(store.last_prompt_id(&to.id).unwrap(), Some(own));
            let kinds: Vec<_> = store.recent_prompt_events(&to.id, 10).unwrap().into_iter().map(|e| e.kind).collect();
            assert_eq!(kinds, [EventKind::ForkOut, EventKind::FrameOut, EventKind::ForkOut]);
            assert_eq!(store.recent_prompt_events(&to.id, 1).unwrap()[0].kind, EventKind::ForkOut);
            // Copied prompts are not usage
            let usage = store.usage_events(0).unwrap();
            assert_eq!(usage.iter().filter(|e| e.kind == EventKind::FrameOut).count(), 2);
            assert!(usage.iter().all(|e| e.kind != EventKind::ForkOut));
        };
        expect(&store);

        // A database from before fork prompts were tagged
        store.batcher.take();
        let legacy = std::sync::Arc::try_unwrap(store.conn).unwrap().into_inner().unwrap();
        legacy.execute_batch("UPDATE events SET usage_kind = NULL WHERE kind = 'fork_out'; PRAGMA user_version = 0;").unwrap();
        store = Store::init(legacy).unwrap();
        expect(&store);

        let conn = store.conn.lock().unwrap();
        for sql in [
            "SELECT max(id) FROM events WHERE session_id = ?1 AND usage_kind = 'prompt' AND kind = 'frame_out'",
            "SELECT id, session_id, ts, kind, payload FROM events
             WHERE session_id = ?1 AND usage_kind IN ('prompt', 'fork_prompt') AND kind IN ('frame_out', 'fork_out')
             ORDER BY id DESC LIMIT ?2",
        ] {
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            let binds: [&dyn rusqlite::ToSql; 2] = [&to.id, &10];
            let binds = &binds[..stmt.parameter_count()];
            let plan: Vec<String> = stmt.query_map(binds, |r| r.get(3)).unwrap().collect::<Result<_, _>>().unwrap();
            assert!(plan.iter().any(|step| step.contains("events_usage_idx")), "{sql}: {plan:?}");
        }
    }

    #[test]
    fn usage_readers_get_prompts_without_their_content() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "t");
        let image = "A".repeat(100_000);
        let prompt = format!(r#"{{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{{"prompt":[{{"type":"image","data":"{image}"}}]}}}}"#);
        store.append_event(&s.id, EventKind::FrameOut, &prompt).unwrap();
        let result = r#"{"result":{"stopReason":"end_turn","usage":{"inputTokens":5}}}"#;
        store.append_event(&s.id, EventKind::FrameIn, result).unwrap();
        for events in [store.usage_events(0).unwrap(), store.daily_usage_events(0).unwrap()] {
            assert_eq!(events.iter().map(|e| e.payload.as_str()).collect::<Vec<_>>(), [PROMPT_STUB, result]);
        }
    }
}
