//! What an agent sends, handled one message at a time, and the watchdog that notices when it goes quiet mid-turn

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use plyfold_acp::AgentMessage;
use plyfold_store::SessionStatus;
use serde_json::Value;
use tokio::sync::mpsc;

use crate::launch::release_mailbox;
use crate::live::{Live, emit_info};
use crate::options::{apply_pending_restore, sync_session_config};
use crate::permissions::{permission_request, remember_tool_call};
use crate::turn::{autonomous_turn, drop_copied_turn, track_task};
use crate::{EngineEvent, Inner, elicitation, subagents};

/// Most of an answer Plyfold keeps from a turn it runs for itself
const MAX_QUIET_ANSWER: usize = 512 * 1024;

pub(crate) async fn pump(inner: Arc<Inner>, id: String, live: Arc<Live>, mut rx: mpsc::UnboundedReceiver<AgentMessage>) {
    while let Some(msg) = rx.recv().await {
        let closed = matches!(msg, AgentMessage::Closed);
        handle(&inner, &id, &live, msg).await;
        if closed {
            break;
        }
        live.processed.fetch_add(1, Ordering::SeqCst);
        live.progress.notify_waiters();
    }
}

async fn handle(inner: &Arc<Inner>, id: &str, live: &Arc<Live>, msg: AgentMessage) {
    match msg {
        AgentMessage::Update { session_id, typed, mut raw } => {
            live.touch();
            remember_tool_call(live, &raw["update"]);
            live.follow_tool(&raw["update"]);
            if live.stalled.swap(false, Ordering::SeqCst) && live.in_turn.load(Ordering::SeqCst) {
                inner.set_status(id, SessionStatus::Working);
                live.watchdog_changed.notify_one();
            }
            let parent_sid = live.sid();
            let is_child = !session_id.is_empty() && !parent_sid.is_empty() && session_id != parent_sid;
            if is_child {
                subagents::child_update(inner, id, live, &session_id, &parent_sid, &mut raw);
                return;
            }
            let update = &raw["update"];
            let update_kind = update["sessionUpdate"].as_str();
            // A turn Plyfold runs for itself: keep the answer, show nothing of it
            if matches!(update_kind, Some("agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk" | "tool_call" | "tool_call_update" | "plan"))
                && let Some(quiet) = live.quiet.lock().unwrap().as_mut()
            {
                if update_kind == Some("agent_message_chunk")
                    && let Some(t) = update["content"]["text"].as_str()
                    && quiet.len() < MAX_QUIET_ANSWER
                {
                    quiet.push_str(t);
                }
                return;
            }
            if !live.replaying.load(Ordering::SeqCst) && drop_copied_turn(inner, id, live, &session_id, update).await {
                return;
            }
            if !live.replaying.load(Ordering::SeqCst) {
                autonomous_turn(inner, id, live, update);
                track_task(live, update);
            }
            let subagent_snapshot = subagents::parent_update(live, typed.as_deref(), update, &parent_sid);
            if let Some(snapshot) = subagent_snapshot
                && !live.replaying.load(Ordering::SeqCst)
            {
                inner.emit(EngineEvent::SubagentUpdated { session_id: id.to_string(), subagent: snapshot });
            }
            let changed = if matches!(update_kind, Some("config_option_update" | "current_mode_update" | "available_commands_update" | "usage_update")) {
                live.info.lock().unwrap().apply_update(update)
            } else {
                false
            };
            let text = matches!(update_kind, Some("agent_message_chunk" | "agent_thought_chunk")).then(|| update["content"]["text"].as_str()).flatten();
            let mut live_due = false;
            if update_kind == Some("agent_message_chunk")
                && let Some(t) = text
                && !live.replaying.load(Ordering::SeqCst)
            {
                let mut kept = live.turn_text.lock().unwrap();
                if kept.len() < 4096 {
                    kept.push_str(t);
                }
            }
            if let Some(t) = text
                && let Some(clock) = live.clock.lock().unwrap().as_mut()
            {
                clock.on_text(t);
                let mut last = live.last_live_emit.lock().unwrap();
                if last.elapsed() >= Duration::from_millis(500) {
                    *last = Instant::now();
                    live.info.lock().unwrap().live = Some(clock.live());
                    live_due = true;
                }
            }
            // Title set by the agent (Claude's session_info_update). Applied unless the user has renamed the session
            if update_kind == Some("session_info_update")
                && let Some(title) = update["title"].as_str().map(str::trim).filter(|t| !t.is_empty())
                && matches!(inner.store.set_title_from_agent(id, title), Ok(true))
            {
                inner.emit(EngineEvent::Renamed { session_id: id.to_string(), title: title.to_string() });
            }
            let is_config_update = update_kind == Some("config_option_update");
            // History resent by session/load stays out of the live transcript (see Live::replaying)
            // (The window reads the slash commands from the session info, not from this update, so the list is not sent twice)
            if !live.replaying.load(Ordering::SeqCst) && update_kind != Some("available_commands_update") {
                let mut update = raw.get_mut("update").map(Value::take).unwrap_or(Value::Null);
                strip_update_media(&mut update);
                inner.emit(EngineEvent::Update { session_id: id.to_string(), update });
            }
            if live.ready.load(Ordering::SeqCst) {
                if is_config_update {
                    apply_pending_restore(inner, id, live).await;
                    sync_session_config(&inner.store, id, live);
                }
                if changed {
                    emit_info(inner, id, live);
                } else if live_due && let Some(turn) = live.info.lock().unwrap().live.clone() {
                    inner.emit(EngineEvent::LiveTurn { session_id: id.to_string(), live: turn });
                }
            }
        }
        AgentMessage::PermissionRequest { request_id, request }
            if request.session_id.0.as_ref() == live.sid() && elicitation::is_antigravity_question(live, &request) =>
        {
            elicitation::antigravity_question(inner, id, live, request_id, &request).await;
        }
        AgentMessage::PermissionRequest { request_id, request } => {
            permission_request(inner, id, live, request_id, request).await;
        }
        AgentMessage::OtherRequest { request_id, method, params } if method == "elicitation/create" => {
            elicitation::request(inner, id, live, request_id, params).await;
        }
        AgentMessage::OtherNotification { method, params } if method == "$/cancel_request" => {
            elicitation::withdraw(inner, id, live, &params["requestId"]);
        }
        AgentMessage::OtherRequest { request_id, method, .. } => {
            let _ = live.client.respond_unsupported(request_id).await;
            inner.notice(
                id,
                plyfold_i18n::tr!(
                    "未対応のリクエスト {method} を断りました",
                    "Declined the unsupported request {method}",
                    "已拒绝不支持的请求 {method}",
                    "Se rechazó la solicitud no compatible {method}",
                    "A solicitação não suportada {method} foi recusada",
                    "Demande non prise en charge {method} refusée",
                    "지원하지 않는 요청 {method}을 거부했습니다",
                    "Неподдерживаемый запрос {method} отклонён"
                ),
            );
        }
        AgentMessage::OtherNotification { .. } => {}
        AgentMessage::Closed => {
            // Only this connection's entry: an old agent exiting late must not unregister the one that replaced it
            {
                let mut registered = inner.live.lock().unwrap();
                if registered.get(id).is_some_and(|current| Arc::ptr_eq(current, live)) {
                    registered.remove(id);
                }
            }
            live.watchdog_changed.notify_one();
            release_mailbox(inner, id, live);
            if !live.closing.load(Ordering::SeqCst) {
                let tail = live.client.connection().stderr_tail();
                let mut msg = plyfold_i18n::tr!(
                    "エージェントのプロセスが終了しました",
                    "The agent process exited",
                    "智能体进程已退出",
                    "El proceso del agente finalizó",
                    "O processo do agente foi encerrado",
                    "Le processus de l'agent s'est terminé",
                    "에이전트 프로세스가 종료되었습니다",
                    "Процесс агента завершился"
                );
                if !tail.is_empty() {
                    msg += &plyfold_i18n::tr!(
                        "\nstderr の最後:\n{}",
                        "\nLast stderr output:\n{}",
                        "\nstderr 的最后几行：\n{}",
                        "\nÚltima salida de stderr:\n{}",
                        "\nÚltima saída do stderr:\n{}",
                        "\nDernière sortie stderr :\n{}",
                        "\n마지막 stderr 출력:\n{0}",
                        "\nПоследний вывод stderr:\n{0}",
                        tail.iter().rev().take(20).rev().cloned().collect::<Vec<_>>().join("\n")
                    );
                }
                inner.notice(id, msg);
                inner.set_status(id, SessionStatus::Error);
            }
        }
    }
}

pub(crate) async fn watchdog(inner: Arc<Inner>, id: String, live: Arc<Live>) {
    loop {
        if live.closing.load(Ordering::SeqCst) || !inner.live(&id).is_ok_and(|registered| Arc::ptr_eq(&registered, &live)) {
            break;
        }
        if !live.in_turn.load(Ordering::SeqCst) || live.stalled.load(Ordering::SeqCst) {
            live.watchdog_changed.notified().await;
            continue;
        }
        let idle = live.last_activity.lock().unwrap().elapsed();
        let timeout = Duration::from_millis(inner.stall_after_ms.load(Ordering::SeqCst));
        if timeout.is_zero() {
            live.watchdog_changed.notified().await;
            continue;
        }
        let remaining = timeout.saturating_sub(idle);
        if !remaining.is_zero() {
            // Recheck the last activity at the deadline so ordinary updates don't wake this task.
            tokio::select! {
                () = tokio::time::sleep(remaining) => {},
                () = live.watchdog_changed.notified() => {},
            }
            continue;
        }
        // Waiting for the person, or for a command that says nothing until it is done
        if elicitation::waiting(&live) || !live.running_tools.lock().unwrap().is_empty() {
            live.watchdog_changed.notified().await;
            continue;
        }
        if !live.in_turn.load(Ordering::SeqCst) {
            continue;
        }
        // Something may have arrived since the deadline was read; publish only a silence that still holds
        let idle = live.last_activity.lock().unwrap().elapsed();
        if idle < timeout || live.stalled.swap(true, Ordering::SeqCst) {
            continue;
        }
        inner.set_status(&id, SessionStatus::Stalled);
        inner.notice(
            &id,
            plyfold_i18n::tr!(
                "{} 秒間、エージェントから何も届いていません",
                "Nothing has arrived from the agent for {} seconds",
                "已有 {} 秒没有收到智能体的任何消息",
                "No ha llegado nada del agente durante {} segundos",
                "Nada chegou do agente há {} segundos",
                "Rien n'est arrivé de l'agent depuis {} secondes",
                "{0}초 동안 에이전트로부터 아무런 메시지도 전송되지 않았습니다",
                "Ничего не пришло от агента в течение {0} секунд",
                idle.as_secs()
            ),
        );
    }
}

/// Empty image, audio and binary blob data in a live update before broadcasting it.
/// The raw frame is already in the event log; the window's transcript never renders tool-result media.
pub(crate) fn strip_update_media(v: &mut Value) -> bool {
    if matches!(v["sessionUpdate"].as_str(), Some("agent_message_chunk" | "agent_thought_chunk")) && v["content"]["type"].as_str() == Some("text") {
        return false;
    }
    clear_media(v)
}

fn clear_media(v: &mut Value) -> bool {
    match v {
        Value::Array(a) => a.iter_mut().fold(false, |cut, item| clear_media(item) | cut),
        Value::Object(o) => {
            let media = o.contains_key("mimeType") || o.contains_key("media_type");
            o.iter_mut().fold(false, |cut, (key, val)| match val {
                Value::String(s) if !s.is_empty() && ((media && key == "data") || key == "blob") => {
                    // Replace instead of clear() so the broadcast ring buffer drops the old heap allocation.
                    *s = String::new();
                    true
                }
                val => clear_media(val) | cut,
            })
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn strip_update_media_clears_tool_images_and_blobs_without_touching_text_or_plain_data() {
        let mut update = json!({
            "sessionUpdate": "tool_call_update",
            "toolCallId": "c1",
            "status": "completed",
            "content": [
                { "type": "content", "content": { "type": "text", "text": "screenshot captured" } },
                { "type": "content", "content": { "type": "image", "mimeType": "image/png", "data": "A".repeat(8192) } },
                { "type": "content", "content": { "type": "resource", "resource": { "uri": "file:///a.bin", "blob": "B".repeat(4096) } } }
            ],
            "rawOutput": {
                "media_type": "image/jpeg",
                "data": "C".repeat(4096),
                "nested": { "data": "keep plain data field" }
            }
        });
        assert!(strip_update_media(&mut update));
        assert_eq!(update["content"][0]["content"]["text"], "screenshot captured");
        assert_eq!(update["content"][1]["content"]["data"], "");
        assert_eq!(update["content"][2]["content"]["resource"]["blob"], "");
        assert_eq!(update["rawOutput"]["data"], "");
        assert_eq!(update["rawOutput"]["nested"]["data"], "keep plain data field");
        if let Value::String(ref s) = update["content"][1]["content"]["data"] {
            assert_eq!(s.capacity(), 0, "freed heap allocation");
        }
    }

    #[test]
    fn strip_update_media_skips_plain_text_chunks() {
        let mut chunk = json!({
            "sessionUpdate": "agent_message_chunk",
            "content": { "type": "text", "text": "hello" }
        });
        assert!(!strip_update_media(&mut chunk));
        assert_eq!(chunk["content"]["text"], "hello");
    }
}
