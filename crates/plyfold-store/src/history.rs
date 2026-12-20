//! The session log as the window rebuilds its transcript from it, and the transcript it saves

use rusqlite::params;
use serde::Serialize;

use crate::{EventKind, EventRecord, Store, StoreError, replay_mark};

/// A session's log as the window reads it, and the id of the latest event it covers (some of the latest may have
/// been dropped as not needed)
#[derive(Debug, Clone, Serialize)]
pub struct History {
    pub events: Vec<EventRecord>,
    pub upto: i64,
}

impl Store {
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
pub(crate) fn is_resent_update(ev: &EventRecord) -> bool {
    ev.kind == EventKind::FrameIn
        && ev.payload.contains("\"session/update\"")
        && !ev.payload.contains("available_commands_update")
        && serde_json::from_str::<serde_json::Value>(&ev.payload).is_ok_and(|v| v.get("id").is_none() && v["method"] == "session/update")
}

/// Whether the event is an agent's slash-command list (`available_commands_update`). Agents resend the whole list
/// (often 50 KB or more) every few turns, and only the latest matters.
pub(crate) fn is_command_list(ev: &EventRecord) -> bool {
    if !matches!(ev.kind, EventKind::FrameIn | EventKind::ForkIn) || !ev.payload.contains("available_commands_update") {
        return false;
    }
    serde_json::from_str::<serde_json::Value>(&ev.payload).is_ok_and(|v| v["params"]["update"]["sessionUpdate"] == "available_commands_update")
}

/// Merge consecutive streaming text and thought chunks (`agent_message_chunk` / `agent_thought_chunk`) of the same
/// stream into one update, so opening a session sends far fewer events to the window without changing the transcript
pub(crate) fn coalesce_chunks(events: Vec<EventRecord>) -> Vec<EventRecord> {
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
