//! Storage for sessions and the event log (SQLite)
//!
//! A session is Plyfold's unit of record. It outlives the pane that displays it.
//! Rather than relying on each CLI's own history (session/load), all ACP traffic is recorded here.
//! A conversation adopted from the CLI is the exception: its history is the resend from session/load, copied out of that resend so it can be shown.

use std::path::Path;
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OpenFlags};

mod batcher;
mod comparison;
mod events;
mod history;
mod schema;
mod sessions;
mod tool_activity;
mod trust;
mod usage;
mod usage_archive;
mod workflow;

#[cfg(test)]
mod tests;

use batcher::EventBatcher;
pub use comparison::{CandidateChecks, CheckRecord, ComparisonFilter, ComparisonHistory, ComparisonOutcome, ComparisonRecord, ComparisonRun};
pub(crate) use events::row_to_event;
pub use events::{EventKind, EventRecord};
pub use history::{History, HistoryCursor, HistoryPage, TranscriptPageChunk};
pub use sessions::{NewSession, SessionRecord, SessionStatus};
pub use tool_activity::{ToolActivity, ToolTally};
pub use trust::Trusted;
pub(crate) use usage::usage_kind;
pub use usage::{ResultCursor, UsageEvent};
pub use workflow::{
    Access, AuditEntry, UltraFile, UltraFollowUp, UltraRun, UltraState, UltraTask, UltraTaskStatus, WorkflowAgent, WorkflowGovernance, WorkflowOption,
    WorkflowQuestion, WorkflowRecord, WorkflowStatus,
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
    #[error("{}", plyfold_i18n::tr!("ディレクトリを作成できません: {}", "Cannot create the directory: {}", "无法创建目录：{}", "No se puede crear el directorio: {}", "Não é possível criar o diretório: {}", "Impossible de créer le répertoire : {}", "{0} 디렉터리를 생성할 수 없습니다", "Невозможно создать каталог: {0}", .0))]
    Io(#[from] std::io::Error),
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

    /// Wait until all queued async events have been committed to SQLite.
    /// Fast-paths without synchronization when the queue is empty.
    pub fn flush(&self) {
        if let Some(batcher) = &self.batcher {
            batcher.flush();
        }
    }
}
