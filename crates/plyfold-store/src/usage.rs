//! Reading the events that usage totals and the daily limit are built from

use std::collections::HashSet;

use rusqlite::{Connection, params};

use crate::{EventKind, REPLAY_BEGIN, REPLAY_END, Store, StoreError, replay_mark, usage_archive};

const PROMPT_METHOD: &str = r#""method":"session/prompt""#;

/// `usage_kind` of a prompt copied into a fork. Not counted as usage
const FORK_PROMPT: &str = "fork_prompt";

/// Payload given to usage readers in place of a prompt: they only count prompts, and a prompt can hold
/// megabytes of images
pub(crate) const PROMPT_STUB: &str = r#"{"method":"session/prompt"}"#;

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

/// Where a running count of a session's turn results got to (see `Store::read_turn_results`)
#[derive(Debug, Default, Clone)]
pub struct ResultCursor {
    last_id: i64,
    /// Inside history that session/load resent, which is not usage
    replaying: bool,
}

impl Store {
    /// Hand `add` the payload of each turn result (`stopReason`) the session recorded at or after `since` and after
    /// the cursor, skipping replayed history as `usage_events` does, and move the cursor past them. A running total
    /// reads only what is new rather than the whole log each time
    pub fn read_turn_results(&self, session_id: &str, since: i64, cursor: &mut ResultCursor, mut add: impl FnMut(&str)) -> Result<(), StoreError> {
        self.flush();
        let conn = self.read_conn();
        let mut stmt = conn.prepare_cached(
            "SELECT id, ts, kind, payload FROM events
             WHERE session_id = ?1 AND id > ?2 AND usage_kind IS NOT NULL AND usage_kind IN ('stop', 'replay')
             ORDER BY id",
        )?;
        let mut rows = stmt.query(params![session_id, cursor.last_id])?;
        while let Some(row) = rows.next()? {
            let (id, ts): (i64, i64) = (row.get(0)?, row.get(1)?);
            let kind = EventKind::parse(row.get_ref(2)?.as_str().map_err(rusqlite::Error::from)?);
            let payload = row.get_ref(3)?.as_str().map_err(rusqlite::Error::from)?;
            match replay_mark(kind, payload) {
                Some(replaying) => cursor.replaying = replaying,
                None if !cursor.replaying && ts >= since => add(payload),
                None => {}
            }
            cursor.last_id = id;
        }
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
