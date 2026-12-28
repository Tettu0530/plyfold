//! The event log: everything sent and received, and Plyfold's notes, in order

use rusqlite::{OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::batcher::{PendingEvent, insert_event};
use crate::{Store, StoreError, now_ms};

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
    pub(crate) fn as_str(self) -> &'static str {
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
    pub(crate) fn parse(s: &str) -> Self {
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
pub(crate) fn row_to_event(r: &rusqlite::Row<'_>) -> rusqlite::Result<EventRecord> {
    Ok(EventRecord { id: r.get(0)?, session_id: r.get(1)?, ts: r.get(2)?, kind: EventKind::parse(r.get_ref(3)?.as_str()?), payload: r.get(4)? })
}

impl Store {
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

    /// Stream `(kind, payload)` of up to `limit` events after `after`, avoiding allocating rows that the caller skips
    pub fn visit_events_after(&self, session_id: &str, after: i64, limit: usize, mut visit: impl FnMut(EventKind, &str)) -> Result<(), StoreError> {
        self.flush();
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached("SELECT kind, payload FROM events WHERE session_id = ?1 AND id > ?2 ORDER BY id LIMIT ?3")?;
        let mut rows = stmt.query(params![session_id, after, limit as i64])?;
        while let Some(row) = rows.next()? {
            let kind = EventKind::parse(row.get_ref(0)?.as_str().map_err(rusqlite::Error::from)?);
            let payload = row.get_ref(1)?.as_str().map_err(rusqlite::Error::from)?;
            visit(kind, payload);
        }
        Ok(())
    }

    /// `events` without waiting for queued events; the caller has flushed
    pub(crate) fn events_flushed(&self, session_id: &str, after: Option<i64>, limit: usize) -> Result<Vec<EventRecord>, StoreError> {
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
