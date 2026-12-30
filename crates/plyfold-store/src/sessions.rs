//! Sessions: their records, and what is kept with each

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::batcher::insert_event;
use crate::{CONTEXT_RESET, EventKind, Store, StoreError, now_ms, usage_archive};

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
    /// The address of the pull request the person linked to it, in place of the one of its branch
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub linked_pr: Option<String>,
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

fn new_id() -> String {
    use std::hash::{BuildHasher, RandomState};
    let r = RandomState::new().hash_one(now_ms());
    format!("s{:x}{:08x}", now_ms(), r as u32)
}

/// The columns `row_to_session` reads, in its order
macro_rules! session_columns {
    () => {
        "id, title, profile, agent, repo_path, worktree_path, branch, base_ref, acp_session_id, status, created_at, updated_at, side_of, chat, trashed_at, port, run_group, reviewer, review, pinned_at, sort_rank, model, effort, delegate_of, base_branch, rewound_from, forked_from, linked_pr"
    };
}
const INSERT_SESSION_SQL: &str = concat!(
    "INSERT INTO sessions (",
    session_columns!(),
    ") VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28)"
);
const SELECT_SESSION_SQL: &str = concat!("SELECT ", session_columns!(), " FROM sessions WHERE id = ?1");
const LIST_SESSIONS_SQL: &str = concat!("SELECT ", session_columns!(), " FROM sessions ORDER BY updated_at DESC, id DESC");
const LIST_WORKTREE_SESSIONS_SQL: &str = concat!("SELECT ", session_columns!(), " FROM sessions WHERE worktree_path IS NOT NULL");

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
        linked_pr: r.get(27)?,
    })
}

impl Store {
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
            linked_pr: None,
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
            rec.forked_from,
            rec.linked_pr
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

    /// Sessions that have a worktree folder of their own
    pub fn list_worktree_sessions(&self) -> Result<Vec<SessionRecord>, StoreError> {
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(LIST_WORKTREE_SESSIONS_SQL)?;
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

    /// Link a pull request to the session by its address, or none. Leaves updated_at alone: it is no activity in the session
    pub fn set_linked_pr(&self, id: &str, url: Option<&str>) -> Result<(), StoreError> {
        self.update_session(id, "UPDATE sessions SET linked_pr = ?1 WHERE id = ?2", params![url, id])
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

    /// Whether a session this one delegated to is still busy (not idle, closed, failed or suspended), read by the
    /// index rather than by listing every session
    pub fn has_busy_delegate(&self, session_id: &str) -> Result<bool, StoreError> {
        let conn = self.read_conn();
        let mut stmt =
            conn.prepare_cached("SELECT EXISTS(SELECT 1 FROM sessions WHERE delegate_of = ?1 AND status NOT IN ('idle', 'closed', 'error', 'suspended'))")?;
        Ok(stmt.query_row([session_id], |r| r.get(0))?)
    }
}
