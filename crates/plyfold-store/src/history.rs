//! The session log as the window rebuilds its transcript from it, and the transcript it saves

use std::borrow::Cow;

use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::{EventKind, EventRecord, Store, StoreError, replay_mark};

/// A session's log as the window reads it, and the id of the latest event it covers (some of the latest may have
/// been dropped as not needed)
#[derive(Debug, Clone, Serialize)]
pub struct History {
    pub events: Vec<EventRecord>,
    pub upto: i64,
}

/// Where the next page of a log starts: after which event, and whether that is inside history an agent resent
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
pub struct HistoryCursor {
    pub after: i64,
    pub replaying: bool,
}

/// One part of a saved transcript, and the page index where the next part starts (None at the end)
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct TranscriptPageChunk {
    pub pages: Vec<String>,
    pub next: Option<i64>,
}

/// One part of a session's log, the id of the latest event read for it, and where the next part starts (None at the
/// end of the log)
#[derive(Debug, Clone, Serialize)]
pub struct HistoryPage {
    pub events: Vec<EventRecord>,
    pub upto: i64,
    pub next: Option<HistoryCursor>,
}

impl Store {
    /// The next part of the session's log as the window rebuilds its transcript from it: what follows `from` (the
    /// start when None), until about `budget` bytes are kept. A long session's log runs to hundreds of MB, too much
    /// for the window to hold at once. What the transcript has no use for is left out: history resent on reopen,
    /// command lists replaced by a later one of the same page, and the data of images and sounds
    pub fn history_page(&self, session_id: &str, from: Option<HistoryCursor>, budget: usize) -> Result<HistoryPage, StoreError> {
        const EVENTS: usize = 5000;
        self.flush();
        let HistoryCursor { after, mut replaying } = from.unwrap_or_default();
        let mut kept: Vec<Option<EventRecord>> = Vec::new();
        let mut last_list: Option<usize> = None;
        let (mut upto, mut size, mut read, mut more) = (after, 0, 0, false);
        {
            let conn = self.read_conn();
            let mut stmt = conn.prepare_cached("SELECT id, session_id, ts, kind, payload FROM events WHERE session_id = ?1 AND id > ?2 ORDER BY id")?;
            // Row by row, so a page of large events is never in memory whole
            for ev in stmt.query_map(params![session_id, after], crate::row_to_event)? {
                let mut ev = ev?;
                upto = ev.id;
                read += 1;
                if let Some(mark) = replay_mark(ev.kind, &ev.payload) {
                    replaying = mark;
                }
                if !(replaying && is_resent_update(&ev)) {
                    if is_command_list(&ev) {
                        if let Some(i) = last_list {
                            kept[i] = None;
                        }
                        last_list = Some(kept.len());
                    }
                    drop_media(&mut ev);
                    size += ev.payload.len();
                    kept.push(Some(ev));
                }
                if size >= budget || read >= EVENTS {
                    more = true;
                    break;
                }
            }
        }
        // Reader lock is released before coalescing chunks so concurrent store reads are not blocked.
        let next = more.then_some(HistoryCursor { after: upto, replaying });
        Ok(HistoryPage { events: coalesce_chunks(kept.into_iter().flatten().collect()), upto, next })
    }

    /// The end of the session's log, for a reader that should not get all of it (a phone): events are read back from
    /// the latest until `budget` bytes are kept, then cut at a prompt so the first turn is whole. `shrink` rewrites a
    /// payload before it counts, or drops the event. The flag says whether earlier events were left out
    pub fn history_tail(&self, session_id: &str, budget: usize, shrink: impl Fn(&mut EventRecord) -> bool) -> Result<(History, bool), StoreError> {
        self.flush();
        let mut kept: Vec<EventRecord> = Vec::new();
        let (mut upto, mut size, mut cut) = (0, 0, false);
        {
            let conn = self.read_conn();
            let mut stmt = conn.prepare_cached("SELECT id, session_id, ts, kind, payload FROM events WHERE session_id = ?1 ORDER BY id DESC")?;
            // Row by row, so earlier large events (such as images) are never loaded once the budget is full
            for ev in stmt.query_map([session_id], crate::row_to_event)? {
                let mut ev = ev?;
                upto = upto.max(ev.id);
                if !shrink(&mut ev) {
                    continue;
                }
                size += ev.payload.len();
                if size > budget && !kept.is_empty() {
                    cut = true;
                    break;
                }
                kept.push(ev);
            }
        }
        kept.reverse();
        if cut && let Some(first) = kept.iter().position(is_prompt) {
            kept.drain(..first);
        }
        Ok((History { events: coalesce_chunks(kept), upto }, cut))
    }

    /// The events after `after`, at most `limit` of them, shrunk as in `history_tail`. None when they come to more than
    /// `budget` bytes with their text chunks merged; a gap that large is not read to its end
    pub fn history_since_within(
        &self,
        session_id: &str,
        after: i64,
        limit: usize,
        budget: usize,
        shrink: impl Fn(&mut EventRecord) -> bool,
    ) -> Result<Option<History>, StoreError> {
        self.flush();
        let size_of = |events: &[EventRecord]| events.iter().map(|e| e.payload.len()).sum::<usize>();
        let mut kept: Vec<EventRecord> = Vec::new();
        // `unmerged`: the bytes added since the chunks were last merged
        let (mut upto, mut unmerged) = (after, 0usize);
        {
            let conn = self.read_conn();
            let mut stmt =
                conn.prepare_cached("SELECT id, session_id, ts, kind, payload FROM events WHERE session_id = ?1 AND id > ?2 ORDER BY id LIMIT ?3")?;
            for ev in stmt.query_map(params![session_id, after, limit as i64], crate::row_to_event)? {
                let mut ev = ev?;
                upto = ev.id;
                if !shrink(&mut ev) {
                    continue;
                }
                unmerged += ev.payload.len();
                kept.push(ev);
                if unmerged > budget {
                    kept = coalesce_chunks(kept);
                    if size_of(&kept) > budget {
                        return Ok(None);
                    }
                    unmerged = 0;
                }
            }
        }
        let events = coalesce_chunks(kept);
        Ok((size_of(&events) <= budget).then_some(History { events, upto }))
    }

    /// A saved transcript, when it was saved in this `format` and the log has not grown since. The pages in order:
    /// the first holds everything but the items, the rest hold the items
    pub fn transcript_pages(&self, session_id: &str, format: &str) -> Result<Option<Vec<String>>, StoreError> {
        Ok(self.transcript_pages_chunk(session_id, format, 0, usize::MAX)?.map(|chunk| chunk.pages))
    }

    /// The next part of a saved transcript starting at page `from_page`, up to about `budget` bytes (always at least
    /// one page). Checks page metadata before reading any `body` blobs so stale or wrong-format saves return cheaply
    pub fn transcript_pages_chunk(&self, session_id: &str, format: &str, from_page: i64, budget: usize) -> Result<Option<TranscriptPageChunk>, StoreError> {
        if from_page < 0 {
            return Ok(None);
        }
        let last = self.last_event_id(session_id)?;
        let conn = self.read_conn();
        let mut meta_stmt = conn.prepare_cached("SELECT page, format, upto FROM transcript_pages WHERE session_id = ?1 ORDER BY page")?;
        let mut expected_page = 0i64;
        let mut valid = true;
        let mut meta_rows = meta_stmt.query([session_id])?;
        while let Some(row) = meta_rows.next()? {
            let page: i64 = row.get(0)?;
            let fmt = row.get_ref(1)?.as_str().map_err(rusqlite::Error::from)?;
            let upto: i64 = row.get(2)?;
            if page != expected_page || fmt != format || upto != last {
                valid = false;
                break;
            }
            expected_page += 1;
        }
        drop(meta_rows);
        if !valid || expected_page == 0 || from_page >= expected_page {
            return Ok(None);
        }

        let mut body_stmt = conn.prepare_cached("SELECT page, body FROM transcript_pages WHERE session_id = ?1 AND page >= ?2 ORDER BY page")?;
        let mut pages = Vec::new();
        let mut size = 0usize;
        let mut last_page = from_page;
        let mut rows = body_stmt.query(params![session_id, from_page])?;
        while let Some(row) = rows.next()? {
            let page: i64 = row.get(0)?;
            let body: String = row.get(1)?;
            size += body.len();
            pages.push(body);
            last_page = page;
            if size >= budget {
                break;
            }
        }
        let next = (last_page + 1 < expected_page).then_some(last_page + 1);
        Ok(Some(TranscriptPageChunk { pages, next }))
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

/// Empty the data of the images and sounds in an event. The transcript never holds it (a prompt's image is read by
/// its event when shown), and it is most of a long log
fn drop_media(ev: &mut EventRecord) {
    const SMALL: usize = 4096;
    fn clear(v: &mut serde_json::Value) -> bool {
        match v {
            serde_json::Value::Array(a) => a.iter_mut().fold(false, |cut, v| clear(v) | cut),
            serde_json::Value::Object(o) => {
                let media = o.contains_key("mimeType") || o.contains_key("media_type");
                o.iter_mut().fold(false, |cut, (key, v)| match v {
                    serde_json::Value::String(s) if (media && key == "data") || key == "blob" => {
                        s.clear();
                        true
                    }
                    v => clear(v) | cut,
                })
            }
            _ => false,
        }
    }
    if ev.payload.len() <= SMALL || !(ev.payload.contains("\"data\"") || ev.payload.contains("\"blob\"")) {
        return;
    }
    let Ok(mut v) = serde_json::from_str::<serde_json::Value>(&ev.payload) else { return };
    if clear(&mut v) {
        ev.payload = v.to_string();
    }
}

/// Whether the event is a prompt sent to the agent
fn is_prompt(ev: &EventRecord) -> bool {
    matches!(ev.kind, EventKind::FrameOut | EventKind::ForkOut)
        && ev.payload.contains("\"session/prompt\"")
        && serde_json::from_str::<serde_json::Value>(&ev.payload).is_ok_and(|v| v["method"] == "session/prompt")
}

struct ParsedTextChunk<'a> {
    jsonrpc: Option<Cow<'a, str>>,
    acp_session_id: Option<Cow<'a, str>>,
    update_kind: &'static str,
    text: Cow<'a, str>,
}

/// Reject explicit `"jsonrpc": null` while allowing the field to be omitted, matching the prior Value check
fn deserialize_non_null_cow<'de, D>(de: D) -> Result<Option<Cow<'de, str>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Cow::<str>::deserialize(de).map(Some)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawChunkFrame<'a> {
    #[serde(default, borrow, deserialize_with = "deserialize_non_null_cow")]
    jsonrpc: Option<Cow<'a, str>>,
    #[serde(borrow)]
    method: Cow<'a, str>,
    #[serde(borrow)]
    params: RawChunkParams<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawChunkParams<'a> {
    #[serde(default, borrow, rename = "sessionId")]
    session_id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    update: RawChunkUpdate<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawChunkUpdate<'a> {
    #[serde(borrow, rename = "sessionUpdate")]
    session_update: Cow<'a, str>,
    #[serde(borrow)]
    content: RawChunkContent<'a>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawChunkContent<'a> {
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(borrow)]
    text: Cow<'a, str>,
}

fn parse_coalesceable_chunk(ev: &EventRecord) -> Option<ParsedTextChunk<'_>> {
    if !matches!(ev.kind, EventKind::FrameIn | EventKind::ForkIn) {
        return None;
    }
    if !ev.payload.contains("\"agent_message_chunk\"") && !ev.payload.contains("\"agent_thought_chunk\"") {
        return None;
    }
    let frame: RawChunkFrame<'_> = serde_json::from_str(&ev.payload).ok()?;
    if frame.method != "session/update" || frame.params.update.content.kind != "text" {
        return None;
    }
    let update_kind = match frame.params.update.session_update.as_ref() {
        "agent_message_chunk" => "agent_message_chunk",
        "agent_thought_chunk" => "agent_thought_chunk",
        _ => return None,
    };
    Some(ParsedTextChunk { jsonrpc: frame.jsonrpc, acp_session_id: frame.params.session_id, update_kind, text: frame.params.update.content.text })
}

struct PendingChunkRun {
    record: EventRecord,
    jsonrpc: Option<String>,
    acp_session_id: Option<String>,
    update_kind: &'static str,
    text: String,
    count: usize,
}

#[derive(Serialize)]
struct MergedChunkFrame<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    jsonrpc: Option<&'a str>,
    method: &'static str,
    params: MergedChunkParams<'a>,
}

#[derive(Serialize)]
struct MergedChunkParams<'a> {
    #[serde(rename = "sessionId", skip_serializing_if = "Option::is_none")]
    session_id: Option<&'a str>,
    update: MergedChunkUpdate<'a>,
}

#[derive(Serialize)]
struct MergedChunkUpdate<'a> {
    #[serde(rename = "sessionUpdate")]
    session_update: &'static str,
    content: MergedChunkContent<'a>,
}

#[derive(Serialize)]
struct MergedChunkContent<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    text: &'a str,
}

impl PendingChunkRun {
    fn into_event(mut self) -> EventRecord {
        if self.count <= 1 {
            return self.record;
        }
        let frame = MergedChunkFrame {
            jsonrpc: self.jsonrpc.as_deref(),
            method: "session/update",
            params: MergedChunkParams {
                session_id: self.acp_session_id.as_deref(),
                update: MergedChunkUpdate { session_update: self.update_kind, content: MergedChunkContent { kind: "text", text: &self.text } },
            },
        };
        if let Ok(serialized) = serde_json::to_string(&frame) {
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
                && run.acp_session_id.as_deref() == chunk.acp_session_id.as_deref()
                && run.update_kind == chunk.update_kind
                && run.jsonrpc.as_deref() == chunk.jsonrpc.as_deref()
            {
                run.text.push_str(&chunk.text);
                run.count += 1;
                continue;
            }
            if let Some(prev) = pending.take() {
                out.push(prev.into_event());
            }
            let jsonrpc = chunk.jsonrpc.map(Cow::into_owned);
            let acp_session_id = chunk.acp_session_id.map(Cow::into_owned);
            let update_kind = chunk.update_kind;
            let text = chunk.text.into_owned();
            pending = Some(PendingChunkRun { record: ev, jsonrpc, acp_session_id, update_kind, text, count: 1 });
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

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use crate::{EventKind, NewSession, Store};

    #[test]
    fn history_tail_and_since_within_stop_streaming_once_budget_is_full() {
        let store = Store::open_in_memory().unwrap();
        let s = store.create_session(NewSession { title: "s".into(), profile: "p".into(), agent: "a".into(), ..Default::default() }).unwrap();
        let payload = "x".repeat(100);
        for _ in 0..50 {
            store.append_event(&s.id, EventKind::Note, &payload).unwrap();
        }

        let seen = Cell::new(0usize);
        let (tail, cut) = store
            .history_tail(&s.id, 350, |_| {
                seen.set(seen.get() + 1);
                true
            })
            .unwrap();
        assert!(cut);
        assert_eq!(tail.events.len(), 3);
        // Stopped immediately on the 4th event that exceeded 350 bytes instead of reading all 50
        assert_eq!(seen.get(), 4);

        let seen_since = Cell::new(0usize);
        let over = store
            .history_since_within(&s.id, 0, 50, 350, |_| {
                seen_since.set(seen_since.get() + 1);
                true
            })
            .unwrap();
        assert!(over.is_none());
        assert_eq!(seen_since.get(), 4);

        let fits = store.history_since_within(&s.id, 47, 50, 350, |_| true).unwrap().unwrap();
        assert_eq!(fits.events.len(), 3);
        assert_eq!(fits.upto, 50);
    }

    #[test]
    fn a_long_answer_missed_in_small_pieces_fits_as_the_text_it_is() {
        let store = Store::open_in_memory().unwrap();
        let s = store.create_session(NewSession { title: "s".into(), profile: "p".into(), agent: "a".into(), ..Default::default() }).unwrap();
        let chunk = r#"{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"x","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"word "}}}}"#;
        for _ in 0..1000 {
            store.append_event(&s.id, EventKind::FrameIn, chunk).unwrap();
        }
        let since = store.history_since_within(&s.id, 0, 5000, 10_000, |_| true).unwrap().expect("5 KB of text");
        assert_eq!((since.events.len(), since.upto), (1, 1000));
        assert!(since.events[0].payload.contains(&"word ".repeat(1000)));
        assert!(store.history_since_within(&s.id, 0, 5000, 4_000, |_| true).unwrap().is_none());
    }

    #[test]
    fn visit_events_after_streams_rows_in_order() {
        let store = Store::open_in_memory().unwrap();
        let s = store.create_session(NewSession { title: "s".into(), profile: "p".into(), agent: "a".into(), ..Default::default() }).unwrap();
        let first = store.append_event(&s.id, EventKind::FrameOut, "p1").unwrap();
        store.append_event(&s.id, EventKind::FrameIn, "c1").unwrap();
        store.append_event(&s.id, EventKind::FrameIn, "c2").unwrap();
        let mut got = Vec::new();
        store.visit_events_after(&s.id, first, 10, |k, p| got.push((k, p.to_string()))).unwrap();
        assert_eq!(got, vec![(EventKind::FrameIn, "c1".into()), (EventKind::FrameIn, "c2".into())]);
    }
}
