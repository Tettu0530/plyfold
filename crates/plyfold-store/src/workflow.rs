//! Workflow runs: the program, the sessions it started, and the limits it runs under

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::{Store, StoreError, now_ms};

/// Where a workflow run is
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

/// A workflow run: a program an agent wrote, the sessions it started and what it returned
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
    /// An Ultra Workflow: an orchestrator session plans and runs the work instead of a script
    #[serde(default)]
    pub ultra: Option<UltraState>,
}

/// What an Ultra Workflow keeps besides a workflow's record: the goal, its orchestrator session and the plan
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct UltraState {
    /// What the person (or the asking agent) wants done
    pub goal: String,
    /// Files the person attached to it
    pub files: Vec<UltraFile>,
    /// The profile the orchestrator runs on
    pub orchestrator_profile: String,
    /// The orchestrator's session, once it started
    pub orchestrator: Option<String>,
    /// The plan as the orchestrator last set it, with each task's state
    pub tasks: Vec<UltraTask>,
    /// When the wall-clock limit passes (ms since the epoch)
    pub deadline_at: Option<i64>,
    /// Times Plyfold sent the orchestrator a prompt of its own: after a failed turn, when a task finished while it
    /// was idle, and to continue or finish when nothing was running
    pub restarts: u32,
    pub wakes: u32,
    pub nudges: u32,
    /// Times the person carried it on after it had ended, oldest first
    pub follow_ups: Vec<UltraFollowUp>,
}

/// An Ultra Workflow as one row of the list of sessions
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct UltraRun {
    pub id: String,
    pub session_id: String,
    pub title: String,
    pub status: WorkflowStatus,
    /// It has a question for the person
    pub asks: bool,
    pub created_at: i64,
    pub finished_at: Option<i64>,
    /// Tasks settled (done or skipped), of those in the plan
    pub done: usize,
    pub total: usize,
    /// Its session was started for it: nothing had been said there before
    pub own: bool,
}

/// A file the person attached to an Ultra Workflow; Plyfold keeps a copy under this name, which no other of its files has
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct UltraFile {
    pub name: String,
    pub bytes: u64,
}

/// The person carried an Ultra Workflow on after it had ended: what they asked for, and what it had come to by then
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct UltraFollowUp {
    /// Empty: to go on from where it stopped
    pub prompt: String,
    /// Files the person attached to it
    pub files: Vec<UltraFile>,
    pub at: i64,
    /// How it had ended ("done", "failed" or "stopped"), and with what
    pub before: String,
    pub summary: Option<String>,
    pub branches: Vec<String>,
    pub error: Option<String>,
    /// Sessions and tokens used by then: the limits count from here
    pub sessions_before: u32,
    pub tokens_before: u64,
}

/// Where a task of an Ultra Workflow's plan is
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UltraTaskStatus {
    /// In the plan, not started
    #[default]
    Planned,
    /// Its session is working or waits for a free place
    Running,
    /// Its session's turn ended; the orchestrator has not judged it yet
    Ended,
    /// The orchestrator called it done
    Done,
    /// The orchestrator chose not to do it
    Skipped,
}

/// One task of an Ultra Workflow's plan
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct UltraTask {
    pub id: String,
    pub title: String,
    pub detail: String,
    /// Tasks that must be done before this one starts
    pub depends_on: Vec<String>,
    /// What the plan proposes for it; task_start may name others within the limits
    pub profile: Option<String>,
    pub access: Option<Access>,
    pub workspace: Option<String>,
    pub status: UltraTaskStatus,
    /// The session working on it (the latest, when it was started again)
    pub session: Option<String>,
    /// How its latest run ended: "done", "failed" or "stopped"
    pub outcome: Option<String>,
    pub error: Option<String>,
    /// The typed result of its latest run, when the start asked for a schema
    pub data: Option<serde_json::Value>,
    /// Its session's branch and what its work changed (files, added, removed lines), as of its latest run
    pub branch: Option<String>,
    pub changes: Option<serde_json::Value>,
    /// The orchestrator's note from task_done
    pub note: Option<String>,
    /// Ended, and not yet returned by task_wait
    pub unreported: bool,
    /// Times it was started or replied to
    pub runs: u32,
}

impl UltraTaskStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Planned => "planned",
            Self::Running => "running",
            Self::Ended => "ended",
            Self::Done => "done",
            Self::Skipped => "skipped",
        }
    }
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

/// What a workflow's or delegated session may do without asking, as a sandbox level. Plyfold answers their tool
/// requests by it; nothing outside it reaches the person. The edit tools stay inside the worktree at every level but the
/// last, which only the person can choose (see `agents_may_ask`).
/// The old names (read, edit, commands) are still read, from records saved before the rename and from older agents
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Access {
    /// Read and search files
    #[serde(alias = "read")]
    ReadOnly,
    /// Also edit files inside the session's worktree
    #[serde(alias = "edit")]
    WorkspaceWrite,
    /// Also run commands: the session works on its own
    #[default]
    #[serde(alias = "commands")]
    FullAccess,
    /// Everything, edits outside the worktree included
    Unrestricted,
}

impl Access {
    pub fn as_str(self) -> &'static str {
        match self {
            Access::ReadOnly => "read_only",
            Access::WorkspaceWrite => "workspace_write",
            Access::FullAccess => "full_access",
            Access::Unrestricted => "unrestricted",
        }
    }

    fn rank(self) -> u8 {
        match self {
            Access::ReadOnly => 0,
            Access::WorkspaceWrite => 1,
            Access::FullAccess => 2,
            Access::Unrestricted => 3,
        }
    }

    /// Commands and other tools run without asking
    pub fn runs_commands(self) -> bool {
        self.rank() >= Access::FullAccess.rank()
    }

    /// Whether an agent may ask for this level; the one above is the person's to choose
    pub fn agents_may_ask(self) -> bool {
        self != Access::Unrestricted
    }

    /// This level, or `ceiling` when this one allows more
    pub fn at_most(self, ceiling: Access) -> Access {
        if self.rank() > ceiling.rank() { ceiling } else { self }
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
    /// Times Plyfold asked it again because its answer did not match the schema the program gave
    #[serde(default)]
    pub reasks: u32,
    /// Times Plyfold told it to continue after a turn that failed (`retries`)
    #[serde(default)]
    pub retries: u32,
}

impl WorkflowAgent {
    pub fn queued(&self) -> bool {
        self.session.starts_with("pending:")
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

const WORKFLOW_COLUMNS: &str = "SELECT id, session_id, title, script, inputs, profile, concurrency, status, phase, log, sessions, result, error, created_at, finished_at, governance, audit, tokens, question, state, ultra FROM workflows";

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
        // Limits that cannot be read are not taken for "no limits"
        governance: serde_json::from_str(&json(15)?).unwrap_or_else(|_| WorkflowGovernance { access: Access::ReadOnly, ..Default::default() }),
        audit: serde_json::from_str(&json(16)?).unwrap_or_default(),
        tokens: r.get::<_, i64>(17)?.max(0) as u64,
        question: r.get::<_, Option<String>>(18)?.and_then(|s| serde_json::from_str(&s).ok()),
        state: serde_json::from_str(&json(19)?).unwrap_or_default(),
        ultra: r.get::<_, Option<String>>(20)?.and_then(|s| serde_json::from_str(&s).ok()),
    })
}

impl Store {
    pub fn insert_workflow(&self, w: &WorkflowRecord) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        conn.prepare_cached(
            "INSERT INTO workflows (id, session_id, title, script, inputs, profile, concurrency, status, phase, log, sessions, result, error, created_at, finished_at, governance, audit, tokens, question, state, ultra) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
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
            serde_json::Value::Object(w.state.clone()).to_string(),
            w.ultra.as_ref().map(|u| serde_json::to_string(u).unwrap_or_default())
        ])?;
        Ok(())
    }

    /// Save what changes while a workflow runs
    pub fn update_workflow(&self, w: &WorkflowRecord) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn
            .prepare_cached(
                "UPDATE workflows SET status = ?2, phase = ?3, log = ?4, sessions = ?5, result = ?6, error = ?7, finished_at = ?8, governance = ?9, audit = ?10, tokens = ?11, question = ?12, state = ?13, ultra = ?14 WHERE id = ?1",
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
                serde_json::to_string(&w.state).unwrap_or_else(|_| "{}".into()),
                w.ultra.as_ref().map(|u| serde_json::to_string(u).unwrap_or_default())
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

    /// Move a workflow from one status to another; false when it was no longer in `from` (someone else moved it)
    pub fn transition_workflow(&self, id: &str, from: WorkflowStatus, to: WorkflowStatus) -> Result<bool, StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.prepare_cached("UPDATE workflows SET status = ?3 WHERE id = ?1 AND status = ?2")?.execute(params![id, from.as_str(), to.as_str()])?;
        Ok(n == 1)
    }

    /// Every Ultra Workflow, oldest first, as the list of sessions shows it
    pub fn ultra_runs(&self) -> Result<Vec<UltraRun>, StoreError> {
        #[derive(Default, Deserialize)]
        struct TaskStatusOnly {
            #[serde(default)]
            status: UltraTaskStatus,
        }
        #[derive(Default, Deserialize)]
        struct UltraTaskCounts {
            #[serde(default)]
            tasks: Vec<TaskStatusOnly>,
        }

        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, session_id, title, status, question IS NOT NULL, created_at, finished_at, ultra,
                    NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = w.session_id AND e.usage_kind = 'prompt' AND e.ts < w.created_at)
             FROM workflows w WHERE ultra IS NOT NULL ORDER BY created_at, id",
        )?;
        let runs = stmt.query_map([], |r| {
            let tasks = serde_json::from_str::<UltraTaskCounts>(&r.get::<_, String>(7)?).unwrap_or_default().tasks;
            Ok(UltraRun {
                id: r.get(0)?,
                session_id: r.get(1)?,
                title: r.get(2)?,
                status: WorkflowStatus::parse(&r.get::<_, String>(3)?),
                asks: r.get(4)?,
                created_at: r.get(5)?,
                finished_at: r.get(6)?,
                done: tasks.iter().filter(|t| matches!(t.status, UltraTaskStatus::Done | UltraTaskStatus::Skipped)).count(),
                total: tasks.len(),
                own: r.get(8)?,
            })
        })?;
        Ok(runs.collect::<Result<Vec<_>, _>>()?)
    }

    /// Sessions that exist solely for an Ultra Workflow (nothing was prompted before the workflow was created),
    /// read without parsing any `ultra` JSON
    pub fn ultra_own_sessions(&self) -> Result<std::collections::HashSet<String>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT DISTINCT w.session_id
             FROM workflows w
             WHERE w.ultra IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = w.session_id AND e.usage_kind = 'prompt' AND e.ts < w.created_at)",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn rename_workflow(&self, id: &str, title: &str) -> Result<(), StoreError> {
        let conn = self.conn.lock().unwrap();
        let n = conn.prepare_cached("UPDATE workflows SET title = ?2 WHERE id = ?1")?.execute(params![id, title])?;
        if n == 0 { Err(StoreError::NotFound(id.to_string())) } else { Ok(()) }
    }

    /// Workflows a session asked for, oldest first
    pub fn workflows_of(&self, session_id: &str) -> Result<Vec<WorkflowRecord>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(&format!("{WORKFLOW_COLUMNS} WHERE session_id = ?1 ORDER BY created_at, id"))?;
        Ok(stmt.query_map([session_id], workflow_row)?.collect::<Result<Vec<_>, _>>()?)
    }

    /// Up to `limit` most recent workflows a session asked for, oldest first
    pub fn recent_workflows_of(&self, session_id: &str, limit: usize) -> Result<Vec<WorkflowRecord>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(&format!("{WORKFLOW_COLUMNS} WHERE session_id = ?1 ORDER BY created_at DESC, id DESC LIMIT ?2"))?;
        let mut rows = stmt.query_map(params![session_id, limit as i64], workflow_row)?.collect::<Result<Vec<_>, _>>()?;
        rows.reverse();
        Ok(rows)
    }

    /// Workflows of any session waiting to be allowed or running, oldest first
    pub fn unfinished_workflows(&self) -> Result<Vec<WorkflowRecord>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(&format!("{WORKFLOW_COLUMNS} WHERE status IN ('pending', 'running') ORDER BY created_at, id"))?;
        Ok(stmt.query_map([], workflow_row)?.collect::<Result<Vec<_>, _>>()?)
    }

    /// Workflows waiting for the person to allow them or answer a question, oldest first
    pub fn asking_workflows(&self) -> Result<Vec<WorkflowRecord>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn
            .prepare_cached(&format!("{WORKFLOW_COLUMNS} WHERE status = 'pending' OR (status = 'running' AND question IS NOT NULL) ORDER BY created_at, id"))?;
        Ok(stmt.query_map([], workflow_row)?.collect::<Result<Vec<_>, _>>()?)
    }

    /// Whether the session has a workflow waiting to be allowed or running, read by the index without loading any
    pub fn has_unfinished_workflow(&self, session_id: &str) -> Result<bool, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM workflows WHERE session_id = ?1 AND status IN ('pending', 'running'))")?;
        Ok(stmt.query_row([session_id], |r| r.get(0))?)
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
}

#[cfg(test)]
mod tests {
    use super::Access;

    #[test]
    fn access_reads_its_old_names_and_writes_the_sandbox_ones() {
        for (old, new, access) in
            [("read", "read_only", Access::ReadOnly), ("edit", "workspace_write", Access::WorkspaceWrite), ("commands", "full_access", Access::FullAccess)]
        {
            assert_eq!(serde_json::from_value::<Access>(serde_json::json!(old)).unwrap(), access);
            assert_eq!(serde_json::from_value::<Access>(serde_json::json!(new)).unwrap(), access);
            assert_eq!(serde_json::to_value(access).unwrap(), serde_json::json!(new));
            assert_eq!(access.as_str(), new);
        }
        assert_eq!(serde_json::from_value::<Access>(serde_json::json!("unrestricted")).unwrap(), Access::Unrestricted);
        assert_eq!(serde_json::to_value(Access::Unrestricted).unwrap(), serde_json::json!(Access::Unrestricted.as_str()));
        assert_eq!(Access::default(), Access::FullAccess);
    }

    #[test]
    fn access_is_held_to_a_ceiling() {
        assert_eq!(Access::FullAccess.at_most(Access::ReadOnly), Access::ReadOnly);
        assert_eq!(Access::WorkspaceWrite.at_most(Access::FullAccess), Access::WorkspaceWrite);
        assert_eq!(Access::ReadOnly.at_most(Access::WorkspaceWrite), Access::ReadOnly);
        assert_eq!(Access::FullAccess.at_most(Access::WorkspaceWrite), Access::WorkspaceWrite);
        assert_eq!(Access::Unrestricted.at_most(Access::FullAccess), Access::FullAccess);
        assert_eq!(Access::FullAccess.at_most(Access::Unrestricted), Access::FullAccess);
    }

    #[test]
    fn ultra_and_asking_queries_use_partial_indexes_and_return_expected_rows() {
        use super::*;
        use crate::{EventKind, NewSession, Store};

        let store = Store::open_in_memory().unwrap();
        let s_own = store.create_session(NewSession { title: "own".into(), profile: "p".into(), agent: "a".into(), ..Default::default() }).unwrap();
        let s_chat = store.create_session(NewSession { title: "chat".into(), profile: "p".into(), agent: "a".into(), ..Default::default() }).unwrap();
        store.append_event(&s_chat.id, EventKind::FrameOut, r#"{"jsonrpc":"2.0","id":1,"method":"session/prompt","params":{"prompt":[]}}"#).unwrap();

        let make =
            |id: &str, sid: &str, status: WorkflowStatus, question: Option<WorkflowQuestion>, ultra: Option<UltraState>, created_at: i64| WorkflowRecord {
                id: id.into(),
                session_id: sid.into(),
                title: id.into(),
                script: String::new(),
                inputs: serde_json::Value::Null,
                profile: None,
                concurrency: 2,
                status,
                phase: None,
                log: Vec::new(),
                agents: Vec::new(),
                result: None,
                error: None,
                created_at,
                finished_at: None,
                governance: WorkflowGovernance::default(),
                audit: Vec::new(),
                tokens: 0,
                question,
                state: Default::default(),
                ultra,
            };
        let now = now_ms() + 10_000;
        let ultra = |done: usize, total: usize| {
            Some(UltraState {
                goal: "g".into(),
                orchestrator_profile: "p".into(),
                tasks: (0..total)
                    .map(|i| UltraTask {
                        id: format!("t{i}"),
                        status: if i < done { UltraTaskStatus::Done } else { UltraTaskStatus::Planned },
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            })
        };
        store.insert_workflow(&make("w_own", &s_own.id, WorkflowStatus::Running, None, ultra(2, 5), now)).unwrap();
        store
            .insert_workflow(&make(
                "w_ask",
                &s_chat.id,
                WorkflowStatus::Running,
                Some(WorkflowQuestion { question: "pick?".into(), ..Default::default() }),
                ultra(1, 3),
                now + 1,
            ))
            .unwrap();
        store.insert_workflow(&make("w_pend", &s_chat.id, WorkflowStatus::Pending, None, None, now + 2)).unwrap();
        store.insert_workflow(&make("w_done", &s_chat.id, WorkflowStatus::Done, None, None, now + 3)).unwrap();

        let runs = store.ultra_runs().unwrap();
        assert_eq!(runs.len(), 2);
        assert_eq!((runs[0].id.as_str(), runs[0].done, runs[0].total, runs[0].own), ("w_own", 2, 5, true));
        assert_eq!((runs[1].id.as_str(), runs[1].done, runs[1].total, runs[1].own), ("w_ask", 1, 3, false));

        let own = store.ultra_own_sessions().unwrap();
        assert!(own.contains(&s_own.id) && !own.contains(&s_chat.id));

        let asking: Vec<String> = store.asking_workflows().unwrap().into_iter().map(|w| w.id).collect();
        assert_eq!(asking, vec!["w_ask", "w_pend"]);

        let recent: Vec<String> = store.recent_workflows_of(&s_chat.id, 2).unwrap().into_iter().map(|w| w.id).collect();
        assert_eq!(recent, vec!["w_pend", "w_done"]);

        // Verify SQLite uses the partial indexes for all three queries
        let plan = |sql: &str| -> String {
            let conn = store.read_conn();
            let mut stmt = conn.prepare(&format!("EXPLAIN QUERY PLAN {sql}")).unwrap();
            stmt.query_map([], |r| r.get::<_, String>(3)).unwrap().map(|r| r.unwrap()).collect::<Vec<_>>().join(" | ")
        };
        let ultra_plan = plan(
            "SELECT id, session_id, title, status, question IS NOT NULL, created_at, finished_at, ultra,
                    NOT EXISTS (SELECT 1 FROM events e WHERE e.session_id = w.session_id AND e.usage_kind = 'prompt' AND e.ts < w.created_at)
             FROM workflows w WHERE ultra IS NOT NULL ORDER BY created_at, id",
        );
        assert!(ultra_plan.contains("workflows_ultra"), "{ultra_plan}");
        assert!(ultra_plan.contains("events_prompt_by_session"), "{ultra_plan}");
        let asking_plan = plan("SELECT id FROM workflows WHERE status = 'pending' OR (status = 'running' AND question IS NOT NULL) ORDER BY created_at, id");
        assert!(asking_plan.contains("workflows_asking"), "{asking_plan}");
    }
}
