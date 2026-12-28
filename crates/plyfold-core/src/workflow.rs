//! Workflows: an agent hands Plyfold a JavaScript program (the `run_workflow` tool of the plyfold-mailbox MCP
//! server). The person allows it from the workflow card; then the program runs in `plyfold-workflow`'s isolated
//! runtime, starts sessions with `plyfold.agent`, and its return value comes back to the session that asked as a
//! message. Every session it starts is an ordinary session, the child of the asking one (`delegate_of`), so the
//! window shows it like a delegated one.
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use plyfold_store::{Access, AuditEntry, SessionStatus, ToolActivity, WorkflowGovernance, WorkflowRecord, WorkflowStatus, now_ms};
use plyfold_workflow::{Host, Limits, Outcome, StopHandle};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use crate::{CoreError, Engine, EngineEvent, Inner, StartSession};

mod calls;
mod dry_run;
pub(crate) mod files;
mod host;
mod sessions;

mod ultra;
pub use ultra::{ORCHESTRATOR_INSTRUCTIONS, ORCHESTRATOR_TOOLS, UltraRequest};

use calls::{NO_SESSIONS, checked_answer, entry_size, no_profile, starts_sessions};
use dry_run::{DryRunHost, dry_run};
use host::EngineHost;

/// Sessions one workflow may start
pub const MAX_SESSIONS: usize = 50;
pub const DEFAULT_CONCURRENCY: u32 = 4;
pub const MAX_CONCURRENCY: u32 = 8;
/// What the result may take up in the asking agent's context; read_result gives the rest
const MAX_RESULT: usize = crate::delegate::MAX_ANSWER;
/// How long run_workflow waits for the person to allow the workflow, by what the asking agent tolerates
pub const APPROVAL_WAIT_LONG: Duration = Duration::from_secs(600);
pub const APPROVAL_WAIT_SHORT: Duration = Duration::from_secs(50);
/// What a workflow keeps of each prompt for its card
const PROMPT_SHOWN: usize = 2_000;
const MAX_INPUTS: usize = 100_000;
const MAX_TITLE: usize = 80;
/// The largest result kept (the asking agent gets MAX_RESULT of it at first, the rest through read_result)
const MAX_STORED_RESULT: usize = 1024 * 1024;
/// Progress (phase, log) is saved and sent at most this often; other changes at once
const PROGRESS_SAVE: Duration = Duration::from_millis(250);
/// Audit lines kept per workflow (the oldest go first)
const MAX_AUDIT: usize = 1000;

fn clip(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let cut = (0..=max).rev().find(|i| text.is_char_boundary(*i)).unwrap_or(0);
    format!("{}…", &text[..cut])
}

#[derive(Debug, Clone, Deserialize)]
pub struct WorkflowRequest {
    pub script: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub inputs: Option<Value>,
    /// The profile `plyfold.agent` uses when a call names none (default: the asking session's)
    #[serde(default)]
    pub profile: Option<String>,
    #[serde(default)]
    pub concurrency: Option<u32>,
    /// What its sessions may do without asking: "read", "edit" (default) or "commands". The person can change it
    #[serde(default)]
    pub access: Option<Access>,
    /// Profiles plyfold.agent may use (default: any)
    #[serde(default)]
    pub profiles: Option<Vec<String>>,
    /// Sessions it may start (default and most: 50)
    #[serde(default)]
    pub max_sessions: Option<u32>,
    /// Tokens its sessions may use in all
    #[serde(default)]
    pub budget_tokens: Option<u64>,
    /// Commands `plyfold.run` may run (tests, builds), shown to the person before they allow the workflow
    #[serde(default)]
    pub commands: Option<Vec<String>>,
}

/// The limits an agent proposes for a workflow, before they are checked
struct Proposed {
    default_profile: Option<String>,
    /// Whether the default profile must be one of `profiles` (a script's default is; an orchestrator's need not be)
    default_in_profiles: bool,
    access: Option<Access>,
    profiles: Option<Vec<String>>,
    max_sessions: Option<u32>,
    budget_tokens: Option<u64>,
    commands: Option<Vec<String>>,
    /// The person filled in the request themselves, rather than an agent
    by_person: bool,
}

/// What an agent is told when it asks for the level only the person can choose
pub(crate) const PERSON_ONLY: &str = "Only the person can choose unrestricted access, so nothing was started. Ask for full_access at most.";

/// A workflow that was allowed and has not finished
pub(crate) struct Running {
    stop: StopHandle,
    record: Mutex<WorkflowRecord>,
    slots: Arc<Semaphore>,
    /// When the record was last saved and sent, and whether a later save is already planned
    saved_at: Mutex<Instant>,
    save_planned: AtomicBool,
    /// Why Plyfold stopped it (the budget), shown as its error
    stopped_because: Mutex<Option<String>>,
    /// Where the person's answer goes while `plyfold.ask` waits
    answer: Mutex<Option<tokio::sync::oneshot::Sender<Value>>>,
    /// The size of each shared value as JSON, so a change is checked without writing out the whole state
    state_sizes: Mutex<HashMap<String, usize>>,
    /// Tokens counted so far for the budget, by session, and where each count got to in the session's log. Held
    /// while counting, so two turns that end at once do not count the same results twice
    tokens: Arc<Mutex<HashMap<String, (plyfold_store::ResultCursor, u64)>>>,
    /// What an Ultra Workflow keeps in memory (unused by a script's)
    ultra: ultra::UltraRun,
}

impl Running {
    fn new(record: WorkflowRecord) -> Self {
        Self {
            stop: StopHandle::default(),
            slots: Arc::new(Semaphore::new(record.concurrency as usize)),
            state_sizes: Mutex::new(record.state.iter().map(|(k, v)| (k.clone(), entry_size(k, v))).collect()),
            record: Mutex::new(record),
            saved_at: Mutex::new(Instant::now()),
            save_planned: AtomicBool::new(false),
            stopped_because: Mutex::new(None),
            answer: Mutex::new(None),
            tokens: Arc::default(),
            ultra: ultra::UltraRun::default(),
        }
    }
}

pub(crate) type Registry = Mutex<HashMap<String, Arc<Running>>>;

fn refused(reason: &str) -> CoreError {
    CoreError::SessionMessage(reason.to_string())
}

/// A record as the window gets it: the script and inputs only while it waits to be allowed (they can be long)
/// What the window shows of a result at most (the asking agent reads the whole of it with read_result)
const RESULT_SHOWN: usize = 64 * 1024;

pub(crate) fn shown(mut w: WorkflowRecord) -> WorkflowRecord {
    if w.status != WorkflowStatus::Pending {
        w.script.clear();
        w.inputs = Value::Null;
    }
    if let Some(result) = &w.result {
        let text = match result {
            Value::String(s) => s.clone(),
            other => serde_json::to_string_pretty(other).unwrap_or_default(),
        };
        if text.len() > RESULT_SHOWN {
            w.result =
                Some(Value::String(format!("{}\n\n[{} bytes in all; the asking session can read the whole result]", clip(&text, RESULT_SHOWN), text.len())));
        }
    }
    w
}

impl Engine {
    /// Record an agent's request; nothing runs until the person allows it
    pub async fn request_workflow(&self, parent: &str, req: WorkflowRequest) -> Result<WorkflowRecord, CoreError> {
        let proposed = Proposed {
            default_profile: req.profile.clone(),
            default_in_profiles: true,
            access: req.access,
            profiles: req.profiles.clone(),
            max_sessions: req.max_sessions,
            budget_tokens: req.budget_tokens,
            commands: req.commands.clone(),
            by_person: false,
        };
        let asking = self.store().get_session(parent)?;
        self.check_asking(&asking)?;
        if req.script.trim().is_empty() || req.script.len() > plyfold_workflow::MAX_SCRIPT {
            return Err(refused(&format!("The script is empty or longer than {} bytes.", plyfold_workflow::MAX_SCRIPT)));
        }
        // A script that starts no session only inspects the API, which the tool's description already gives in full:
        // refuse it before it reaches the person
        if !starts_sessions(&req.script) {
            return Err(refused(NO_SESSIONS));
        }
        if req.inputs.as_ref().is_some_and(|i| i.to_string().len() > MAX_INPUTS) {
            return Err(refused(&format!("inputs is longer than {MAX_INPUTS} bytes as JSON.")));
        }
        let governance = self.proposed_governance(parent, proposed)?;
        // A script with a mistake is sent back to the agent before the person sees it, with nothing recorded
        let inner = self.inner.clone();
        let stub = DryRunHost::new(Arc::new(move |p: &str| inner.profile_exists(p)), &asking.profile, req.profile.clone(), governance.clone());
        if let Err(error) = dry_run(&req.script, req.inputs.clone().unwrap_or(Value::Null), stub).await {
            return Err(refused(&format!(
                "The script failed a check Plyfold runs before showing a workflow to the person, so they were not asked and nothing ran: {}. Fix the script and call run_workflow again.",
                error.trim_end_matches('.')
            )));
        }
        let record = WorkflowRecord {
            id: format!("w{}", crate::mailbox::token().unwrap_or_default()),
            session_id: parent.to_string(),
            title: req.title.filter(|t| !t.trim().is_empty()).map(|t| t.chars().take(MAX_TITLE).collect()).unwrap_or_else(|| "Workflow".into()),
            script: req.script,
            inputs: req.inputs.unwrap_or(Value::Null),
            profile: req.profile,
            concurrency: req.concurrency.unwrap_or(DEFAULT_CONCURRENCY).clamp(1, MAX_CONCURRENCY),
            status: WorkflowStatus::Pending,
            phase: None,
            log: Vec::new(),
            agents: Vec::new(),
            result: None,
            error: None,
            created_at: now_ms(),
            finished_at: None,
            governance,
            audit: Vec::new(),
            tokens: 0,
            question: None,
            state: Default::default(),
            ultra: None,
        };
        self.store().insert_workflow(&record)?;
        self.inner.emit(EngineEvent::Workflow { workflow: Arc::new(shown(record.clone())) });
        Ok(record)
    }

    /// Whether `asking` may run a workflow at all
    fn check_asking(&self, asking: &plyfold_store::SessionRecord) -> Result<(), CoreError> {
        if asking.side_of.is_some() || asking.trashed_at.is_some() || asking.chat {
            return Err(refused("Only a coding session can run a workflow."));
        }
        if asking.delegate_of.is_some() {
            return Err(refused("A session started by delegate or a workflow cannot run a workflow."));
        }
        if asking.repo_path.is_none() {
            return Err(refused("A workflow needs a repository."));
        }
        Ok(())
    }

    /// The limits an agent proposed, checked: known profiles, a bounded list of one-line commands, and no other
    /// request of the session waiting for the person
    fn proposed_governance(&self, parent: &str, p: Proposed) -> Result<WorkflowGovernance, CoreError> {
        if !p.by_person && p.access.is_some_and(|a| !a.agents_may_ask()) {
            return Err(refused(PERSON_ONLY));
        }
        if let Some(profile) = &p.default_profile {
            self.workflow_profile_exists(profile)?;
        }
        let profiles = p.profiles.unwrap_or_default();
        if profiles.len() > 20 {
            return Err(refused("profiles lists at most 20 profiles."));
        }
        for profile in &profiles {
            self.workflow_profile_exists(profile)?;
        }
        let mut commands: Vec<String> = Vec::new();
        for command in p.commands.unwrap_or_default() {
            let command = command.trim().to_string();
            if command.is_empty() || command.len() > MAX_COMMAND || command.contains('\n') {
                return Err(refused(&format!("Each command is one line of 1 to {MAX_COMMAND} bytes.")));
            }
            if !commands.contains(&command) {
                commands.push(command);
            }
        }
        if commands.len() > MAX_COMMANDS {
            return Err(refused(&format!("commands lists at most {MAX_COMMANDS} commands.")));
        }
        if p.default_in_profiles
            && let Some(default) = &p.default_profile
            && !profiles.is_empty()
            && !profiles.contains(default)
        {
            return Err(refused("profile must be one of profiles."));
        }
        // One request at a time: each waits for the person and holds a mailbox connection meanwhile
        if self.store().workflows_of(parent)?.iter().any(|w| w.status == WorkflowStatus::Pending) {
            return Err(refused("A workflow of this session is already waiting to be allowed; wait for the person's answer."));
        }
        Ok(WorkflowGovernance {
            access: p.access.unwrap_or_default(),
            profiles,
            max_sessions: p.max_sessions.unwrap_or(MAX_SESSIONS as u32).clamp(1, MAX_SESSIONS as u32),
            budget_tokens: p.budget_tokens.filter(|b| *b > 0),
            commands,
        })
    }

    /// The workflows a session asked for, oldest first
    /// Every Ultra Workflow, for the list of sessions
    pub fn ultra_runs(&self) -> Result<Vec<plyfold_store::UltraRun>, CoreError> {
        Ok(self.store().ultra_runs()?)
    }

    pub fn rename_workflow(&self, id: &str, title: &str) -> Result<(), CoreError> {
        let title: String = title.trim().chars().take(MAX_TITLE).collect();
        if title.is_empty() {
            return Err(refused("The name is empty."));
        }
        self.store().rename_workflow(id, &title)?;
        let running = self.inner.workflows.lock().unwrap().get(id).cloned();
        match running {
            Some(running) => self.change_workflow(&running, |w| w.title = title),
            None => self.inner.emit(EngineEvent::Workflow { workflow: Arc::new(shown(self.store().get_workflow(id)?)) }),
        }
        Ok(())
    }

    pub fn workflows(&self, session: &str) -> Result<Vec<WorkflowRecord>, CoreError> {
        Ok(self.store().workflows_of(session)?.into_iter().map(shown).collect())
    }

    /// How long a run_workflow call may wait for the person to allow it: as long as the asking agent waits for a tool
    /// (Claude Code waits long; Codex gives up after a minute, and others are assumed to be as strict)
    pub fn approval_wait(&self, parent: &str) -> Duration {
        match self.store().get_session(parent) {
            Ok(rec) if rec.agent.contains("claude") => APPROVAL_WAIT_LONG,
            _ => APPROVAL_WAIT_SHORT,
        }
    }

    /// Wait until the person allows or declines the workflow, or `wait` passes; its status then
    pub async fn await_workflow_decision(&self, id: &str, wait: Duration) -> Result<WorkflowStatus, CoreError> {
        // Listen before looking, so a decision between the two is not missed
        let mut events = self.subscribe();
        let status = self.workflow(id)?.status;
        if status != WorkflowStatus::Pending {
            return Ok(status);
        }
        let decided = tokio::time::timeout(wait, async {
            loop {
                match events.recv().await {
                    Ok(EngineEvent::Workflow { workflow }) if workflow.id == id && workflow.status != WorkflowStatus::Pending => {
                        return Some(workflow.status);
                    }
                    Ok(_) => {}
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let status = self.workflow(id).map(|w| w.status).unwrap_or(WorkflowStatus::Pending);
                        if status != WorkflowStatus::Pending {
                            return Some(status);
                        }
                    }
                    Err(_) => return None,
                }
            }
        })
        .await;
        Ok(decided.ok().flatten().unwrap_or(WorkflowStatus::Pending))
    }

    pub fn workflow(&self, id: &str) -> Result<WorkflowRecord, CoreError> {
        Ok(self.store().get_workflow(id)?)
    }

    /// The person allowed it, with the access they chose (default: what the agent asked for): run the program
    pub fn approve_workflow(&self, id: &str, access: Option<Access>) -> Result<(), CoreError> {
        let mut record = self.store().get_workflow(id)?;
        // Only one answer counts, whichever button it came from
        if record.status != WorkflowStatus::Pending || !self.store().transition_workflow(id, WorkflowStatus::Pending, WorkflowStatus::Running)? {
            return Err(refused("This workflow is not waiting to be allowed."));
        }
        record.status = WorkflowStatus::Running;
        if let Some(access) = access {
            record.governance.access = access;
        }
        if let Some(u) = record.ultra.as_mut() {
            u.deadline_at = Some(now_ms() + ultra::TIME_LIMIT.as_millis() as i64);
        }
        let g = &record.governance;
        let budget = g.budget_tokens.map(|b| format!(", budget {b} tokens")).unwrap_or_default();
        let profiles = if g.profiles.is_empty() { String::new() } else { format!(", profiles {}", g.profiles.join(" ")) };
        let commands = if g.commands.is_empty() { String::new() } else { format!(", commands {}", g.commands.join("; ")) };
        let text = format!("access {}, at most {} sessions{budget}{profiles}{commands}", g.access.as_str(), g.max_sessions);
        push_audit(&mut record, "allowed", None, text);
        let running = Arc::new(Running::new(record.clone()));
        self.inner.workflows.lock().unwrap().insert(id.to_string(), running.clone());
        let (script, inputs) = (std::mem::take(&mut record.script), std::mem::take(&mut record.inputs));
        let record = WorkflowRecord { script: script.clone(), inputs: inputs.clone(), ..record };
        self.save_workflow(record);

        let engine = self.clone();
        if running.record.lock().unwrap().ultra.is_some() {
            // An orchestrator session plans and runs the work instead of a script
            tokio::spawn(async move { engine.run_ultra(running, None).await });
            return Ok(());
        }
        tokio::spawn(async move {
            let host: Arc<dyn Host> = Arc::new(EngineHost { engine: engine.clone(), running: running.clone(), handle: tokio::runtime::Handle::current() });
            let stop = running.stop.clone();
            // QuickJS is not Send: the program gets a thread and a runtime of its own; sessions run on the engine's
            let outcome = tokio::task::spawn_blocking(move || {
                let rt = tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?;
                Ok::<Outcome, String>(rt.block_on(plyfold_workflow::run(&script, inputs, host, Limits::default(), stop)))
            })
            .await
            .map_err(|e| e.to_string())
            .and_then(|r| r)
            .unwrap_or_else(Outcome::Failed);
            engine.finish_workflow(&running, outcome).await;
        });
        Ok(())
    }

    /// The person declined it
    pub async fn deny_workflow(&self, id: &str) -> Result<(), CoreError> {
        let mut record = self.store().get_workflow(id)?;
        if record.status != WorkflowStatus::Pending || !self.store().transition_workflow(id, WorkflowStatus::Pending, WorkflowStatus::Denied)? {
            return Err(refused("This workflow is not waiting to be allowed."));
        }
        record.status = WorkflowStatus::Denied;
        record.finished_at = Some(now_ms());
        self.save_workflow(record.clone());
        self.hand_back_workflow(&record).await;
        Ok(())
    }

    /// The person answered the question the program asked: a choice's label, several labels when it allows that, or
    /// their own words when it accepts them
    pub fn answer_workflow(&self, id: &str, answer: Value) -> Result<(), CoreError> {
        let running = self.inner.workflows.lock().unwrap().get(id).cloned();
        let Some(running) = running else { return Err(refused("This workflow is not waiting for an answer.")) };
        let Some(question) = running.record.lock().unwrap().question.clone() else {
            return Err(refused("This workflow is not waiting for an answer."));
        };
        let answer = checked_answer(&question, answer).map_err(|e| refused(&e))?;
        let Some(sender) = running.answer.lock().unwrap().take() else {
            return Err(refused("This workflow is not waiting for an answer."));
        };
        let text = match &answer {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        self.change_workflow(&running, |w| {
            w.question = None;
            push_audit(w, "answered", None, text);
        });
        let _ = sender.send(answer);
        Ok(())
    }

    /// The running workflow a session belongs to, if it was started by one
    /// Whether a workflow runs this session, so its turns are the workflow's to report
    pub fn in_workflow(&self, session: &str) -> bool {
        self.inner.workflow_access.lock().unwrap().get(session).is_some_and(|(_, workflow)| workflow.is_some())
    }

    pub(crate) fn workflow_of_session(&self, session: &str) -> Option<Arc<Running>> {
        let id = self.inner.workflow_access.lock().unwrap().get(session).and_then(|(_, id)| id.clone())?;
        self.inner.workflows.lock().unwrap().get(&id).cloned()
    }

    /// Stop the program and every session it started that is still working
    pub async fn stop_workflow(&self, id: &str) -> Result<(), CoreError> {
        let running = self.inner.workflows.lock().unwrap().get(id).cloned();
        let Some(running) = running else {
            // It may have ended just before: there is nothing left to stop
            if self.store().get_workflow(id)?.status.finished() {
                return Ok(());
            }
            // Not running: a pending one is declined
            return self.deny_workflow(id).await;
        };
        self.wind_down(&running).await;
        Ok(())
    }

    /// Nothing more starts, and the sessions still working stop: when the program ends or is stopped. Calls waiting for
    /// a place give up, and sessions still starting see the stop before their prompt goes out
    async fn wind_down(&self, running: &Running) {
        running.stop.stop();
        running.answer.lock().unwrap().take();
        running.slots.close();
        let sessions: Vec<String> = running.record.lock().unwrap().agents.iter().filter(|a| !a.queued()).map(|a| a.session.clone()).collect();
        for session in sessions {
            if let Ok(rec) = self.store().get_session(&session)
                && matches!(rec.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission)
            {
                let _ = self.cancel(&session).await;
            }
        }
    }

    fn workflow_profile_exists(&self, profile: &str) -> Result<(), CoreError> {
        if self.inner.profile_exists(profile) { Ok(()) } else { Err(refused(&no_profile(profile))) }
    }

    fn save_workflow(&self, record: WorkflowRecord) {
        if let Err(e) = self.store().update_workflow(&record) {
            tracing::warn!("cannot save workflow: {e}");
        }
        self.inner.emit(EngineEvent::Workflow { workflow: Arc::new(shown(record)) });
    }

    fn change_workflow(&self, running: &Running, change: impl FnOnce(&mut WorkflowRecord)) {
        let record = {
            let mut record = running.record.lock().unwrap();
            change(&mut record);
            record.clone()
        };
        // Something still ending from before the person carried it on: the record is the newer run's now
        if self.inner.workflows.lock().unwrap().get(&record.id).is_some_and(|now| !std::ptr::eq(Arc::as_ptr(now), running)) {
            return;
        }
        *running.saved_at.lock().unwrap() = Instant::now();
        self.save_workflow(record);
    }

    /// A change that may come often (progress): saved and sent at most every PROGRESS_SAVE, the latest state winning
    fn change_workflow_soon(&self, running: &Arc<Running>, change: impl FnOnce(&mut WorkflowRecord)) {
        change(&mut running.record.lock().unwrap());
        let since = running.saved_at.lock().unwrap().elapsed();
        if since >= PROGRESS_SAVE {
            self.change_workflow(running, |_| {});
        } else if !running.save_planned.swap(true, Ordering::SeqCst) {
            let (engine, running) = (self.clone(), running.clone());
            tokio::spawn(async move {
                tokio::time::sleep(PROGRESS_SAVE - since).await;
                running.save_planned.store(false, Ordering::SeqCst);
                engine.change_workflow(&running, |_| {});
            });
        }
    }

    async fn finish_workflow(&self, running: &Running, outcome: Outcome) {
        // Sessions the program started but did not wait for stop with it
        self.wind_down(running).await;
        self.change_workflow(running, |w| {
            match outcome {
                Outcome::Done(value) => {
                    w.status = WorkflowStatus::Done;
                    let text = value.to_string();
                    w.result = Some(if text.len() > MAX_STORED_RESULT {
                        Value::String(format!("{}\n\n[cut: the result was {} bytes]", clip(&text, MAX_STORED_RESULT), text.len()))
                    } else {
                        value
                    });
                }
                Outcome::Failed(error) => {
                    w.status = WorkflowStatus::Failed;
                    w.error = Some(error);
                }
                Outcome::Stopped => match running.stopped_because.lock().unwrap().clone() {
                    Some(reason) => {
                        w.status = WorkflowStatus::Failed;
                        w.error = Some(reason);
                    }
                    None => w.status = WorkflowStatus::Stopped,
                },
            }
            w.finished_at = Some(now_ms());
            w.question = None;
            // Calls still waiting for a place gave up with the program. Each removes its own place, but maybe only
            // after this is saved, and the finished record would keep them
            w.agents.retain(|a| !a.queued());
            let kind = w.status.as_str().to_string();
            push_audit(w, &kind, None, String::new());
        });
        let record = running.record.lock().unwrap().clone();
        self.inner.workflows.lock().unwrap().remove(&record.id);
        {
            let mut tallies = self.inner.tool_tallies.lock().unwrap();
            let mut access = self.inner.workflow_access.lock().unwrap();
            for agent in &record.agents {
                tallies.remove(&agent.session);
            }
            // Also a session whose start failed after it was given access (it never joined the agents)
            let ended: Vec<String> = access.iter().filter(|(_, (_, w))| w.as_deref() == Some(record.id.as_str())).map(|(id, _)| id.clone()).collect();
            for id in &ended {
                access.remove(id);
            }
            drop(access);
            // Their mode is the person's to change again
            for id in &ended {
                if let Ok(live) = self.inner.live(id) {
                    crate::live::emit_info(&self.inner, id, &live);
                }
            }
        }
        self.hand_back_workflow(&record).await;
    }

    /// The outcome, as a message to the session that asked
    async fn hand_back_workflow(&self, record: &WorkflowRecord) {
        let Ok(to) = self.store().get_session(&record.session_id) else { return };
        let text = crate::delegate::cut_for_context(&self.workflow_outcome(record), &record.id, MAX_RESULT);
        // Shown as from the workflow, not from a session
        let mut from = to.clone();
        from.id = record.id.clone();
        from.title = format!("Workflow: {}", record.title);
        self.deliver_delegate_result((&from).into(), to, text).await;
    }

    /// The whole outcome of a workflow as the asking agent reads it
    pub(crate) fn workflow_outcome(&self, record: &WorkflowRecord) -> String {
        let sessions: Vec<Value> = record
            .agents
            .iter()
            .filter_map(|a| self.store().get_session(&a.session).ok())
            .map(|s| json!({"session": s.id, "title": s.title, "profile": s.profile, "branch": s.branch}))
            .collect();
        let mut outcome = json!({
            "workflow": record.id,
            "title": record.title,
            "status": record.status,
            "result": record.result,
            "error": record.error,
            "sessions": sessions,
        });
        // An Ultra Workflow's result is the orchestrator's summary; the goal says what it was for
        if let Some(u) = &record.ultra {
            outcome["goal"] = json!(u.goal);
            if !u.follow_ups.is_empty() {
                outcome["then_asked"] = json!(u.follow_ups.iter().map(|f| f.prompt.as_str()).collect::<Vec<_>>());
            }
        }
        serde_json::to_string_pretty(&outcome).unwrap_or_default()
    }

    /// The whole text read_result pages through: a workflow's outcome or a child's answer, only for the session
    /// that asked for it
    pub fn readable_result(&self, asker: &str, id: &str) -> Result<String, CoreError> {
        let refused = || CoreError::SessionMessage(format!("No result \"{id}\" belongs to this session."));
        if let Ok(record) = self.workflow(id) {
            if record.session_id != asker || matches!(record.status, WorkflowStatus::Pending | WorkflowStatus::Running) {
                return Err(refused());
            }
            return Ok(self.workflow_outcome(&record));
        }
        if let Some(answer) = self.errand_answer(asker, id) {
            return Ok(answer);
        }
        let child = self.store().get_session(id).map_err(|_| refused())?;
        if child.delegate_of.as_deref() != Some(asker) {
            return Err(refused());
        }
        // Mid-turn the answer is not finished, and reading it would mix two turns' pages
        if matches!(child.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled) {
            return Err(CoreError::SessionMessage(format!("Session \"{id}\" is still working; its answer arrives when its turn ends.")));
        }
        crate::delegate::full_answer(self, id).ok_or_else(|| CoreError::SessionMessage(format!("Session \"{id}\" has no answer yet.")))
    }

    /// What each session of a workflow did with its tools, by session
    pub fn workflow_activity(&self, id: &str) -> Result<HashMap<String, ToolActivity>, CoreError> {
        // While it runs, its sessions are in memory: no need to read the whole record back
        let running = self.inner.workflows.lock().unwrap().get(id).cloned();
        let is_running = running.is_some();
        let sessions: Vec<String> = match running {
            Some(running) => running.record.lock().unwrap().agents.iter().filter(|a| !a.queued()).map(|a| a.session.clone()).collect(),
            None => self.workflow(id)?.agents.iter().filter(|a| !a.queued()).map(|a| a.session.clone()).collect(),
        };
        let mut out = HashMap::new();
        for session in &sessions {
            if !is_running {
                let latest = self.store().last_event_id(session)?;
                if let Some((cached_id, activity)) = self.inner.finished_activity.lock().unwrap().get(session)
                    && *cached_id == latest
                {
                    out.insert(session.clone(), activity.clone());
                    continue;
                }
                let mut tally = plyfold_store::ToolTally::default();
                self.store().tally_tools(session, &mut tally)?;
                let activity = tally.activity();
                let mut cache = self.inner.finished_activity.lock().unwrap();
                if cache.len() >= MAX_FINISHED_ACTIVITY && !cache.contains_key(session) {
                    cache.clear();
                }
                cache.insert(session.clone(), (tally.last_id(), activity.clone()));
                out.insert(session.clone(), activity);
                continue;
            }
            // Read on from the last count, so a poll reads only what is new
            let mut tally = self.inner.tool_tallies.lock().unwrap().remove(session).unwrap_or_default();
            let read = self.store().tally_tools(session, &mut tally);
            out.insert(session.clone(), tally.activity());
            // Counts are kept between polls only while the workflow runs. Checked under the tallies lock: the finish
            // leaves the running list first and clears the tallies after, so a poll cannot put one back afterwards
            let mut tallies = self.inner.tool_tallies.lock().unwrap();
            if self.inner.workflows.lock().unwrap().contains_key(id) {
                tallies.insert(session.clone(), tally);
            }
            read?;
        }
        Ok(out)
    }
}

/// Bound on cached finished-session tool activity entries
const MAX_FINISHED_ACTIVITY: usize = 256;

/// Commands a workflow may declare, and how long each may be
const MAX_COMMANDS: usize = 10;
const MAX_COMMAND: usize = 500;

fn push_audit(w: &mut WorkflowRecord, kind: &str, session: Option<&str>, text: String) {
    w.audit.push(AuditEntry { at: now_ms(), kind: kind.into(), session: session.map(str::to_string), text: clip(&text, 500) });
    if w.audit.len() > MAX_AUDIT {
        let extra = w.audit.len() - MAX_AUDIT;
        w.audit.drain(..extra);
    }
}

/// Note something about a running workflow from outside its calls (a tool request Plyfold declined for a session)
pub(crate) fn audit(inner: &Arc<Inner>, workflow: &str, kind: &str, session: Option<&str>, text: &str) {
    let Some(running) = inner.workflows.lock().unwrap().get(workflow).cloned() else { return };
    // Declined requests can come in bursts: saved with the progress, at most every PROGRESS_SAVE
    Engine { inner: inner.clone() }.change_workflow_soon(&running, |w| push_audit(w, kind, session, text.to_string()));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::EngineOptions;

    #[test]
    fn finished_workflow_activity_caches_until_new_event() {
        let dir = std::env::temp_dir().join(format!("plyfold-wf-act-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let engine = Engine::open(EngineOptions {
            state_dir: dir.clone(),
            data_dir: None,
            config: plyfold_profile::Config::from_toml("").unwrap(),
            secrets: Arc::new(plyfold_profile::MemoryStore::default()),
            stall_after: Duration::from_secs(60),
        })
        .unwrap();
        let make = |title: &str| {
            engine
                .store()
                .create_session(plyfold_store::NewSession {
                    title: title.into(),
                    profile: "mock".into(),
                    agent: "mock".into(),
                    repo_path: None,
                    worktree_path: None,
                    branch: None,
                    base_ref: None,
                    side_of: None,
                    chat: false,
                    review: false,
                    model: None,
                    effort: None,
                    delegate_of: None,
                    base_branch: None,
                })
                .unwrap()
        };
        let (parent, child) = (make("parent"), make("child"));
        let tc1 = json!({"params":{"update":{"sessionUpdate":"tool_call","toolCallId":"t1","kind":"read","locations":[{"path":"a.rs"}]}}}).to_string();
        let id1 = engine.store().append_event(&child.id, plyfold_store::EventKind::FrameIn, &tc1).unwrap();
        let wf: WorkflowRecord = serde_json::from_value(json!({
            "id": "w1", "session_id": parent.id, "title": "t", "script": "", "inputs": null, "concurrency": 1, "status": "done",
            "log": [], "agents": [{ "session": child.id }], "created_at": 0,
        }))
        .unwrap();
        engine.store().insert_workflow(&wf).unwrap();

        let first = engine.workflow_activity("w1").unwrap();
        assert_eq!(first[&child.id].read, 1);
        assert_eq!(engine.inner.finished_activity.lock().unwrap().get(&child.id).map(|(id, _)| *id), Some(id1));

        let second = engine.workflow_activity("w1").unwrap();
        assert_eq!(second, first);

        // Appending a new tool call invalidates the cached entry for that session
        let tc2 = json!({"params":{"update":{"sessionUpdate":"tool_call","toolCallId":"t2","kind":"edit","locations":[{"path":"b.rs"}]}}}).to_string();
        let id2 = engine.store().append_event(&child.id, plyfold_store::EventKind::FrameIn, &tc2).unwrap();
        let third = engine.workflow_activity("w1").unwrap();
        assert_eq!(third[&child.id].written, 1);
        assert_eq!(engine.inner.finished_activity.lock().unwrap().get(&child.id).map(|(id, _)| *id), Some(id2));

        let _ = std::fs::remove_dir_all(&dir);
    }
}
