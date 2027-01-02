//! A running agent: its connection and what Plyfold keeps about it while it runs, and the policy for its kind of
//! session

use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};

use plyfold_acp::AcpClient;
use plyfold_store::SessionRecord;

use crate::info::TurnClock;
use crate::permissions::{Announced, Pending};
use crate::subagents::SubagentEntry;
use crate::{Attachment, EngineEvent, Inner, SessionInfo, elicitation};

pub(crate) struct Live {
    pub(crate) client: AcpClient,
    pub(crate) antigravity: bool,
    pub(crate) acp_sid: Mutex<String>,
    /// canonical child ACP session_id → latest subagent state & routing metadata (O(1) routing)
    pub(crate) subagents: Mutex<HashMap<String, SubagentEntry>>,
    /// permission_id → the request waiting for an answer
    pub(crate) permissions: Mutex<HashMap<String, Pending>>,
    /// Delegate calls with full access the person allowed this turn on the agent's own card, each for one call
    pub(crate) agreed_delegates: Mutex<Vec<crate::delegate::DelegateRequest>>,
    /// The mode Plyfold last put the session in: the person's choice, or the profile's. What the agent reports is only shown
    pub(crate) chosen_mode: Mutex<Option<String>>,
    pub(crate) forms: Mutex<HashMap<String, elicitation::PendingForm>>,
    pub(crate) last_activity: Mutex<Instant>,
    pub(crate) watchdog_changed: tokio::sync::Notify,
    pub(crate) in_turn: AtomicBool,
    /// Where the current turn's prompt is: 0 not sent yet (the folder is being read), 1 sent, 2 cancelled before it
    /// was sent. A cancel that comes before the prompt is sent ends the turn instead of reaching an idle agent
    pub(crate) prompt_stage: Mutex<u8>,
    /// Accepted follow-ups and the acknowledgement currently being awaited for this turn.
    pub(crate) turn_followups: tokio::sync::Mutex<Vec<(String, Vec<Attachment>)>>,
    pub(crate) stalled: AtomicBool,
    pub(crate) closing: AtomicBool,
    /// Number of AgentMessages the pump has finished processing (compared against a barrier)
    pub(crate) processed: AtomicU64,
    pub(crate) progress: tokio::sync::Notify,
    pub(crate) info: Mutex<SessionInfo>,
    pub(crate) clock: Mutex<Option<TurnClock>>,
    pub(crate) last_live_emit: Mutex<Instant>,
    /// True while session/load is resending the conversation history. Those updates are recorded and still update
    /// SessionInfo, but are not sent to the UI: it already has the conversation from the event log, and showing the
    /// resend would duplicate it and push the message being sent above the earlier output
    pub(crate) replaying: AtomicBool,
    /// False while launch() is opening the session and restoring saved model/effort. While false, pump still applies
    /// updates to live.info, but defers emitting EngineEvent::Info and writing back to SQLite so agent startup
    /// defaults (e.g. Claude Code resetting to Opus on session/load) never clobber saved choices or infoCache
    pub(crate) ready: AtomicBool,
    /// Saved (model, effort) still waiting to be applied if the agent did not provide configOptions during launch
    pub(crate) pending_restore: Mutex<(Option<String>, Option<String>)>,
    /// The start of this turn's answer, to tell a rate or usage limit reported as a message (see hit_limit)
    pub(crate) turn_text: Mutex<String>,
    /// While Plyfold asks the agent something for itself (a context breakdown), the answer collects here and the turn
    /// stays out of the transcript
    pub(crate) quiet: Mutex<Option<String>>,
    /// A turn the agent started on its own (Claude Code, woken by a background task or an event), by the async task
    /// that stands for it. While it runs the session works like in a prompted turn
    pub(crate) autonomous_turn: Mutex<Option<String>>,
    /// A copy of another conversation (a fork or a side chat) that has not been given a prompt yet. The agent has
    /// nothing to do in it, so a turn it starts there by itself is stopped (see drop_copied_turn)
    pub(crate) unprompted_copy: AtomicBool,
    /// The async task of the turn being stopped that way. Until it ends, what it sends is not shown
    pub(crate) dropped_turn: Mutex<Option<String>>,
    /// Background tasks of the main agent (async tasks other than turns) that have not ended. Stopping the agent
    /// would end them, so the session is not suspended while any run
    pub(crate) tasks: Mutex<HashSet<String>>,
    /// The kind and tool name each tool call was announced with, by toolCallId. Some agents (Claude Code) leave
    /// both out of the permission request that follows, and the approval policies need them
    pub(crate) tool_calls: Mutex<HashMap<String, Announced>>,
    /// The tool calls of this turn that have not ended, by toolCallId. A command can say nothing until it is done, so
    /// silence while one runs does not count as a stall
    pub(crate) running_tools: Mutex<HashSet<String>>,
    /// Folders other than its own that commands let through may have left the agent's shell in
    pub(crate) shell_dirs: Mutex<Vec<std::path::PathBuf>>,
    /// Permission policy for this session kind
    pub(crate) policy: Policy,
    /// The mailbox token handed to this agent; released when the agent stops
    pub(crate) mailbox_token: Mutex<Option<String>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Policy {
    /// Normal repository coding session
    Coding,
    /// Everyday conversation (chat folder + artifacts auto-allowed in Auto mode; commands/external ask)
    Chat,
    /// Side chat: answers from the conversation, without tools (see side_tools); declines all permission requests
    SideChat,
    /// Background automatic reviewer (non-interactive; declines all permission requests)
    DeclineAll,
}

impl Policy {
    pub(crate) fn of(rec: &SessionRecord) -> Self {
        if rec.review {
            Policy::DeclineAll
        } else if rec.side_of.is_some() {
            Policy::SideChat
        } else if rec.chat {
            Policy::Chat
        } else {
            Policy::Coding
        }
    }

    pub(crate) fn locks_mode(self) -> bool {
        !matches!(self, Policy::Coding)
    }
}

impl Live {
    /// Wait until the pump has processed every AgentMessage up to the barrier (with a safety timeout)
    pub(crate) async fn wait_processed(&self, barrier: u64) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let notified = self.progress.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.processed.load(Ordering::SeqCst) >= barrier || Instant::now() >= deadline {
                return;
            }
            let _ = tokio::time::timeout(Duration::from_millis(200), notified).await;
        }
    }

    pub(crate) fn touch(&self) {
        *self.last_activity.lock().unwrap() = Instant::now();
    }
    /// Keep track of the tool calls that run
    pub(crate) fn follow_tool(&self, update: &serde_json::Value) {
        if !matches!(update["sessionUpdate"].as_str(), Some("tool_call" | "tool_call_update")) {
            return;
        }
        let Some(id) = update["toolCallId"].as_str() else { return };
        let mut running = self.running_tools.lock().unwrap();
        match update["status"].as_str() {
            Some("pending" | "in_progress") => {
                running.insert(id.to_owned());
            }
            Some(_) if running.remove(id) && running.is_empty() => self.watchdog_changed.notify_one(),
            _ => {}
        }
    }
    pub(crate) fn sid(&self) -> String {
        self.acp_sid.lock().unwrap().clone()
    }
}

pub(crate) fn emit_info(inner: &Inner, id: &str, live: &Live) {
    let mut info = live.info.lock().unwrap().clone();
    info.mode_locked = live.policy.locks_mode() || inner.workflow_access.lock().unwrap().contains_key(id);
    inner.emit(EngineEvent::Info { session_id: id.into(), info: Box::new(info) });
}
