//! Counting a session's tool calls and the files they touched, from the updates its agent sent

use rusqlite::params;
use serde::{Deserialize, Serialize};

use crate::{Store, StoreError};

/// What a session did with its tools: calls by kind, and the files it read and changed
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct ToolActivity {
    pub tools: std::collections::BTreeMap<String, u32>,
    pub read: u32,
    pub written: u32,
}

/// Tool calls counted so far for one session, read on from `last_id`
#[derive(Debug, Default)]
pub struct ToolTally {
    last_id: i64,
    /// Each call's kind (a later update may name it) and the files it touched, in the order the calls began
    calls: std::collections::HashMap<String, (String, std::collections::BTreeSet<String>)>,
    order: Vec<String>,
}

impl ToolTally {
    fn add(&mut self, payload: &str) {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(payload) else { return };
        let update = &value["params"]["update"];
        let Some(id) = update["toolCallId"].as_str() else { return };
        if !self.calls.contains_key(id) {
            if update["sessionUpdate"] != "tool_call" {
                return;
            }
            self.order.push(id.to_string());
            self.calls.insert(id.to_string(), ("other".into(), Default::default()));
        }
        let call = self.calls.get_mut(id).expect("inserted above");
        if let Some(kind) = update["kind"].as_str() {
            call.0 = kind.to_string();
        }
        if let Some(locations) = update["locations"].as_array() {
            call.1.extend(locations.iter().filter_map(|l| l["path"].as_str().map(str::to_string)));
        }
    }

    pub fn activity(&self) -> ToolActivity {
        let mut tools = std::collections::BTreeMap::new();
        let (mut read, mut written) = (std::collections::BTreeSet::new(), std::collections::BTreeSet::new());
        for id in &self.order {
            let (kind, paths) = &self.calls[id];
            *tools.entry(kind.clone()).or_default() += 1;
            match kind.as_str() {
                "read" => read.extend(paths.iter()),
                "edit" | "delete" | "move" => written.extend(paths.iter()),
                _ => {}
            }
        }
        ToolActivity { tools, read: read.len() as u32, written: written.len() as u32 }
    }
}

#[cfg(test)]
impl ToolTally {
    pub(crate) fn last_id(&self) -> i64 {
        self.last_id
    }
}

impl Store {
    /// What a session did with its tools, from the tool calls its agent reported
    pub fn tool_activity(&self, session_id: &str) -> Result<ToolActivity, StoreError> {
        let mut tally = ToolTally::default();
        self.tally_tools(session_id, &mut tally)?;
        Ok(tally.activity())
    }

    /// Add the tool calls a session reported since the tally last looked
    pub fn tally_tools(&self, session_id: &str, tally: &mut ToolTally) -> Result<(), StoreError> {
        let conn = self.read_conn();
        // The newest event first, so the scan stops there and the tally moves past events without tool calls too
        // (else a session that made none is scanned from its start on every look)
        let newest: Option<i64> = conn.prepare_cached("SELECT MAX(id) FROM events WHERE session_id = ?1")?.query_row(params![session_id], |r| r.get(0))?;
        let Some(newest) = newest.filter(|&n| n > tally.last_id) else { return Ok(()) };
        let mut stmt = conn.prepare_cached(
            "SELECT payload FROM events WHERE session_id = ?1 AND id > ?2 AND id <= ?3 AND kind = 'frame_in' AND payload LIKE '%\"sessionUpdate\":\"tool_call%' ORDER BY id",
        )?;
        let rows = stmt.query_map(params![session_id, tally.last_id, newest], |r| r.get::<_, String>(0))?;
        for row in rows {
            tally.add(&row?);
        }
        tally.last_id = newest;
        Ok(())
    }
}
