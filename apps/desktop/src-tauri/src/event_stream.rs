//! Forwarding engine events to the window, with streamed text chunks merged over a short frame window

use std::time::Duration;

use plyfold_core::Engine;
use tauri::{AppHandle, Emitter};

use crate::open_artifact;

/// Name of the event streamed to the UI
const ENGINE_EVENT: &str = "engine";

/// Extract a coalescable streaming text chunk (`agent_message_chunk` / `agent_thought_chunk`),
/// returning `(session_id, optional_subagent_id, kind, text)`.
fn extract_text_chunk(event: &plyfold_core::EngineEvent) -> Option<(&str, Option<&str>, &'static str, &str)> {
    let (session_id, subagent_id, update) = match event {
        plyfold_core::EngineEvent::Update { session_id, update } => (session_id.as_str(), None, update),
        plyfold_core::EngineEvent::SubagentUpdate { session_id, subagent_id, update } => (session_id.as_str(), Some(subagent_id.as_str()), update),
        _ => return None,
    };
    let kind = match update.get("sessionUpdate").and_then(|v| v.as_str())? {
        "agent_message_chunk" => "agent_message_chunk",
        "agent_thought_chunk" => "agent_thought_chunk",
        _ => return None,
    };
    let content = update.get("content")?;
    if content.get("type").and_then(|v| v.as_str()) != Some("text") {
        return None;
    }
    let text = content.get("text").and_then(|v| v.as_str())?;
    Some((session_id, subagent_id, kind, text))
}

fn event_session_id(event: &plyfold_core::EngineEvent) -> &str {
    use plyfold_core::EngineEvent as E;
    match event {
        E::SessionCreated { session } | E::WorkspaceChanged { session } => &session.id,
        E::Workflow { workflow } => &workflow.session_id,
        E::Status { session_id, .. }
        | E::Update { session_id, .. }
        | E::SubagentUpdated { session_id, .. }
        | E::SubagentUpdate { session_id, .. }
        | E::PermissionRequested { session_id, .. }
        | E::PermissionResolved { session_id, .. }
        | E::FormRequested { session_id, .. }
        | E::FormResolved { session_id, .. }
        | E::TurnEnded { session_id, .. }
        | E::Notice { session_id, .. }
        | E::Info { session_id, .. }
        | E::LiveTurn { session_id, .. }
        | E::Renamed { session_id, .. }
        | E::ResumeScheduled { session_id, .. }
        | E::MailWaiting { session_id, .. }
        | E::MailResolved { session_id, .. }
        | E::MailAsk { session_id, .. }
        | E::MailAskResolved { session_id, .. }
        | E::PluginNotify { session_id, .. }
        | E::ApprovalMode { session_id, .. } => session_id,
    }
}

type PendingChunk = (String, Option<String>, &'static str, String);

fn emit_coalesced_chunk(handle: &tauri::AppHandle, session_id: String, subagent_id: Option<String>, kind: &'static str, text: String) {
    let update = serde_json::json!({ "sessionUpdate": kind, "content": { "type": "text", "text": text } });
    let event = match subagent_id {
        Some(subagent_id) => plyfold_core::EngineEvent::SubagentUpdate { session_id, subagent_id, update },
        None => plyfold_core::EngineEvent::Update { session_id, update },
    };
    let _ = handle.emit_to("main", ENGINE_EVENT, &event);
}

/// Emit, in order, the pending chunks `matches` selects, keeping the rest
fn flush_chunks_where(handle: &tauri::AppHandle, pending: &mut Vec<PendingChunk>, matches: impl Fn(&PendingChunk) -> bool) {
    let mut i = 0;
    while i < pending.len() {
        if matches(&pending[i]) {
            let (sid, sub, kind, text) = pending.remove(i);
            emit_coalesced_chunk(handle, sid, sub, kind, text);
        } else {
            i += 1;
        }
    }
}

/// Emit the pending chunks of one stream (a session's own, or one of its subagents')
fn flush_stream_chunks(handle: &tauri::AppHandle, pending: &mut Vec<PendingChunk>, session_id: &str, subagent_id: Option<&str>) {
    flush_chunks_where(handle, pending, |(sid, sub, ..)| sid == session_id && sub.as_deref() == subagent_id);
}

/// Emit the pending chunks of every stream of a session
fn flush_session_chunks(handle: &tauri::AppHandle, pending: &mut Vec<PendingChunk>, session_id: &str) {
    flush_chunks_where(handle, pending, |(sid, ..)| sid == session_id);
}

fn flush_all_chunks(handle: &tauri::AppHandle, pending: &mut Vec<PendingChunk>) {
    for (sid, sub, kind, text) in pending.drain(..) {
        emit_coalesced_chunk(handle, sid, sub, kind, text);
    }
}

/// Forward every engine event to the main window, merging streamed text chunks of one stream over a ~16 ms window
/// so a fast agent does not flood the window with tiny updates
pub(crate) fn forward(engine: Engine, handle: AppHandle, artifact: Option<open_artifact::Runtime>) {
    let mut rx = engine.subscribe();
    tauri::async_runtime::spawn(async move {
        const COALESCE_WINDOW: Duration = Duration::from_millis(16);
        const MAX_COALESCED_BYTES: usize = 64 * 1024;
        let mut pending: Vec<PendingChunk> = Vec::new();
        let mut flush_deadline: Option<tokio::time::Instant> = None;
        loop {
            let received = if let Some(deadline) = flush_deadline {
                match tokio::time::timeout_at(deadline, rx.recv()).await {
                    Ok(res) => res,
                    Err(_) => {
                        flush_all_chunks(&handle, &mut pending);
                        flush_deadline = None;
                        continue;
                    }
                }
            } else {
                rx.recv().await
            };
            match received {
                Ok(event) => {
                    if let Some(runtime) = &artifact {
                        runtime.on_engine_event(&event, &engine);
                    }
                    if let Some((sid, sub_id, kind, text)) = extract_text_chunk(&event) {
                        if let Some(entry) = pending.iter_mut().find(|(s, sub, _, _)| s == sid && sub.as_deref() == sub_id) {
                            if entry.2 == kind {
                                entry.3.push_str(text);
                                if entry.3.len() >= MAX_COALESCED_BYTES {
                                    let sid_owned = sid.to_string();
                                    let sub_owned = sub_id.map(str::to_string);
                                    flush_stream_chunks(&handle, &mut pending, &sid_owned, sub_owned.as_deref());
                                    if pending.is_empty() {
                                        flush_deadline = None;
                                    }
                                }
                                continue;
                            }
                            // Kind switched within the same stream (e.g., thought -> agent): preserve order
                            let sid_owned = sid.to_string();
                            let sub_owned = sub_id.map(str::to_string);
                            flush_stream_chunks(&handle, &mut pending, &sid_owned, sub_owned.as_deref());
                        }
                        pending.push((sid.to_string(), sub_id.map(str::to_string), kind, text.to_string()));
                        if flush_deadline.is_none() {
                            flush_deadline = Some(tokio::time::Instant::now() + COALESCE_WINDOW);
                        }
                    } else {
                        if !pending.is_empty() {
                            if let plyfold_core::EngineEvent::SubagentUpdate { session_id, subagent_id, .. } = &event {
                                flush_stream_chunks(&handle, &mut pending, session_id, Some(subagent_id.as_str()));
                            } else {
                                flush_session_chunks(&handle, &mut pending, event_session_id(&event));
                            }
                            if pending.is_empty() {
                                flush_deadline = None;
                            }
                        }
                        let _ = handle.emit_to("main", ENGINE_EVENT, &event);
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => {
                    flush_all_chunks(&handle, &mut pending);
                    break;
                }
            }
        }
    });
}
