//! Per-profile usage (shows how much each key has been used when starting a new session)
//!
//! Counted from the record (the log of ACP frames). Deleted sessions lose their record, so they are not counted
//! - Turns: session/prompt requests sent
//! - Tokens: usage from turn results (some agents never send it)
//! - Cost: cost from usage_update. It is cumulative, so add the delta from the previous value (a drop means it restarted from 0, e.g. after a reopen)

use std::collections::{HashMap, HashSet};

use plyfold_store::{EventKind, UsageEvent};
use serde::Serialize;
use serde_json::Value;

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
pub struct ProfileUsage {
    pub profile: String,
    pub agent: String,
    /// Number of sessions that sent a prompt during the period
    pub sessions: u32,
    pub turns: u32,
    /// Input tokens (including cache reads and writes). None if no usage ever arrived
    pub input: Option<u64>,
    pub output: Option<u64>,
    pub cost: Option<f64>,
    pub currency: Option<String>,
    /// When the last prompt was sent (ms)
    pub last_used: Option<i64>,
}

/// Usage since `since` (ms), per profile
pub fn summarize(events: &[UsageEvent], since: i64) -> Vec<ProfileUsage> {
    summarize_with_currency(events, since, None)
}

/// The input tokens (cache reads and writes included) and output tokens a turn result reports; None when the frame
/// is not a turn result or carries no usage
pub(crate) fn result_tokens(msg: &Value) -> Option<(u64, u64)> {
    if !msg["result"]["stopReason"].is_string() {
        return None;
    }
    let u = &msg["result"]["usage"];
    if !u.is_object() {
        return None;
    }
    let n = |k: &str| u[k].as_u64().unwrap_or(0);
    Some((n("inputTokens").saturating_add(n("cachedReadTokens")).saturating_add(n("cachedWriteTokens")), n("outputTokens")))
}

pub(crate) fn summarize_with_currency(events: &[UsageEvent], since: i64, currency: Option<&str>) -> Vec<ProfileUsage> {
    let mut by: HashMap<String, ProfileUsage> = HashMap::new();
    let mut sessions: HashMap<String, HashSet<String>> = HashMap::new();
    let mut last_cost: HashMap<(&str, String), (&str, f64)> = HashMap::new();
    let mut mixed_cost = HashSet::new();
    for e in events {
        let Ok(msg) = serde_json::from_str::<Value>(&e.payload) else { continue };
        let entry = by.entry(e.profile.clone()).or_insert_with(|| ProfileUsage { profile: e.profile.clone(), agent: e.agent.clone(), ..Default::default() });
        let inside = e.ts >= since;
        match e.kind {
            EventKind::FrameOut if msg["method"] == "session/prompt" => {
                if inside {
                    entry.turns += 1;
                    entry.last_used = Some(entry.last_used.map_or(e.ts, |t| t.max(e.ts)));
                    sessions.entry(e.profile.clone()).or_default().insert(e.session_id.clone());
                }
            }
            EventKind::FrameIn => {
                let update = &msg["params"]["update"];
                if update["sessionUpdate"] == "usage_update" {
                    let Some(amount) = update["cost"]["amount"].as_f64().filter(|amount| amount.is_finite() && *amount >= 0.0) else { continue };
                    let reported_currency = update["cost"]["currency"].as_str().unwrap_or("USD").to_ascii_uppercase();
                    if currency.is_some_and(|currency| currency != reported_currency) {
                        continue;
                    }
                    let prev = last_cost
                        .insert((&e.session_id, reported_currency.clone()), (&e.profile, amount))
                        .filter(|(profile, _)| *profile == e.profile)
                        .map_or(0.0, |(_, previous)| previous);
                    let delta = if amount >= prev { amount - prev } else { amount };
                    if inside && !mixed_cost.contains(&e.profile) {
                        if entry.currency.as_deref().is_some_and(|currency| currency != reported_currency) {
                            entry.cost = None;
                            entry.currency = None;
                            mixed_cost.insert(&e.profile);
                            continue;
                        }
                        *entry.cost.get_or_insert(0.0) += delta;
                        entry.currency.get_or_insert(reported_currency);
                    }
                } else if inside && let Some((input, output)) = result_tokens(&msg) {
                    entry.input = Some(entry.input.unwrap_or(0).saturating_add(input));
                    entry.output = Some(entry.output.unwrap_or(0).saturating_add(output));
                }
            }
            _ => {}
        }
    }
    for (p, s) in sessions {
        if let Some(u) = by.get_mut(&p) {
            u.sessions = s.len() as u32;
        }
    }
    let mut out: Vec<ProfileUsage> =
        by.into_values().filter(|u| u.turns > 0 || u.input.is_some() || u.cost.is_some() || mixed_cost.contains(&u.profile)).collect();
    out.sort_by(|a, b| b.last_used.cmp(&a.last_used).then_with(|| a.profile.cmp(&b.profile)));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(session: &str, profile: &str, ts: i64, kind: EventKind, payload: Value) -> UsageEvent {
        UsageEvent { session_id: session.into(), profile: profile.into(), agent: "claude".into(), ts, kind, payload: payload.to_string() }
    }
    fn prompt() -> Value {
        json!({"jsonrpc": "2.0", "id": 1, "method": "session/prompt", "params": {}})
    }
    fn result(input: u64, output: u64) -> Value {
        json!({"jsonrpc": "2.0", "id": 1, "result": {"stopReason": "end_turn", "usage": {"inputTokens": input, "cachedReadTokens": 10, "outputTokens": output}}})
    }
    fn cost(amount: f64) -> Value {
        json!({"jsonrpc": "2.0", "method": "session/update", "params": {"update": {"sessionUpdate": "usage_update", "cost": {"amount": amount, "currency": "USD"}}}})
    }

    #[test]
    fn counts_turns_tokens_and_cost_inside_the_window() {
        let events = vec![
            // Before the period: not counted, but used as the cost baseline
            ev("s1", "work", 50, EventKind::FrameOut, prompt()),
            ev("s1", "work", 51, EventKind::FrameIn, cost(1.0)),
            ev("s1", "work", 100, EventKind::FrameOut, prompt()),
            ev("s1", "work", 101, EventKind::FrameIn, result(100, 20)),
            ev("s1", "work", 102, EventKind::FrameIn, cost(1.5)),
            // Reopened, so the cost restarted from 0
            ev("s1", "work", 200, EventKind::FrameOut, prompt()),
            ev("s1", "work", 201, EventKind::FrameIn, cost(0.25)),
            ev("s2", "work", 300, EventKind::FrameOut, prompt()),
            ev("s3", "home", 150, EventKind::FrameOut, prompt()),
        ];
        let out = summarize(&events, 100);
        assert_eq!(out[0].profile, "work");
        let w = &out[0];
        assert_eq!((w.sessions, w.turns), (2, 3));
        assert_eq!((w.input, w.output), (Some(110), Some(20)));
        assert!((w.cost.unwrap() - 0.75).abs() < 1e-9);
        assert_eq!(w.last_used, Some(300));
        let h = &out[1];
        assert_eq!((h.profile.as_str(), h.turns, h.input, h.cost), ("home", 1, None, None));
    }
}
