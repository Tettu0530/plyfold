//! Turns: sending a prompt (within the profile's daily budget), adding to a running turn, cancelling it, and what
//! happens when it ends

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use plyfold_store::{EventKind, REPLAY_BEGIN, REPLAY_END, SessionStatus};
use serde_json::Value;

use crate::git::{session_in_workspace, verify_folder};
use crate::info::TurnClock;
use crate::live::{Live, Policy, emit_info};
use crate::permissions::{answer_permissions, take_permissions};
use crate::resume::hit_limit;
use crate::{Attachment, CoreError, Engine, EngineEvent, Inner, attach, daily_limits, elicitation, plugins};

/// Who has to be told about a prompt to show it as it is sent
pub(crate) enum Announce {
    /// Whoever sends it takes care of that, or it is read from the log
    No,
    Everyone,
    /// Everyone but the window of this name, which has shown it already
    Others(String),
}

impl Engine {
    /// Start a turn. Does not wait for it to finish (TurnEnded arrives when it does)
    pub async fn prompt(&self, id: &str, text: &str) -> Result<(), CoreError> {
        self.prompt_announced(id, text, &[], Announce::No).await
    }

    /// [`Self::prompt`] with files
    pub(crate) async fn prompt_with(&self, id: &str, text: &str, attachments: &[Attachment]) -> Result<(), CoreError> {
        self.prompt_announced(id, text, attachments, Announce::No).await
    }

    /// Start a turn from a window, which shows the prompt itself. `sender` is the window's name for itself: the session
    /// may be open on another computer too, and that one shows what it did not send
    pub async fn prompt_from_window(&self, id: &str, text: &str, attachments: &[Attachment], sender: String) -> Result<(), CoreError> {
        self.prompt_announced(id, text, attachments, Announce::Others(sender)).await
    }

    async fn prompt_announced(&self, id: &str, text: &str, attachments: &[Attachment], announce: Announce) -> Result<(), CoreError> {
        let starting = self.reserve_turn_start(id)?;
        // A new prompt replaces one waiting for a limit to lift
        self.drop_resume(id);
        self.wake(id).await?;
        self.start_checked_turn(id, text, attachments, Vec::new(), starting, announce).await
    }

    /// Send a prompt typed somewhere other than the window (a paired phone). It joins the turn that is running when the
    /// agent can take it there, a stopped session is opened again first, and the window shows it as it is sent
    pub async fn prompt_from_outside(&self, id: &str, text: &str, attachments: &[Attachment]) -> Result<(), CoreError> {
        if self.steer(id, text, attachments).await? {
            return Ok(());
        }
        let starting = self.reserve_turn_start(id)?;
        self.drop_resume(id);
        if !self.is_running(id) {
            self.reopen_session(id).await?;
        }
        self.start_checked_turn(id, text, attachments, Vec::new(), starting, Announce::Everyone).await
    }

    /// Add to the current turn, leaving the prompt with the caller if the agent could not take it.
    pub async fn steer(&self, id: &str, text: &str, attachments: &[Attachment]) -> Result<bool, CoreError> {
        let Ok(live) = self.inner.live(id) else { return Ok(false) };
        let mut followups = live.turn_followups.lock().await;
        // A turn Plyfold runs for itself (a context breakdown) takes no input
        if !live.in_turn.load(Ordering::SeqCst)
            || live.closing.load(Ordering::SeqCst)
            || !live.client.supports_steering()
            || live.quiet.lock().unwrap().is_some()
        {
            return Ok(false);
        }
        let blocks = attach::prompt_blocks(text, attachments, live.client.supports_images(), &self.inner.data_dir.join("attachments"))
            .map_err(|e| CoreError::Attachment(e.to_string()))?;
        let Some(barrier) = live.client.steer(&live.sid(), &blocks).await? else { return Ok(false) };
        live.wait_processed(barrier).await;
        followups.push((text.to_string(), attachments.to_vec()));
        self.inner
            .emit(EngineEvent::Update { session_id: id.into(), update: serde_json::json!({ "sessionUpdate": "plyfold_prompt_injected", "prompt": blocks }) });
        Ok(true)
    }

    pub(crate) fn reserve_turn_start(&self, id: &str) -> Result<StartingTurn, CoreError> {
        if !self.inner.starting_turns.lock().unwrap().insert(id.into()) {
            return Err(CoreError::Busy(id.into()));
        }
        Ok(StartingTurn { inner: self.inner.clone(), id: id.into() })
    }

    /// Use the first profile in the configured chain whose daily budget is still available.
    pub(crate) async fn profile_within_budget(&self, initial: &str, tried: &mut Vec<String>) -> Result<String, CoreError> {
        // Snapshot the bounded fallback chain under a brief read lock so we never hold `config` across SQLite I/O.
        let chain: Vec<(String, plyfold_profile::DailyLimit)> = {
            let cfg = self.inner.config.read().unwrap();
            let mut out = Vec::new();
            let mut current = initial.to_string();
            let mut seen = HashSet::new();
            while let Some(limit) = cfg.daily_limits.get(&current).filter(|limit| !limit.is_empty()) {
                out.push((current.clone(), limit.clone()));
                seen.insert(current.clone());
                let Some(next) = cfg.fallback_for(&current).filter(|to| !seen.contains(to)) else {
                    break;
                };
                current = next;
            }
            if out.is_empty() {
                return Ok(initial.to_string());
            }
            // Keep the final unlimited fallback target (if any) reachable after the loop.
            if let Some((last, _)) = out.last()
                && let Some(next) = cfg.fallback_for(last).filter(|to| !seen.contains(to) && !tried.contains(to))
            {
                out.push((next, plyfold_profile::DailyLimit::default()));
            }
            out
        };
        // Reading and summing the day's usage is blocking work
        let inner = Arc::clone(&self.inner);
        let (initial, mut moved) = (initial.to_string(), std::mem::take(tried));
        let (picked, moved) = tokio::task::spawn_blocking(move || {
            let picked = daily_limits::DailyUsage::read(&inner.store).and_then(|daily| Self::pick_within_budget(&daily, &chain, &initial, &mut moved));
            (picked, moved)
        })
        .await
        .map_err(|e| CoreError::Io(std::io::Error::other(e)))?;
        *tried = moved;
        picked
    }

    fn pick_within_budget(
        daily: &daily_limits::DailyUsage,
        chain: &[(String, plyfold_profile::DailyLimit)],
        initial: &str,
        tried: &mut Vec<String>,
    ) -> Result<String, CoreError> {
        let mut first_limit = None;
        for i in 0..chain.len() {
            let (current, limit) = &chain[i];
            if limit.is_empty() {
                return Ok(current.clone());
            }
            let Some(error) = daily.exceeded(current, limit) else {
                return Ok(current.clone());
            };
            tried.push(current.clone());
            let next = chain.get(i + 1).map(|(name, _)| name).filter(|to| !tried.contains(*to));
            if next.is_none() {
                return Err(first_limit.unwrap_or(error));
            }
            first_limit.get_or_insert(error);
        }
        Ok(initial.to_string())
    }

    /// The caller holds the session's turn-start reservation.
    pub(crate) async fn start_checked_turn(
        &self,
        id: &str,
        text: &str,
        attachments: &[Attachment],
        mut tried: Vec<String>,
        starting: StartingTurn,
        announce: Announce,
    ) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        yield_autonomous_turn(&self.inner, id, &live);
        if live.in_turn.load(Ordering::SeqCst) {
            return Err(CoreError::Busy(id.into()));
        }
        drop(live);
        loop {
            let rec = self.inner.store.get_session(id)?;
            let to = self.profile_within_budget(&rec.profile, &mut tried).await?;
            // The budget is read off the runtime: the session may have been closed or moved meanwhile
            let now = self.inner.store.get_session(id)?;
            if now.profile != rec.profile {
                continue;
            }
            self.inner.live(id)?;
            if to == rec.profile {
                let engine = self.clone();
                let text = text.to_string();
                let attachments = attachments.to_vec();
                // The connection this prompt is for: if the session is reopened before the blocking start runs, the
                // prompt must not go to the new one
                let expected = self.inner.live(id)?;
                // Workspace checks can call SQLite and Git under the checkout lock.
                return tokio::task::spawn_blocking(move || engine.start_turn(text, attachments, tried, starting, announce, &expected))
                    .await
                    .map_err(std::io::Error::other)?;
            }
            self.inner.notice(
                id,
                plyfold_i18n::tr!(
                    "{} は日次利用上限に達したため、{to} に切り替えてプロンプトを送信します",
                    "{} reached its daily usage limit. Sending the prompt with {to}",
                    "{} 已达到每日用量上限，将使用 {to} 发送指令",
                    "{} alcanzó su límite diario de uso. Enviando la instrucción con {to}",
                    "{} atingiu seu limite diário de uso. Enviando a instrução com {to}",
                    "{} a atteint sa limite d'utilisation quotidienne. Envoi de l'instruction avec {to}",
                    "{0}의 일일 사용 제한에 도달했습니다. {to}와 함께 프롬프트를 전송합니다.",
                    "{0} достигло своего ежедневного лимита использования. Отправляю команду с {to}.",
                    rec.profile
                ),
            );
            self.switch_to_fallback(&rec, &to).await?;
            // Usage can change in another session while this agent starts.
        }
    }

    /// `tried`: profiles this prompt already hit a limit with (a fallback chain never goes round in a circle)
    fn start_turn(
        &self,
        mut text: String,
        mut attachments: Vec<Attachment>,
        tried: Vec<String>,
        starting: StartingTurn,
        announce: Announce,
        expected: &Arc<Live>,
    ) -> Result<(), CoreError> {
        let inner = self.inner.clone();
        let id = starting.id.as_str();
        let live = inner.live(id)?;
        if !Arc::ptr_eq(&live, expected) {
            return Err(CoreError::NotRunning(id.into()));
        }
        // For agents without image support, write images to the state dir and pass them as links
        let mut blocks = attach::prompt_blocks(&text, &attachments, live.client.supports_images(), &inner.data_dir.join("attachments"))
            .map_err(|e| CoreError::Attachment(e.to_string()))?;
        // A rewound session's first prompt carries the conversation before the message it was rewound to, ahead of
        // the person's own text (kept until a prompt with it gets through)
        let rewind_context = inner.store.rewind_context(id).ok().flatten();
        if let Some(context) = &rewind_context {
            let mut with = attach::prompt_blocks(context, &[], false, &inner.data_dir.join("attachments")).map_err(|e| CoreError::Attachment(e.to_string()))?;
            with.append(&mut blocks);
            blocks = with;
        }
        // A command has to come first in the prompt to be one
        if live.policy == Policy::SideChat && !text.starts_with('/') {
            let note = attach::prompt_blocks(&crate::side_tools::side_chat_note(), &[], false, &inner.data_dir.join("attachments"))
                .map_err(|e| CoreError::Attachment(e.to_string()))?;
            blocks.splice(0..0, note);
        }
        // The agent may have started a turn of its own since the caller looked
        yield_autonomous_turn(&inner, id, &live);
        let checkouts = inner.checkouts.lock().unwrap();
        if !checkouts.is_empty() {
            let record = inner.store.get_session(id)?;
            if checkouts.iter().any(|root| session_in_workspace(&record, root)) {
                return Err(CoreError::Busy(id.into()));
            }
        }
        if live.in_turn.swap(true, Ordering::SeqCst) {
            return Err(CoreError::Busy(id.into()));
        }
        copy_prompted(&inner, id, &live);
        live.running_tools.lock().unwrap().clear();
        live.touch();
        live.stalled.store(false, Ordering::SeqCst);
        let clock = TurnClock::new();
        live.info.lock().unwrap().live = Some(clock.live());
        *live.clock.lock().unwrap() = Some(clock);
        live.turn_text.lock().unwrap().clear();
        *live.prompt_stage.lock().unwrap() = 0;
        let sender = match announce {
            Announce::No => None,
            Announce::Everyone => Some(Value::Null),
            Announce::Others(sender) => Some(sender.into()),
        };
        if let Some(sender) = sender {
            inner.emit(EngineEvent::Update {
                session_id: id.into(),
                update: serde_json::json!({ "sessionUpdate": "plyfold_mailbox_turn", "text": text, "prompt": &blocks, "sender": sender }),
            });
        }
        inner.set_status(id, SessionStatus::Working);
        // The start time goes out right away, so the time taken counts from the first moment
        emit_info(&inner, id, &live);
        drop(checkouts);
        live.watchdog_changed.notify_one();
        let id = id.to_string();
        drop(starting);
        tokio::spawn(async move {
            // The folder before the turn, to show what the turn changed
            let turn_dir = turn_dir(&inner, &id);
            let before = turn_tree(&inner, turn_dir.clone()).await;
            let cancelled = {
                let mut stage = live.prompt_stage.lock().unwrap();
                let cancelled = *stage == 2;
                *stage = 1;
                cancelled
            };
            let r = if cancelled { Ok(plyfold_acp::TurnResult::cancelled()) } else { live.client.prompt_blocks(&live.sid(), blocks).await };
            if rewind_context.is_some() && !cancelled && r.is_ok() {
                let _ = inner.store.clear_rewind_context(&id);
            }
            // The turn is still on while its last notifications are handled (a stalled turn that gets its answer
            // shows as working again, and the end is reported only after everything it sent)
            if let Ok(turn) = &r {
                live.wait_processed(turn.barrier).await;
            }
            let followups = {
                // An accepted input belongs to this turn's transcript and any retry of the turn.
                let mut followups = live.turn_followups.lock().await;
                live.in_turn.store(false, Ordering::SeqCst);
                live.stalled.store(false, Ordering::SeqCst);
                live.watchdog_changed.notify_one();
                std::mem::take(&mut *followups)
            };
            for (followup, files) in followups {
                if !followup.is_empty() {
                    if !text.is_empty() {
                        text.push_str("\n\n");
                    }
                    text.push_str(&followup);
                }
                attachments.extend(files);
            }
            live.permissions.lock().unwrap().clear();
            live.agreed_delegates.lock().unwrap().clear();
            elicitation::cancel_forms(&inner, &id, &live).await;
            let after = if before.is_some() { turn_tree(&inner, turn_dir.clone()).await } else { None };
            let limit_text = match &r {
                Ok(_) => live.turn_text.lock().unwrap().clone(),
                Err(e) => e.to_string(),
            };
            let limited = hit_limit(&limit_text, r.is_ok());
            let turn_ok = r.is_ok();
            let turn_stop = r.as_ref().ok().and_then(|t| serde_json::to_value(t.response.stop_reason).ok()).unwrap_or(Value::Null);
            let ended = r
                .as_ref()
                .is_ok_and(|t| serde_json::to_value(t.response.stop_reason).ok().and_then(|v| v.as_str().map(str::to_string)).as_deref() == Some("end_turn"));
            let closed = matches!(r, Err(plyfold_acp::AcpError::Closed(_)));
            match r {
                Ok(turn) => {
                    finish_turn(&inner, &id, &live, &turn.raw["usage"]);
                    let stop = serde_json::to_value(turn.response.stop_reason).ok().and_then(|v| v.as_str().map(str::to_string));
                    inner.emit(EngineEvent::TurnEnded { session_id: id.clone(), stop_reason: stop, error: None, limited });
                }
                Err(e) => {
                    finish_turn(&inner, &id, &live, &Value::Null);
                    inner.notice_err(
                        &id,
                        plyfold_i18n::tr!(
                            "ターンがエラーで終了しました: {e}",
                            "The turn ended with an error: {e}",
                            "轮次因错误而结束：{e}",
                            "El turno terminó con un error: {e}",
                            "O turno terminou com um erro: {e}",
                            "Le tour s'est terminé par une erreur : {e}",
                            "세션이 오류로 끝났습니다: {e}",
                            "Ход закончился с ошибкой: {e}"
                        ),
                    );
                    inner.emit(EngineEvent::TurnEnded { session_id: id.clone(), stop_reason: None, error: Some(e.to_string()), limited });
                }
            }
            if live.closing.load(Ordering::SeqCst) {
                return;
            }
            // Keep the Error status pump sets when the agent exits mid-turn
            if !closed && inner.live(&id).is_ok_and(|registered| Arc::ptr_eq(&registered, &live)) {
                inner.set_status(&id, SessionStatus::Idle);
            }
            // Counted after the session is idle again (the trees were read at the turn's end)
            if let (Some(dir), Some(before), Some(after)) = (turn_dir, before, after)
                && before != after
            {
                record_turn_changes(&inner, &id, dir, before, after).await;
            }
            let engine = Engine { inner };
            // A turn a hook started ends without hooks, so a hook that prompts on every turn cannot loop
            if !engine.took_hook_prompt(&id) && turn_ok && !limited {
                engine.spawn_hooks(&id, plugins::HookEvent::TurnEnd, serde_json::json!({ "stop_reason": turn_stop }));
            }
            if limited {
                if !engine.continue_with_fallback(&id, &text, &attachments, tried).await {
                    engine.schedule_resume(&id, &text, &attachments, &limit_text);
                }
            } else {
                // The prompt got through, or failed for another reason: nothing waits on a limit any more
                engine.inner.resumes.lock().unwrap().remove(&id);
                if ended {
                    engine.after_turn(&id, &text).await;
                }
            }
        });
        Ok(())
    }

    /// Cancel. Pending permission requests are answered with "cancelled" (per the ACP spec)
    pub async fn cancel(&self, id: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        elicitation::cancel_forms(&self.inner, id, &live).await;
        let pending = take_permissions(&live, |_| true);
        live.watchdog_changed.notify_one();
        answer_permissions(&self.inner, id, &live, pending, |_| None).await?;
        {
            let mut stage = live.prompt_stage.lock().unwrap();
            if *stage == 0 {
                // The prompt has not gone out: the turn ends as cancelled without sending it
                *stage = 2;
                return Ok(());
            }
        }
        live.client.cancel(&live.sid()).await?;
        Ok(())
    }
}

pub(crate) struct StartingTurn {
    inner: Arc<Inner>,
    id: String,
}

impl Drop for StartingTurn {
    fn drop(&mut self) {
        self.inner.starting_turns.lock().unwrap().remove(&self.id);
    }
}

/// Keep the main agent's background tasks (async tasks other than turns) that are still running
pub(crate) fn track_task(live: &Live, update: &Value) {
    let Some(task) = update["asyncTaskId"].as_str().filter(|t| !t.is_empty()) else { return };
    let running = match update["sessionUpdate"].as_str() {
        Some("async_task_spawned") => update["taskType"] != "turn",
        Some("async_task_state_update") => match update["state"].as_str() {
            Some("completed" | "failed" | "stopped") => false,
            Some("running" | "paused") => live.autonomous_turn.lock().unwrap().as_deref() != Some(task),
            _ => return,
        },
        _ => return,
    };
    let mut tasks = live.tasks.lock().unwrap();
    if running {
        tasks.insert(task.to_string());
    } else {
        tasks.remove(task);
    }
}

/// A prompt from the person goes in even while the agent is in a turn it started by itself. Such a turn can hang
/// (claude-agent-acp started one on reopening a session to deliver an old background-task notice, and never ended it),
/// and refusing every prompt until it ends left the session unusable. It is ended here as stopped; the agent queues the
/// prompt behind it if it is still working, and its own end, arriving later, is ignored
pub(crate) fn yield_autonomous_turn(inner: &Arc<Inner>, id: &str, live: &Live) {
    if live.autonomous_turn.lock().unwrap().take().is_none() {
        return;
    }
    live.in_turn.store(false, Ordering::SeqCst);
    live.stalled.store(false, Ordering::SeqCst);
    live.watchdog_changed.notify_one();
    finish_turn(inner, id, live, &Value::Null);
    inner.emit(EngineEvent::TurnEnded { session_id: id.to_string(), stop_reason: Some("cancelled".into()), error: None, limited: false });
    if !live.closing.load(Ordering::SeqCst) {
        inner.set_status(id, SessionStatus::Idle);
    }
}

/// A conversation copied while its original has background work gets a notice about that work, and Claude Code answers
/// the notice with a turn of its own: a side chat nobody has written in yet starts thinking, spends usage and can
/// hang. Such a turn is stopped at the agent and kept out of the window and the history. Returns whether the update
/// belongs to one, so the caller skips it
pub(crate) async fn drop_copied_turn(inner: &Arc<Inner>, id: &str, live: &Live, acp_sid: &str, update: &Value) -> bool {
    let task = update["asyncTaskId"].as_str().unwrap_or_default();
    match update["sessionUpdate"].as_str() {
        Some("async_task_spawned") if update["taskType"] == "turn" && !task.is_empty() => {
            if !live.unprompted_copy.load(Ordering::SeqCst) || live.in_turn.load(Ordering::SeqCst) {
                return false;
            }
            let first = live.dropped_turn.lock().unwrap().replace(task.to_string()).is_none();
            if first {
                let _ = inner.store.append_event(id, EventKind::Note, REPLAY_BEGIN);
            }
            let _ = live.client.cancel(acp_sid).await;
            true
        }
        Some("async_task_state_update") => {
            let ended = {
                let mut dropped = live.dropped_turn.lock().unwrap();
                if task.is_empty() || dropped.as_deref() != Some(task) {
                    return false;
                }
                let ended = matches!(update["state"].as_str(), Some("completed" | "failed" | "stopped"));
                if ended {
                    *dropped = None;
                }
                ended
            };
            if ended {
                let _ = inner.store.append_event(id, EventKind::Note, REPLAY_END);
            }
            true
        }
        Some("agent_message_chunk" | "agent_thought_chunk" | "user_message_chunk" | "tool_call" | "tool_call_update" | "plan") => {
            live.dropped_turn.lock().unwrap().is_some()
        }
        _ => false,
    }
}

/// A prompt goes to the session: from here on the agent may start turns of its own, and what it sends is shown
pub(crate) fn copy_prompted(inner: &Inner, id: &str, live: &Live) {
    live.unprompted_copy.store(false, Ordering::SeqCst);
    if live.dropped_turn.lock().unwrap().take().is_some() {
        let _ = inner.store.append_event(id, EventKind::Note, REPLAY_END);
    }
}

/// A turn the agent starts without a prompt arrives as an async task of type "turn" (claude-agent-acp's autonomous
/// turns), and its end as that task's terminal state. Treat it as a turn: working with the turn clock running, then a
/// turn end, so the window shows what is going on and queued messages wait for it
pub(crate) fn autonomous_turn(inner: &Arc<Inner>, id: &str, live: &Live, update: &Value) {
    let task = update["asyncTaskId"].as_str().unwrap_or_default();
    match update["sessionUpdate"].as_str() {
        Some("async_task_spawned") if update["taskType"] == "turn" && !task.is_empty() => {
            // A prompted turn already shows as one
            if live.in_turn.swap(true, Ordering::SeqCst) {
                return;
            }
            live.running_tools.lock().unwrap().clear();
            *live.autonomous_turn.lock().unwrap() = Some(task.to_string());
            let clock = TurnClock::new();
            live.info.lock().unwrap().live = Some(clock.live());
            *live.clock.lock().unwrap() = Some(clock);
            live.turn_text.lock().unwrap().clear();
            inner.set_status(id, SessionStatus::Working);
            emit_info(inner, id, live);
            live.watchdog_changed.notify_one();
        }
        Some("async_task_state_update") if !task.is_empty() => {
            let state = update["state"].as_str();
            if !matches!(state, Some("completed" | "failed" | "stopped")) {
                return;
            }
            {
                let mut current = live.autonomous_turn.lock().unwrap();
                if current.as_deref() != Some(task) {
                    return;
                }
                *current = None;
            }
            live.in_turn.store(false, Ordering::SeqCst);
            live.stalled.store(false, Ordering::SeqCst);
            live.watchdog_changed.notify_one();
            finish_turn(inner, id, live, &Value::Null);
            let (stop_reason, error) = match state {
                Some("failed") => (None, Some(update["summary"].as_str().unwrap_or("The turn failed").to_string())),
                Some("stopped") => (Some("cancelled".to_string()), None),
                _ => (Some("end_turn".to_string()), None),
            };
            inner.emit(EngineEvent::TurnEnded { session_id: id.to_string(), stop_reason, error, limited: false });
            if !live.closing.load(Ordering::SeqCst) {
                inner.set_status(id, SessionStatus::Idle);
            }
        }
        _ => {}
    }
}

/// Reading the folder before or after a turn gives up after this long (the turn's changes are then not shown)
const TURN_TREE_TIMEOUT: Duration = Duration::from_secs(3);

/// The folder a turn's changes are read from: the session's worktree, or the folder it works in directly. None for
/// conversations and side chats
pub(crate) fn turn_dir(inner: &Inner, id: &str) -> Option<PathBuf> {
    let rec = inner.store.get_session(id).ok()?;
    if rec.chat || rec.side_of.is_some() {
        return None;
    }
    rec.worktree_path.or(rec.repo_path).map(PathBuf::from)
}

/// The folder as a git tree, or None when it is not in a repository, is a worktree whose `.git` was changed or takes
/// too long to read
async fn turn_tree(inner: &Arc<Inner>, dir: Option<PathBuf>) -> Option<String> {
    let (inner, dir) = (inner.clone(), dir?);
    let task = tokio::task::spawn_blocking(move || {
        verify_folder(&inner, &dir).ok()?;
        plyfold_worktree::turns::tree(&dir).ok()
    });
    tokio::time::timeout(TURN_TREE_TIMEOUT, task).await.ok()?.ok()?
}

/// Note what a turn changed: kept in the session's log (so the transcript shows it after a restart) and sent to the
/// window. The trees are kept from git gc for as long as the session exists
async fn record_turn_changes(inner: &Arc<Inner>, id: &str, dir: PathBuf, before: String, after: String) {
    let session = id.to_string();
    let (b, a) = (before.clone(), after.clone());
    let counted = tokio::task::spawn_blocking(move || {
        let diff = plyfold_worktree::turns::changes(&dir, &b, &a, false, Default::default()).ok()?;
        let _ = plyfold_worktree::turns::keep(&dir, &session, &[&b, &a]);
        let added: u64 = diff.files.iter().map(|f| f.added as u64).sum();
        let removed: u64 = diff.files.iter().map(|f| f.removed as u64).sum();
        Some((diff.files.len(), added, removed))
    })
    .await;
    let Ok(Some((files, added, removed))) = counted else { return };
    if files == 0 {
        return;
    }
    let changes = serde_json::json!({ "before": before, "after": after, "files": files, "added": added, "removed": removed });
    let _ = inner.store.append_event(id, EventKind::TurnChanges, &changes.to_string());
    let mut update = changes;
    update["sessionUpdate"] = Value::from("plyfold_turn_changes");
    inner.emit(EngineEvent::Update { session_id: id.into(), update });
}

pub(crate) fn finish_turn(inner: &Inner, id: &str, live: &Live, usage: &Value) {
    let Some(clock) = live.clock.lock().unwrap().take() else { return };
    live.info.lock().unwrap().finish_turn(clock.finish(usage));
    emit_info(inner, id, live);
}
