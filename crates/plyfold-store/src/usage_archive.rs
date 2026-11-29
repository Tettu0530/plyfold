//! Keep recent numeric usage for budget checks after a session's conversation is deleted.

use std::collections::HashMap;

use rusqlite::{Connection, params};
use serde_json::{Value, json};

use crate::{EventKind, REPLAY_BEGIN, REPLAY_END, UsageEvent, now_ms, replay_mark};

// Covers a local calendar day, including daylight saving changes.
const RETENTION_MS: i64 = 48 * 60 * 60 * 1000;

pub(super) fn prune(conn: &Connection, now: i64) -> rusqlite::Result<()> {
    conn.execute("DELETE FROM deleted_usage WHERE deleted_at < ?1", [now - RETENTION_MS])?;
    Ok(())
}

pub(super) fn archive(conn: &Connection, session: &str, now: i64) -> rusqlite::Result<()> {
    let cutoff = now - RETENTION_MS;
    let mut stmt = conn.prepare(
        "SELECT e.id, COALESCE(e.profile, s.profile), s.agent, e.ts, e.kind, e.payload
         FROM events e JOIN sessions s ON s.id = e.session_id
         WHERE e.session_id = ?1 AND (
           (e.kind = 'frame_in' AND (e.payload LIKE '%\"usage_update\"%' OR (e.ts >= ?2 AND e.payload LIKE '%\"stopReason\"%')))
           OR (e.kind = 'note' AND e.payload IN (?3, ?4)) OR (e.kind = 'status' AND e.payload = 'starting'))
         ORDER BY e.id",
    )?;
    let rows = stmt.query_map(params![session, cutoff, REPLAY_BEGIN, REPLAY_END], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
            row.get::<_, i64>(3)?,
            EventKind::parse(&row.get::<_, String>(4)?),
            row.get::<_, String>(5)?,
        ))
    })?;
    let mut recent = Vec::new();
    let mut baselines = HashMap::new();
    let mut replaying = false;
    for row in rows {
        let (id, profile, agent, ts, kind, payload) = row?;
        if let Some(mark) = replay_mark(kind, &payload) {
            replaying = mark;
            continue;
        }
        if replaying {
            continue;
        }
        let Some((usage, currency)) = numeric_usage(&payload) else { continue };
        let record = (id, profile, agent, ts, usage);
        if ts >= cutoff {
            recent.push(record);
        } else if let Some(currency) = currency {
            baselines.insert(currency, record);
        }
    }
    if !recent.is_empty() {
        let mut insert =
            conn.prepare("INSERT INTO deleted_usage (event_id, session_id, profile, agent, ts, payload, deleted_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)")?;
        for (id, profile, agent, ts, usage) in baselines.into_values().chain(recent) {
            insert.execute(params![id, session, profile, agent, ts, usage, now])?;
        }
    }
    Ok(())
}

/// Keep only the scalar fields needed to reproduce cost deltas and token totals.
fn numeric_usage(payload: &str) -> Option<(String, Option<String>)> {
    let frame: Value = serde_json::from_str(payload).ok()?;
    let update = &frame["params"]["update"];
    if update["sessionUpdate"] == "usage_update" {
        let amount = update["cost"]["amount"].as_f64().filter(|amount| amount.is_finite() && *amount >= 0.0)?;
        let currency = update["cost"]["currency"].as_str().unwrap_or("USD").to_ascii_uppercase();
        if currency.len() != 3 || !currency.bytes().all(|b| b.is_ascii_uppercase()) {
            return None;
        }
        let frame = json!({"params": {"update": {"sessionUpdate": "usage_update", "cost": {"amount": amount, "currency": currency}}}});
        return Some((frame.to_string(), Some(currency)));
    }
    let usage = &frame["result"]["usage"];
    if frame["result"]["stopReason"].is_string() && usage.is_object() {
        let number = |key: &str| usage[key].as_u64().unwrap_or(0);
        let frame = json!({"result": {"stopReason": "end_turn", "usage": {
            "inputTokens": number("inputTokens"), "outputTokens": number("outputTokens"),
            "cachedReadTokens": number("cachedReadTokens"), "cachedWriteTokens": number("cachedWriteTokens"),
        }}});
        return Some((frame.to_string(), None));
    }
    None
}

pub(super) fn events(conn: &Connection, since: i64) -> rusqlite::Result<Vec<UsageEvent>> {
    let mut stmt = conn.prepare(
        "SELECT d.session_id, d.profile, d.agent, d.ts, d.payload FROM deleted_usage d
         WHERE d.deleted_at >= ?1 AND EXISTS (SELECT 1 FROM deleted_usage r WHERE r.session_id = d.session_id AND r.ts >= ?2)
         ORDER BY d.event_id",
    )?;
    stmt.query_map(params![now_ms() - RETENTION_MS, since], |row| {
        Ok(UsageEvent { session_id: row.get(0)?, profile: row.get(1)?, agent: row.get(2)?, ts: row.get(3)?, kind: EventKind::FrameIn, payload: row.get(4)? })
    })?
    .collect()
}
