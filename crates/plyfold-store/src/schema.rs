//! The database schema, and the migrations that bring older databases up to it

use std::collections::HashSet;

use rusqlite::{Connection, params};

use crate::{REPLAY_BEGIN, REPLAY_END};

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
    state TEXT NOT NULL DEFAULT '{}',
    ultra TEXT
);
CREATE INDEX IF NOT EXISTS workflows_by_session ON workflows(session_id, created_at);
CREATE TABLE IF NOT EXISTS trusted_repos (
    path TEXT PRIMARY KEY,
    trusted_at INTEGER NOT NULL,
    unresolved INTEGER NOT NULL DEFAULT 0,
    git_dir TEXT
);
";

const EXTRA_INDEXES: &str = "
CREATE INDEX IF NOT EXISTS events_usage_idx ON events(session_id, id) WHERE usage_kind IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_prompt_by_session ON events(session_id, ts) WHERE usage_kind = 'prompt';
CREATE INDEX IF NOT EXISTS sessions_by_updated ON sessions(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS sessions_by_side_of ON sessions(side_of) WHERE side_of IS NOT NULL;
CREATE INDEX IF NOT EXISTS sessions_by_delegate_of ON sessions(delegate_of) WHERE delegate_of IS NOT NULL;
CREATE INDEX IF NOT EXISTS deleted_usage_by_deleted_at ON deleted_usage(deleted_at);
CREATE INDEX IF NOT EXISTS comparisons_by_recorded ON comparisons(recorded_at DESC, run_group);
CREATE INDEX IF NOT EXISTS comparisons_by_repo ON comparisons(repo_path, recorded_at DESC, run_group);
CREATE INDEX IF NOT EXISTS workflows_unfinished ON workflows(created_at, id) WHERE status IN ('pending', 'running');
CREATE INDEX IF NOT EXISTS workflows_ultra ON workflows(created_at, id) WHERE ultra IS NOT NULL;
CREATE INDEX IF NOT EXISTS workflows_asking ON workflows(created_at, id) WHERE status = 'pending' OR (status = 'running' AND question IS NOT NULL);
";

/// Create what is missing and bring an older database up to date. Safe to run on every open
pub(crate) fn migrate(conn: &Connection) -> rusqlite::Result<()> {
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
        ("base_branch", "ALTER TABLE sessions ADD COLUMN base_branch TEXT"),
        ("rewound_from", "ALTER TABLE sessions ADD COLUMN rewound_from TEXT; ALTER TABLE sessions ADD COLUMN rewind_context TEXT"),
        ("forked_from", "ALTER TABLE sessions ADD COLUMN forked_from TEXT"),
        ("context_from", "ALTER TABLE sessions ADD COLUMN context_from INTEGER"),
        ("linked_pr", "ALTER TABLE sessions ADD COLUMN linked_pr TEXT"),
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
        ("ultra", "ALTER TABLE workflows ADD COLUMN ultra TEXT"),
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
    // Version 3: repositories are trusted before git runs in them. The ones sessions already worked in are
    if version < 3 {
        conn.execute(
            "INSERT OR IGNORE INTO trusted_repos (path, trusted_at, unresolved)
                 SELECT DISTINCT repo_path, ?1, 1 FROM sessions WHERE chat = 0 AND repo_path IS NOT NULL",
            params![crate::now_ms()],
        )?;
        conn.pragma_update(None, "user_version", 3)?;
    }
    if !cols_of("trusted_repos")?.contains("git_dir") {
        conn.execute_batch("ALTER TABLE trusted_repos ADD COLUMN git_dir TEXT")?;
    }
    let comparison_cols = cols_of("comparisons")?;
    if !comparison_cols.contains("taken_reason") {
        conn.execute_batch("ALTER TABLE comparisons ADD COLUMN taken_reason TEXT")?;
    }
    conn.execute_batch(EXTRA_INDEXES)?;
    Ok(())
}
