//! Subagents: child sessions an agent runs inside its own (ACP's subagent extension), followed from their updates

use std::collections::HashSet;
use std::sync::atomic::Ordering;

use plyfold_acp::MaybeUndefined;
use plyfold_acp::schema::{SessionUpdate, StateUpdate, SubagentUpdate};
use serde_json::Value;

use crate::live::Live;
use crate::permissions::{answer_permissions, take_permissions};
use crate::{CoreError, Engine, EngineEvent, Inner, SubagentInfo, SubagentState, elicitation};

impl Engine {
    /// Cancel a single child subagent's current work (requires `capabilities.cancel` on that child).
    pub async fn cancel_subagent(&self, id: &str, subagent_id: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let canonical = canonical_subagent_id(subagent_id);
        let wire_id = {
            let subs = live.subagents.lock().unwrap();
            match subs.get(canonical) {
                Some(entry) if entry.info.can_cancel => entry.wire_id.clone(),
                _ => return Err(CoreError::SubagentCancelUnsupported),
            }
        };
        let pending = take_permissions(&live, |p| p.subagent_id.as_deref() == Some(canonical));
        live.watchdog_changed.notify_one();
        answer_permissions(&self.inner, id, &live, pending, |_| None).await?;
        live.client.cancel(&wire_id).await?;
        live.touch();
        elicitation::continue_if_ready(&self.inner, id, &live);
        Ok(())
    }

    /// Let a running command go on in the background, so the agent can carry on with its turn
    pub async fn background_command(&self, id: &str, tool_call_id: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let running = live.running_tools.lock().unwrap().contains(tool_call_id);
        if running && live.client.background(&live.sid(), tool_call_id).await? == Some(true) {
            return Ok(());
        }
        Err(CoreError::NotBackgrounded)
    }
}

pub(crate) struct SubagentEntry {
    pub(crate) info: SubagentInfo,
    /// Latest wire-level child session ID (may include `:generation:<N>` suffix for cancel routing)
    pub(crate) wire_id: String,
    /// Active background/monitor async task IDs running inside this subagent
    pub(crate) active_tasks: HashSet<String>,
    /// Tool call IDs of `SubagentHandback` calls in flight or completed
    pub(crate) handback_tool_ids: HashSet<String>,
}

impl SubagentEntry {
    fn new(canonical_id: String, wire_id: String) -> Self {
        Self { info: SubagentInfo { id: canonical_id, ..SubagentInfo::default() }, wire_id, active_tasks: HashSet::new(), handback_tool_ids: HashSet::new() }
    }
}

/// Strip trailing `:generation:<digits>` suffix used by `claude-agent-acp` AIR mode when resuming a child subagent.
pub(crate) fn canonical_subagent_id(id: &str) -> &str {
    if let Some((base, suffix)) = id.rsplit_once(":generation:")
        && !base.is_empty()
        && !suffix.is_empty()
        && suffix.bytes().all(|b| b.is_ascii_digit())
    {
        return base;
    }
    id
}

fn is_task_notification(text: &str) -> bool {
    text.trim_start().starts_with("<task-notification>")
}

fn is_handback_tool(update: &Value) -> bool {
    update["_meta"]["claudeCode"]["toolName"].as_str() == Some("SubagentHandback")
        || update["name"].as_str() == Some("SubagentHandback")
        || update["title"].as_str() == Some("SubagentHandback")
}

fn apply_subagent_update(entry: &mut SubagentEntry, sub: &SubagentUpdate, raw_update: &Value) {
    let info = &mut entry.info;
    match &sub.title {
        MaybeUndefined::Value(t) => info.title = Some(t.clone()),
        MaybeUndefined::Null => info.title = None,
        MaybeUndefined::Undefined => {}
    }
    match &sub.description {
        MaybeUndefined::Value(d) => info.description = Some(d.clone()),
        MaybeUndefined::Null => info.description = None,
        MaybeUndefined::Undefined => {}
    }
    match &sub.capabilities {
        MaybeUndefined::Value(caps) => info.can_cancel = caps.cancel.is_some(),
        MaybeUndefined::Null => info.can_cancel = false,
        MaybeUndefined::Undefined => {}
    }
    match &sub.state {
        MaybeUndefined::Value(state) => match state {
            StateUpdate::Running(_) => {
                info.state = SubagentState::Running;
                info.stop_reason = None;
            }
            StateUpdate::Idle(_) => {
                let stop_reason = raw_update["state"]["stopReason"].as_str().map(str::to_string);
                let normal_end = matches!(stop_reason.as_deref(), None | Some("end_turn"));
                if normal_end && !entry.active_tasks.is_empty() && !info.handed_back {
                    info.state = SubagentState::Waiting;
                    info.stop_reason = None;
                } else {
                    info.state = SubagentState::Idle;
                    info.stop_reason = stop_reason;
                }
            }
            StateUpdate::RequiresAction(_) => {
                info.state = SubagentState::RequiresAction;
                info.stop_reason = None;
            }
            _ => {
                info.state = SubagentState::Unknown;
                info.stop_reason = None;
            }
        },
        MaybeUndefined::Null => {
            info.state = SubagentState::Unknown;
            info.stop_reason = None;
        }
        MaybeUndefined::Undefined => {}
    }
    match &sub.cwd {
        MaybeUndefined::Value(cwd) => info.cwd = Some(cwd.display().to_string()),
        MaybeUndefined::Null => info.cwd = None,
        MaybeUndefined::Undefined => {}
    }
}

fn apply_subagent_spawned(entry: &mut SubagentEntry, raw_child_id: &str, update: &Value) {
    let is_gen = canonical_subagent_id(raw_child_id) != raw_child_id;
    entry.wire_id = raw_child_id.to_string();
    let info = &mut entry.info;
    if let Some(name) = update["name"].as_str().map(str::trim).filter(|s| !s.is_empty())
        && (!is_gen || info.title.is_none())
    {
        info.title = Some(name.to_string());
    }
    if let Some(task) = update["task"].as_str().map(str::trim).filter(|s| !s.is_empty() && !is_task_notification(s))
        && (!is_gen || info.description.is_none())
    {
        info.description = Some(task.to_string());
    }
    if let Some(caps) = update.get("capabilities").and_then(Value::as_object) {
        info.can_cancel = caps.get("cancel").is_some_and(|v| !v.is_null());
    }
    info.state = SubagentState::Running;
    info.stop_reason = None;
}

fn apply_subagent_state_update(entry: &mut SubagentEntry, update: &Value) -> bool {
    let Some(state) = update["state"].as_str() else { return false };
    let info = &mut entry.info;
    match state {
        "running" => {
            info.state = SubagentState::Running;
            info.stop_reason = None;
        }
        "completed" => {
            if !entry.active_tasks.is_empty() && !info.handed_back {
                info.state = SubagentState::Waiting;
                info.stop_reason = None;
            } else {
                info.state = SubagentState::Idle;
                info.stop_reason = Some("end_turn".to_string());
            }
        }
        "failed" => {
            info.state = SubagentState::Idle;
            info.stop_reason = Some("error".to_string());
        }
        "stopped" | "cancelled" => {
            info.state = SubagentState::Idle;
            info.stop_reason = Some("cancelled".to_string());
        }
        _ => return false,
    }
    true
}

fn apply_subagent_child_update(entry: &mut SubagentEntry, parent_sid: &str, update: &Value) -> bool {
    let mut changed = false;
    match update["sessionUpdate"].as_str() {
        Some("config_option_update") => {
            if let Some(opts) = update["configOptions"].as_array() {
                for opt in opts {
                    let value = opt["currentValue"].as_str().map(str::to_string);
                    match opt["category"].as_str().or_else(|| opt["id"].as_str()) {
                        Some("model") if value.is_some() && entry.info.model != value => {
                            entry.info.model = value;
                            changed = true;
                        }
                        Some("mode") if value.is_some() && entry.info.mode != value => {
                            entry.info.mode = value;
                            changed = true;
                        }
                        _ => {}
                    }
                }
            }
        }
        Some("current_mode_update") => {
            let value = update["currentModeId"].as_str().map(str::to_string);
            if value.is_some() && entry.info.mode != value {
                entry.info.mode = value;
                changed = true;
            }
        }
        Some("async_task_spawned") => {
            if update["taskType"].as_str() != Some("turn")
                && let Some(task_id) = update["asyncTaskId"].as_str().filter(|s| !s.is_empty())
            {
                entry.active_tasks.insert(task_id.to_string());
            }
        }
        Some("async_task_state_update") => {
            if let Some(task_id) = update["asyncTaskId"].as_str().filter(|s| !s.is_empty()) {
                match update["state"].as_str() {
                    Some("completed" | "failed" | "stopped") => {
                        entry.active_tasks.remove(task_id);
                    }
                    Some("running" | "paused") => {
                        entry.active_tasks.insert(task_id.to_string());
                    }
                    _ => {}
                }
            }
        }
        Some("tool_call" | "tool_call_update") => {
            if let Some(tool_id) = update["toolCallId"].as_str().filter(|s| !s.is_empty()) {
                if is_handback_tool(update) {
                    entry.handback_tool_ids.insert(tool_id.to_string());
                }
                if entry.handback_tool_ids.contains(tool_id) && update["status"].as_str() == Some("completed") && !entry.info.handed_back {
                    entry.info.handed_back = true;
                    changed = true;
                }
            }
        }
        Some("session_message") => {
            let sender = update["senderSessionId"].as_str().map(canonical_subagent_id);
            let recipient = update["recipientSessionId"].as_str();
            if sender == Some(entry.info.id.as_str()) && recipient == Some(parent_sid) && !entry.info.handed_back {
                entry.info.handed_back = true;
                changed = true;
            }
        }
        _ => {}
    }
    changed
}

/// A `session/update` a subagent sent from its own session: kept on its entry, and passed to the window under it
pub(crate) fn child_update(inner: &Inner, id: &str, live: &Live, session_id: &str, parent_sid: &str, raw: &mut Value) {
    let canonical_id = canonical_subagent_id(session_id).to_string();
    let update = &raw["update"];
    let meta_changed = {
        let mut subs = live.subagents.lock().unwrap();
        let entry = subs.entry(canonical_id.clone()).or_insert_with(|| SubagentEntry::new(canonical_id.clone(), session_id.to_string()));
        entry.wire_id = session_id.to_string();
        apply_subagent_child_update(entry, parent_sid, update).then(|| entry.info.clone())
    };
    if !live.replaying.load(Ordering::SeqCst) {
        if let Some(subagent) = meta_changed {
            inner.emit(EngineEvent::SubagentUpdated { session_id: id.to_string(), subagent });
        }
        let mut update = raw.get_mut("update").map(Value::take).unwrap_or(Value::Null);
        crate::pump::strip_update_media(&mut update);
        inner.emit(EngineEvent::SubagentUpdate { session_id: id.to_string(), subagent_id: canonical_id, update });
    }
}

/// What a `session/update` of the main session says about a subagent (it started, changed state, or handed back).
/// The subagent as it is now, when that changed
pub(crate) fn parent_update(live: &Live, typed: Option<&SessionUpdate>, update: &Value, parent_sid: &str) -> Option<SubagentInfo> {
    let update_kind = update["sessionUpdate"].as_str();
    if let Some(SessionUpdate::SubagentUpdate(sub)) = typed {
        let raw_child_id = sub.session_id.0.as_ref();
        let canonical_id = canonical_subagent_id(raw_child_id).to_string();
        let mut subs = live.subagents.lock().unwrap();
        let entry = subs.entry(canonical_id.clone()).or_insert_with(|| SubagentEntry::new(canonical_id, raw_child_id.to_string()));
        entry.wire_id = raw_child_id.to_string();
        apply_subagent_update(entry, sub, update);
        Some(entry.info.clone())
    } else if update_kind == Some("subagent_spawned")
        && let Some(raw_child_id) = update["subagentSessionId"].as_str().filter(|s| !s.is_empty())
    {
        let canonical_id = canonical_subagent_id(raw_child_id).to_string();
        let mut subs = live.subagents.lock().unwrap();
        let entry = subs.entry(canonical_id.clone()).or_insert_with(|| SubagentEntry::new(canonical_id, raw_child_id.to_string()));
        apply_subagent_spawned(entry, raw_child_id, update);
        Some(entry.info.clone())
    } else if update_kind == Some("subagent_state_update")
        && let Some(raw_child_id) = update["subagentSessionId"].as_str().filter(|s| !s.is_empty())
    {
        let canonical_id = canonical_subagent_id(raw_child_id).to_string();
        let mut subs = live.subagents.lock().unwrap();
        let entry = subs.entry(canonical_id.clone()).or_insert_with(|| SubagentEntry::new(canonical_id, raw_child_id.to_string()));
        apply_subagent_state_update(entry, update).then(|| entry.info.clone())
    } else if update_kind == Some("session_message")
        && let Some(raw_sender) = update["senderSessionId"].as_str().filter(|s| !s.is_empty() && *s != parent_sid)
    {
        let canonical_id = canonical_subagent_id(raw_sender);
        let mut subs = live.subagents.lock().unwrap();
        subs.get_mut(canonical_id).and_then(|entry| {
            if entry.info.handed_back {
                None
            } else {
                entry.info.handed_back = true;
                Some(entry.info.clone())
            }
        })
    } else {
        None
    }
}
