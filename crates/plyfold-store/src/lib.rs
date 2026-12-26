//! Storage for sessions and the event log (SQLite)
//!
//! A session is Plyfold's unit of record. It outlives the pane that displays it.
//! Rather than relying on each CLI's own history (session/load), all ACP traffic is recorded here.
//! A conversation adopted from the CLI is the exception: its history is the resend from session/load, copied out of that resend so it can be shown.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde::{Deserialize, Serialize};

mod batcher;
mod comparison;
mod history;
mod schema;
mod tool_activity;
mod usage;
mod usage_archive;
mod workflow;

use batcher::{EventBatcher, PendingEvent, insert_event};
pub use comparison::{CandidateChecks, CheckRecord, ComparisonFilter, ComparisonHistory, ComparisonOutcome, ComparisonRecord, ComparisonRun};
pub use history::{History, HistoryCursor, HistoryPage, TranscriptPageChunk};
pub use tool_activity::{ToolActivity, ToolTally};
pub(crate) use usage::usage_kind;
pub use usage::{ResultCursor, UsageEvent};
pub use workflow::{
    Access, AuditEntry, UltraState, UltraTask, UltraTaskStatus, WorkflowAgent, WorkflowGovernance, WorkflowOption, WorkflowQuestion, WorkflowRecord,
    WorkflowStatus,
};

/// Notes around the updates sent to rebuild a session's existing transcript.
pub const REPLAY_BEGIN: &str = "replay:begin";
pub const REPLAY_END: &str = "replay:end";

/// The note where a session's context was reset; a handoff note, when there is one, follows on the next lines
pub const CONTEXT_RESET: &str = "context:reset";

fn replay_mark(kind: EventKind, payload: &str) -> Option<bool> {
    match (kind, payload) {
        (EventKind::Note, REPLAY_BEGIN) => Some(true),
        (EventKind::Note, REPLAY_END) | (EventKind::Status, "starting") => Some(false),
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
    /// The branch its worktree started from ("origin/main" or "main"), which its work is merged into. `base_ref` is
    /// the commit (the diff base). None for sessions from before it was kept: those merge into whatever the original
    /// repository has checked out
    #[serde(default)]
    pub base_branch: Option<String>,
    /// The session this one was rewound from: it carries on that conversation from an earlier message
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewound_from: Option<String>,
    /// The session this one was forked from at one of its agent's replies: it carries on that conversation from there
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<String>,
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
    pub base_branch: Option<String>,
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

/// Reads `SELECT id, session_id, ts, kind, payload`
fn row_to_event(r: &rusqlite::Row<'_>) -> rusqlite::Result<EventRecord> {
    Ok(EventRecord { id: r.get(0)?, session_id: r.get(1)?, ts: r.get(2)?, kind: EventKind::parse(r.get_ref(3)?.as_str()?), payload: r.get(4)? })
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

/// The columns `row_to_session` reads, in its order
macro_rules! session_columns {
    () => {
        "id, title, profile, agent, repo_path, worktree_path, branch, base_ref, acp_session_id, status, created_at, updated_at, side_of, chat, trashed_at, port, run_group, reviewer, review, pinned_at, sort_rank, model, effort, delegate_of, base_branch, rewound_from, forked_from"
    };
}
const INSERT_SESSION_SQL: &str = concat!(
    "INSERT INTO sessions (",
    session_columns!(),
    ") VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27)"
);
const SELECT_SESSION_SQL: &str = concat!("SELECT ", session_columns!(), " FROM sessions WHERE id = ?1");
const LIST_SESSIONS_SQL: &str = concat!("SELECT ", session_columns!(), " FROM sessions ORDER BY updated_at DESC, id DESC");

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
        base_branch: r.get(24)?,
        rewound_from: r.get(25)?,
        forked_from: r.get(26)?,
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
        // The app quits with process exit, so the optimize on drop seldom runs: refresh the planner's statistics here
        // too, as SQLite advises for long-lived connections (bounded by analysis_limit, so it stays quick)
        conn.pragma_update(None, "analysis_limit", 400)?;
        conn.execute_batch("PRAGMA optimize=0x10002;")?;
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

    /// `PRAGMA optimize`: for a long-running app, now and then (SQLite suggests every few hours). It analyzes only the
    /// tables whose statistics went stale, within analysis_limit
    pub fn optimize(&self) -> Result<(), StoreError> {
        self.conn.lock().unwrap().execute_batch("PRAGMA optimize;")?;
        Ok(())
    }

    fn read_conn(&self) -> MutexGuard<'_, Connection> {
        self.reader.as_ref().unwrap_or(&self.conn).lock().unwrap()
    }

    fn init(conn: Connection) -> Result<Self, StoreError> {
        schema::migrate(&conn)?;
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
            base_branch: s.base_branch,
            rewound_from: None,
            forked_from: None,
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
            rec.delegate_of,
            rec.base_branch,
            rec.rewound_from,
            rec.forked_from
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

    /// Run an UPDATE of session `id`; NotFound when no row matched
    fn update_session(&self, id: &str, sql: &str, params: impl rusqlite::Params) -> Result<(), StoreError> {
        let n = self.conn.lock().unwrap().prepare_cached(sql)?.execute(params)?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        Ok(())
    }

    /// Set one column and mark the session as updated. `sql` binds the value as ?1, the time as ?2 and the id as ?3
    fn update_sql(&self, sql: &str, id: &str, value: &dyn rusqlite::ToSql) -> Result<(), StoreError> {
        self.update_session(id, sql, params![value, now_ms(), id])
    }

    pub fn set_status(&self, id: &str, status: SessionStatus) -> Result<(), StoreError> {
        self.flush();
        let now = now_ms();
        let s = status.as_str();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let n = tx.prepare_cached("UPDATE sessions SET status = ?1, updated_at = ?2 WHERE id = ?3")?.execute(params![s, now, id])?;
        if n == 0 {
            return Err(StoreError::NotFound(id.into()));
        }
        insert_event(&tx, id, None, now, EventKind::Status, s)?;
        tx.commit()?;
        Ok(())
    }

    /// `set_status` for many sessions in one transaction. A session paired with false gets no status event: for one
    /// whose log already ends the way the new status would read (a suspended session being closed), so the log does
    /// not grow and its cached transcript pages stay valid
    pub fn set_statuses(&self, sessions: &[(&str, bool)], status: SessionStatus) -> Result<(), StoreError> {
        if sessions.is_empty() {
            return Ok(());
        }
        self.flush();
        let now = now_ms();
        let s = status.as_str();
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        {
            let mut update = tx.prepare_cached("UPDATE sessions SET status = ?1, updated_at = ?2 WHERE id = ?3")?;
            for &(id, log) in sessions {
                if update.execute(params![s, now, id])? == 0 {
                    return Err(StoreError::NotFound(id.into()));
                }
                if log {
                    insert_event(&tx, id, None, now, EventKind::Status, s)?;
                }
            }
        }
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
        self.update_session(id, "UPDATE sessions SET pinned_at = ?1, sort_rank = ?2 WHERE id = ?3", params![pinned_at, sort_rank, id])
    }

    /// Remember the session's model choice without changing updated_at (so sidebar ordering stays stable)
    pub fn set_session_model(&self, id: &str, model: Option<&str>) -> Result<(), StoreError> {
        self.update_session(id, "UPDATE sessions SET model = ?1 WHERE id = ?2", params![model, id])
    }

    /// Remember the session's thought_level / effort choice without changing updated_at
    pub fn set_session_effort(&self, id: &str, effort: Option<&str>) -> Result<(), StoreError> {
        self.update_session(id, "UPDATE sessions SET effort = ?1 WHERE id = ?2", params![effort, id])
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
        self.update_session(
            id,
            "UPDATE sessions SET repo_path = ?1, worktree_path = ?2, branch = ?3, base_ref = ?4, updated_at = ?5 WHERE id = ?6",
            params![repo_path, worktree_path, branch, base_ref, now_ms(), id],
        )
    }

    /// Records the branch a session's worktree started from (see [`SessionRecord::base_branch`])
    pub fn set_base_branch(&self, id: &str, base_branch: Option<&str>) -> Result<(), StoreError> {
        self.update_session(id, "UPDATE sessions SET base_branch = ?1, updated_at = ?2 WHERE id = ?3", params![base_branch, now_ms(), id])
    }

    /// The session's branch was renamed: every session on that worktree and branch (its side chats) follows
    pub fn rename_branch(&self, worktree_path: &str, from: &str, to: &str) -> Result<usize, StoreError> {
        let conn = self.conn.lock().unwrap();
        Ok(conn
            .execute("UPDATE sessions SET branch = ?1, updated_at = ?2 WHERE worktree_path = ?3 AND branch = ?4", params![to, now_ms(), worktree_path, from])?)
    }

    pub fn set_title(&self, id: &str, title: &str) -> Result<(), StoreError> {
        self.update_sql("UPDATE sessions SET title = ?1, updated_at = ?2 WHERE id = ?3", id, &title)
    }

    /// The user renamed it. From now on, agent-provided titles no longer overwrite it
    pub fn rename_by_user(&self, id: &str, title: &str) -> Result<(), StoreError> {
        self.update_sql("UPDATE sessions SET title = ?1, title_locked = 1, updated_at = ?2 WHERE id = ?3", id, &title)
    }

    /// Remember that the session `parent`'s agent started this one (see plyfold-core's delegate)
    pub fn set_delegate_of(&self, id: &str, parent: &str) -> Result<(), StoreError> {
        self.update_session(id, "UPDATE sessions SET delegate_of = ?1 WHERE id = ?2", params![parent, id])
    }

    /// Mark the session as rewound from `from`, with the context its first prompt carries (a summary of the
    /// conversation up to the message it was rewound to)
    pub fn set_rewind(&self, id: &str, from: &str, context: &str) -> Result<(), StoreError> {
        self.update_session(id, "UPDATE sessions SET rewound_from = ?1, rewind_context = ?2 WHERE id = ?3", params![from, context, id])
    }

    /// Mark the session as forked from `from` at one of its agent's replies, with the context its first prompt carries
    /// (a summary of the conversation up to that reply). It goes out like a rewound session's
    pub fn set_fork(&self, id: &str, from: &str, context: &str) -> Result<(), StoreError> {
        self.update_session(id, "UPDATE sessions SET forked_from = ?1, rewind_context = ?2 WHERE id = ?3", params![from, context, id])
    }

    /// The context a rewound or forked session's first prompt still has to carry (None once it has been sent)
    pub fn rewind_context(&self, id: &str) -> Result<Option<String>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT rewind_context FROM sessions WHERE id = ?1")?;
        Ok(stmt.query_row([id], |r| r.get::<_, Option<String>>(0)).optional()?.flatten())
    }

    /// Mark that the session's agent starts over with an empty context here. The conversation so far stays in the log,
    /// before the note this adds. `note` is shown there, and the next prompt carries `context`
    pub fn reset_context(&self, id: &str, note: Option<&str>, context: Option<&str>) -> Result<(), StoreError> {
        let payload = note.map_or_else(|| CONTEXT_RESET.to_string(), |n| format!("{CONTEXT_RESET}\n{n}"));
        let at = self.append_event(id, EventKind::Note, &payload)?;
        self.update_session(
            id,
            "UPDATE sessions SET context_from = ?1, acp_session_id = NULL, rewind_context = ?2, updated_at = ?3 WHERE id = ?4",
            params![at, context, now_ms(), id],
        )
    }

    /// The event the session's current context starts at (None when it was never reset)
    pub fn context_from(&self, id: &str) -> Result<Option<i64>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT context_from FROM sessions WHERE id = ?1")?;
        Ok(stmt.query_row([id], |r| r.get::<_, Option<i64>>(0)).optional()?.flatten())
    }

    /// The rewound session's first prompt went out with its context
    pub fn clear_rewind_context(&self, id: &str) -> Result<(), StoreError> {
        self.update_session(id, "UPDATE sessions SET rewind_context = NULL WHERE id = ?1", params![id])
    }

    /// A title from the agent. Applied unless the user has renamed the session (sort order is unchanged). Returns true if applied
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

    /// Write an event now, after any queued ones so the log keeps its order
    pub fn append_event(&self, session_id: &str, kind: EventKind, payload: &str) -> Result<i64, StoreError> {
        self.flush();
        Ok(insert_event(&self.conn.lock().unwrap(), session_id, None, now_ms(), kind, payload)?)
    }

    /// `append_event` for a caller that already knows the session's profile
    pub fn append_event_with_profile(&self, session_id: &str, profile: &str, kind: EventKind, payload: &str) -> Result<i64, StoreError> {
        self.flush();
        Ok(insert_event(&self.conn.lock().unwrap(), session_id, Some(profile), now_ms(), kind, payload)?)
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
                   AND id >= coalesce((SELECT context_from FROM sessions WHERE id = ?2), 0)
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
        let rows = stmt.query_map(params![session_id, after.unwrap_or(0), limit as i64], row_to_event)?.collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// One event by its id
    pub fn event(&self, id: i64) -> Result<Option<EventRecord>, StoreError> {
        self.flush();
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT id, session_id, ts, kind, payload FROM events WHERE id = ?1")?;
        Ok(stmt.query_row([id], row_to_event).optional()?)
    }

    /// The id of the session's latest prompt sent to its agent
    pub fn last_prompt_id(&self, session_id: &str) -> Result<Option<i64>, StoreError> {
        self.flush();
        let conn = self.read_conn();
        Ok(conn
            .prepare_cached("SELECT max(id) FROM events WHERE session_id = ?1 AND usage_kind = 'prompt' AND kind = 'frame_out'")?
            .query_row([session_id], |r| r.get(0))?)
    }

    /// Whether a session this one delegated to is still busy (not idle, closed, failed or suspended), read by the
    /// index rather than by listing every session
    pub fn has_busy_delegate(&self, session_id: &str) -> Result<bool, StoreError> {
        let conn = self.read_conn();
        let mut stmt =
            conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM sessions WHERE delegate_of = ?1 AND status NOT IN ('idle', 'closed', 'error', 'suspended'))")?;
        Ok(stmt.query_row([session_id], |r| r.get(0))?)
    }

    /// The id of the session's latest event (0 when it has none)
    pub fn last_event_id(&self, session_id: &str) -> Result<i64, StoreError> {
        self.flush();
        let conn = self.read_conn();
        Ok(conn.prepare_cached("SELECT coalesce(max(id), 0) FROM events WHERE session_id = ?1")?.query_row([session_id], |r| r.get(0))?)
    }

    /// Up to `limit` most recent prompt events (`frame_out` / `fork_out`) of a session's current context, oldest first.
    pub fn recent_prompt_events(&self, session_id: &str, limit: usize) -> Result<Vec<EventRecord>, StoreError> {
        self.flush();
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, session_id, ts, kind, payload FROM events
             WHERE session_id = ?1 AND usage_kind IN ('prompt', 'fork_prompt') AND kind IN ('frame_out', 'fork_out')
               AND id >= coalesce((SELECT context_from FROM sessions WHERE id = ?1), 0)
             ORDER BY id DESC LIMIT ?2",
        )?;
        let mut rows = stmt.query_map(params![session_id, limit as i64], row_to_event)?.collect::<Result<Vec<_>, _>>()?;
        rows.reverse();
        Ok(rows)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::comparison::comparison_outcome;
    use crate::history::{coalesce_chunks, is_command_list, is_resent_update};
    use crate::usage::PROMPT_STUB;

    // The filters `Store::history` applies page by page, written as whole-log passes so the tests can compare
    // the two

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

    /// Keep only the last command list. A history of a few thousand turns carries a few hundred copies of it, a quarter
    /// of everything sent to the window when a session opens.
    fn drop_superseded_command_lists(events: Vec<EventRecord>) -> Vec<EventRecord> {
        let Some(last) = events.iter().rposition(is_command_list) else { return events };
        events.into_iter().enumerate().filter(|(i, ev)| *i == last || !is_command_list(ev)).map(|(_, ev)| ev).collect()
    }

    /// Every filter `Store::history` applies, in one pass over the whole log
    fn coalesce_history_events(events: Vec<EventRecord>) -> Vec<EventRecord> {
        coalesce_chunks(drop_superseded_command_lists(drop_resent_updates(events)))
    }

    fn new(store: &Store, title: &str) -> SessionRecord {
        store.create_session(NewSession { title: title.into(), profile: "p".into(), agent: "mock".into(), ..Default::default() }).unwrap()
    }

    #[test]
    fn a_rewound_session_names_its_source_and_carries_its_context_once() {
        let store = Store::open_in_memory().unwrap();
        let src = new(&store, "source");
        let rec = new(&store, "rewound");
        assert_eq!(store.get_session(&rec.id).unwrap().rewound_from, None);
        assert_eq!(store.rewind_context(&rec.id).unwrap(), None);
        store.set_rewind(&rec.id, &src.id, "summary").unwrap();
        assert_eq!(store.get_session(&rec.id).unwrap().rewound_from.as_deref(), Some(src.id.as_str()));
        assert_eq!(store.rewind_context(&rec.id).unwrap().as_deref(), Some("summary"));
        store.clear_rewind_context(&rec.id).unwrap();
        assert_eq!(store.rewind_context(&rec.id).unwrap(), None);
        // The link stays after the context has gone out
        assert_eq!(store.get_session(&rec.id).unwrap().rewound_from.as_deref(), Some(src.id.as_str()));
        assert!(store.set_rewind("missing", &src.id, "x").is_err());
    }

    #[test]
    fn a_forked_session_names_its_source_apart_from_a_rewind_and_carries_its_context_once() {
        let store = Store::open_in_memory().unwrap();
        let src = new(&store, "source");
        let rec = new(&store, "fork");
        assert_eq!(store.get_session(&rec.id).unwrap().forked_from, None);
        store.set_fork(&rec.id, &src.id, "summary").unwrap();
        let got = store.get_session(&rec.id).unwrap();
        assert_eq!(got.forked_from.as_deref(), Some(src.id.as_str()));
        assert_eq!(got.rewound_from, None);
        assert_eq!(store.rewind_context(&rec.id).unwrap().as_deref(), Some("summary"));
        store.clear_rewind_context(&rec.id).unwrap();
        assert_eq!(store.rewind_context(&rec.id).unwrap(), None);
        assert_eq!(store.list_sessions().unwrap().into_iter().find(|s| s.id == rec.id).unwrap().forked_from.as_deref(), Some(src.id.as_str()));
        assert!(store.set_fork("missing", &src.id, "x").is_err());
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
                access: Access::ReadOnly,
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
            ultra: None,
        };
        store.insert_workflow(&w).unwrap();
        assert_eq!(store.get_workflow("w1").unwrap(), w);
        w.status = WorkflowStatus::Running;
        w.phase = Some("Tests".into());
        w.log.push("started".into());
        w.agents.push(WorkflowAgent { session: "s9".into(), ..Default::default() });
        w.audit.push(AuditEntry { at: 2, kind: "started".into(), session: Some("s9".into()), text: "claude".into() });
        w.tokens = 420;
        w.ultra = Some(UltraState {
            goal: "Ship it".into(),
            orchestrator_profile: "claude".into(),
            orchestrator: Some("s8".into()),
            tasks: vec![UltraTask { id: "a".into(), depends_on: vec!["b".into()], status: UltraTaskStatus::Ended, unreported: true, ..Default::default() }],
            ..Default::default()
        });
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
    fn keeps_the_start_branch_and_follows_a_renamed_branch() {
        let store = Store::open_in_memory().unwrap();
        let (a, side, other) = (new(&store, "a"), new(&store, "side"), new(&store, "other"));
        // A session from before the start branch was kept reads as None
        assert_eq!(a.base_branch, None);
        for (id, wt) in [(&a.id, "/wt/a"), (&side.id, "/wt/a"), (&other.id, "/wt/b")] {
            store.set_workspace(id, Some("/repo"), Some(wt), Some("plyfold/a"), Some("abc")).unwrap();
        }
        store.set_base_branch(&a.id, Some("origin/main")).unwrap();
        assert_eq!(store.get_session(&a.id).unwrap().base_branch.as_deref(), Some("origin/main"));
        assert_eq!(store.rename_branch("/wt/a", "plyfold/a", "plyfold/login").unwrap(), 2);
        assert_eq!(store.get_session(&side.id).unwrap().branch.as_deref(), Some("plyfold/login"));
        assert_eq!(store.get_session(&other.id).unwrap().branch.as_deref(), Some("plyfold/a"));
    }

    #[test]
    fn set_statuses_logs_only_the_sessions_asked() {
        let store = Store::open_in_memory().unwrap();
        let (a, b) = (new(&store, "a"), new(&store, "b"));
        store.set_status(&b.id, SessionStatus::Suspended).unwrap();
        let before = read_history(&store, &b.id, usize::MAX).0.len();
        store.set_statuses(&[(a.id.as_str(), true), (b.id.as_str(), false)], SessionStatus::Closed).unwrap();
        assert_eq!(store.get_session(&a.id).unwrap().status, SessionStatus::Closed);
        assert_eq!(store.get_session(&b.id).unwrap().status, SessionStatus::Closed);
        assert_eq!(read_history(&store, &a.id, usize::MAX).0.last().map(|e| e.payload.as_str()), Some("closed"));
        assert_eq!(read_history(&store, &b.id, usize::MAX).0.len(), before, "no event for the suspended session");
    }

    #[test]
    fn turn_results_are_read_on_from_the_cursor_without_replays() {
        let store = Store::open_in_memory().unwrap();
        let rec = new(&store, "t");
        let result = |n: u64| format!(r#"{{"jsonrpc":"2.0","id":{n},"result":{{"stopReason":"end_turn","usage":{{"outputTokens":{n}}}}}}}"#);
        let read = |cursor: &mut ResultCursor| {
            let mut seen = Vec::new();
            store.read_turn_results(&rec.id, 0, cursor, |p| seen.push(p.to_string())).unwrap();
            seen
        };
        let mut cursor = ResultCursor::default();
        store.append_event(&rec.id, EventKind::FrameIn, &result(1)).unwrap();
        store.append_event(&rec.id, EventKind::Note, REPLAY_BEGIN).unwrap();
        assert_eq!(read(&mut cursor), [result(1)]);
        // Still inside the replay that began before the last read
        store.append_event(&rec.id, EventKind::FrameIn, &result(2)).unwrap();
        assert!(read(&mut cursor).is_empty());
        store.append_event(&rec.id, EventKind::Note, REPLAY_END).unwrap();
        store.append_event(&rec.id, EventKind::FrameIn, &result(3)).unwrap();
        assert_eq!(read(&mut cursor), [result(3)]);
        assert!(read(&mut cursor).is_empty(), "nothing is read twice");
    }

    #[test]
    fn busy_delegates_and_unfinished_workflows_are_found_by_the_index() {
        let store = Store::open_in_memory().unwrap();
        let parent = new(&store, "p");
        let child = store
            .create_session(NewSession {
                title: "c".into(),
                profile: "p".into(),
                agent: "mock".into(),
                delegate_of: Some(parent.id.clone()),
                ..Default::default()
            })
            .unwrap();
        for (status, busy) in [
            (SessionStatus::Working, true),
            (SessionStatus::AwaitingPermission, true),
            (SessionStatus::Idle, false),
            (SessionStatus::Suspended, false),
            (SessionStatus::Closed, false),
        ] {
            store.set_status(&child.id, status).unwrap();
            assert_eq!(store.has_busy_delegate(&parent.id).unwrap(), busy, "{status:?}");
        }
        assert!(!store.has_busy_delegate(&child.id).unwrap());
        assert!(!store.has_unfinished_workflow(&parent.id).unwrap());
    }

    #[test]
    fn tool_tally_moves_past_events_without_tool_calls() {
        let store = Store::open_in_memory().unwrap();
        let rec = new(&store, "t");
        let mut last = 0;
        for _ in 0..3 {
            last = store.append_event(&rec.id, EventKind::FrameIn, r#"{"method":"session/update"}"#).unwrap();
        }
        let mut tally = ToolTally::default();
        store.tally_tools(&rec.id, &mut tally).unwrap();
        assert_eq!(tally.last_id(), last);
        assert!(tally.activity().tools.is_empty());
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
        for budget in [usize::MAX, 20_000, 1] {
            let (events, upto, pages) = read_history(&store, &s.id, budget);
            assert_eq!(upto, all.last().unwrap().id);
            assert_eq!(pages > 1, budget != usize::MAX);
            // Only what spans two pages is left to merge
            assert_eq!(coalesce_chunks(drop_superseded_command_lists(events)), coalesce_history_events(all.clone()));
        }
    }

    #[test]
    fn history_leaves_out_the_data_of_images() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "images");
        let data = "A".repeat(3_000_000);
        let tool = format!(
            r#"{{"jsonrpc":"2.0","method":"session/update","params":{{"sessionId":"a","update":{{"sessionUpdate":"tool_call_update","toolCallId":"t","content":[{{"type":"content","content":{{"type":"image","mimeType":"image/png","data":"{data}"}}}},{{"type":"content","content":{{"type":"text","text":"seen"}}}}]}}}}}}"#
        );
        let prompt = format!(
            r#"{{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{{"sessionId":"a","prompt":[{{"type":"text","text":"look"}},{{"type":"image","mimeType":"image/png","data":"{data}"}}]}}}}"#
        );
        // Text that only talks about data stays as it is
        let text = format!(r#"{{"method":"session/update","params":{{"update":{{"rawOutput":{{"data":"{}"}}}}}}}}"#, "b".repeat(9000));
        for _ in 0..20 {
            store.append_event(&s.id, EventKind::FrameIn, &tool).unwrap();
        }
        store.append_event(&s.id, EventKind::FrameOut, &prompt).unwrap();
        store.append_event(&s.id, EventKind::FrameIn, &text).unwrap();
        let (events, _, pages) = read_history(&store, &s.id, 1_000_000);
        assert_eq!((events.len(), pages), (22, 1));
        assert!(events.iter().map(|e| e.payload.len()).sum::<usize>() < 20_000);
        assert!(events[0].payload.contains("seen") && events[0].payload.contains("image/png"));
        assert!(events[20].payload.contains("look"));
        assert_eq!(events[21].payload, text);
    }

    /// The whole log through `history_page`: the events, the latest id and how many pages it took
    fn read_history(store: &Store, id: &str, budget: usize) -> (Vec<EventRecord>, i64, usize) {
        let (mut events, mut from, mut pages) = (Vec::new(), None, 0);
        loop {
            let page = store.history_page(id, from, budget).unwrap();
            events.extend(page.events);
            pages += 1;
            from = page.next;
            if from.is_none() {
                return (events, page.upto, pages);
            }
        }
    }

    #[test]
    fn history_tail_starts_at_a_prompt_and_the_rest_follows_by_id() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "tail");
        let prompt = r#"{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"sessionId":"a","prompt":[]}}"#;
        for turn in 0..400 {
            store.append_event(&s.id, EventKind::FrameOut, prompt).unwrap();
            for i in 0..3 {
                store.append_event(&s.id, EventKind::Note, &format!("{turn}-{i} {}", "x".repeat(50))).unwrap();
            }
        }
        let keep = |_: &mut EventRecord| true;
        let all = store.events(&s.id, None, 10_000).unwrap();
        let (whole, cut) = store.history_tail(&s.id, usize::MAX, keep).unwrap();
        assert!(!cut);
        assert_eq!(whole.events, all);

        // More than one page back, but not all of it
        let (tail, cut) = store.history_tail(&s.id, 60_000, keep).unwrap();
        assert!(cut);
        assert_eq!(tail.events[0].payload, prompt);
        assert!(tail.events.len() > 500 && tail.events.len() < all.len());
        assert_eq!(tail.events, all[all.len() - tail.events.len()..]);
        assert_eq!(tail.upto, all.last().unwrap().id);

        // A dropped event still counts as read
        let next = store.append_event(&s.id, EventKind::Note, "next").unwrap();
        let last = store.append_event(&s.id, EventKind::Note, "dropped").unwrap();
        let since = store.history_since(&s.id, tail.upto, 100, |e| e.payload != "dropped").unwrap();
        assert_eq!(since.events.iter().map(|e| e.id).collect::<Vec<_>>(), [next]);
        assert_eq!(since.upto, last);
        assert!(store.history_since(&s.id, last, 100, keep).unwrap().events.is_empty());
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
    fn saved_transcript_reads_in_byte_bounded_chunks() {
        let store = Store::open_in_memory().unwrap();
        let s = new(&store, "chunked");
        let last = store.append_event(&s.id, EventKind::Note, "hello").unwrap();
        let pages = vec![
            r#"{"meta":1}"#.to_string(),
            format!(r#"[{{"kind":"agent","text":"{}"}}]"#, "a".repeat(80)),
            format!(r#"[{{"kind":"agent","text":"{}"}}]"#, "b".repeat(80)),
            format!(r#"[{{"kind":"agent","text":"{}"}}]"#, "c".repeat(80)),
        ];
        assert!(store.save_transcript_pages(&s.id, "v1", last, &pages).unwrap());

        let mut collected = Vec::new();
        let mut from = 0;
        let mut calls = 0;
        loop {
            // Budget smaller than two item pages so the read must span multiple chunks, yet even a single larger page advances
            let chunk = store.transcript_pages_chunk(&s.id, "v1", from, 100).unwrap().unwrap();
            calls += 1;
            collected.extend(chunk.pages);
            match chunk.next {
                Some(next) => from = next,
                None => break,
            }
        }
        assert!(calls >= 3);
        assert_eq!(collected, pages);
        assert_eq!(store.transcript_pages_chunk(&s.id, "v1", -1, 100).unwrap(), None);
        assert_eq!(store.transcript_pages_chunk(&s.id, "v1", pages.len() as i64, 100).unwrap(), None);
        assert_eq!(store.transcript_pages_chunk(&s.id, "v2", 0, 100).unwrap(), None);
    }

    #[test]
    fn coalesce_chunks_preserves_escapes_and_rejects_nonstandard_frames() {
        let mk = |id: i64, payload: &str| EventRecord { id, session_id: "s1".into(), ts: id, kind: EventKind::FrameIn, payload: payload.into() };
        let events = vec![
            // Escaped strings (tests Cow::Owned path) and omitted jsonrpc + null sessionId
            mk(
                1,
                r#"{"method":"session/update","params":{"sessionId":null,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"a\"b\n"}}}}"#,
            ),
            mk(2, r#"{"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"c\\d"}}}}"#),
            // Explicit jsonrpc: null must NOT be merged
            mk(
                3,
                r#"{"jsonrpc":null,"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"x"}}}}"#,
            ),
            mk(
                4,
                r#"{"jsonrpc":null,"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"y"}}}}"#,
            ),
            // Extra top-level key must NOT be merged
            mk(
                5,
                r#"{"jsonrpc":"2.0","extra":1,"method":"session/update","params":{"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"z"}}}}"#,
            ),
        ];
        let out = coalesce_chunks(events);
        assert_eq!(out.len(), 4);
        let merged: serde_json::Value = serde_json::from_str(&out[0].payload).unwrap();
        assert_eq!(merged["params"]["update"]["content"]["text"], "a\"b\nc\\d");
        assert!(merged.get("jsonrpc").is_none());
        assert!(merged["params"].get("sessionId").is_none());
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
