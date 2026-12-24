//! Workflows: an agent hands Plyfold a JavaScript program (the `run_workflow` tool of the plyfold-mailbox MCP
//! server). The person allows it from the workflow card; then the program runs in `plyfold-workflow`'s isolated
//! runtime, starts sessions with `plyfold.agent`, and its return value comes back to the session that asked as a
//! message. Every session it starts is an ordinary session, the child of the asking one (`delegate_of`), so the
//! window shows it like a delegated one.
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use plyfold_store::{
    Access, AuditEntry, SessionStatus, ToolActivity, WorkflowAgent, WorkflowGovernance, WorkflowOption, WorkflowQuestion, WorkflowRecord, WorkflowStatus,
    now_ms,
};
use plyfold_workflow::{Host, Limits, Outcome, Progress, StopHandle};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use crate::delegate::{TurnEnd, title_of, turn_end};
use crate::{Category, CoreError, Engine, EngineEvent, Inner, StartSession};

mod ultra;
pub use ultra::{ORCHESTRATOR_INSTRUCTIONS, ORCHESTRATOR_TOOLS, UltraRequest};

/// Sessions one workflow may start
pub const MAX_SESSIONS: usize = 50;
pub const DEFAULT_CONCURRENCY: u32 = 4;
pub const MAX_CONCURRENCY: u32 = 8;
/// `plyfold.log` lines kept
const MAX_LOG: usize = 200;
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
}

/// What `plyfold.agent` takes
#[derive(Debug, Clone, Deserialize)]
struct AgentRequest {
    prompt: String,
    #[serde(default)]
    profile: Option<String>,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    /// "worktree" (the default), "shared" or "none"
    #[serde(default)]
    workspace: Option<String>,
    /// A session of this workflow whose work (committed or not) the new worktree starts from
    #[serde(default)]
    from: Option<String>,
    /// A JSON Schema (a small subset, see `plyfold_workflow::schema`) the answer ends with a value of
    #[serde(default)]
    schema: Option<Value>,
    /// Times a failed turn is followed by a prompt to continue (0 to MAX_RETRIES)
    #[serde(default)]
    retries: Option<u32>,
    /// How long its turns may take in all before they are stopped
    #[serde(default)]
    timeout_minutes: Option<f64>,
}

/// The third argument of `plyfold.reply`
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplyOptions {
    #[serde(default)]
    schema: Option<Value>,
}

/// Retries a `plyfold.agent` call may ask for
const MAX_RETRIES: u32 = 3;
/// Times a session is asked again for an answer that does not match the schema
const MAX_REASKS: u32 = 2;
/// The longest `timeout_minutes` (the workflow's own run time)
const MAX_TIMEOUT_MINUTES: f64 = 240.0;
/// How long a session stopped at its timeout gets to end its turn
const STOP_WAIT: Duration = Duration::from_secs(30);

/// When a call's turns must have ended, and the minutes it was given (for the error)
#[derive(Debug, Clone, Copy)]
struct Deadline {
    at: tokio::time::Instant,
    minutes: f64,
}

/// What a `plyfold.agent` or `plyfold.reply` call sends and how it goes on after a turn ends
struct Turns {
    prompt: String,
    notes: Vec<String>,
    schema: Option<Value>,
    retries: u32,
    deadline: Option<Deadline>,
}

/// The prompt that follows a failed turn when the call asked for retries
fn continue_prompt(error: &str) -> String {
    format!("Your previous turn ended with an error: {}\n\nContinue the task from where you left off.", clip(error, 500))
}

/// Where a workflow's session works
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Workspace {
    /// A worktree of its own, from the current commit or from another session's work
    Worktree,
    /// The asking session's folder, read only
    Shared,
    /// An empty folder of its own, for work that needs no files
    None,
}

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
    pub fn workflows(&self, session: &str) -> Result<Vec<WorkflowRecord>, CoreError> {
        Ok(self.store().workflows_of(session)?.into_iter().map(shown).collect())
    }

    /// The full record, script included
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
        let running = Arc::new(Running {
            stop: StopHandle::default(),
            slots: Arc::new(Semaphore::new(record.concurrency as usize)),
            record: Mutex::new(record.clone()),
            saved_at: Mutex::new(Instant::now()),
            save_planned: AtomicBool::new(false),
            stopped_because: Mutex::new(None),
            answer: Mutex::new(None),
            state_sizes: Mutex::new(record.state.iter().map(|(k, v)| (k.clone(), entry_size(k, v))).collect()),
            tokens: Arc::default(),
            ultra: ultra::UltraRun::default(),
        });
        self.inner.workflows.lock().unwrap().insert(id.to_string(), running.clone());
        let (script, inputs) = (std::mem::take(&mut record.script), std::mem::take(&mut record.inputs));
        let record = WorkflowRecord { script: script.clone(), inputs: inputs.clone(), ..record };
        self.save_workflow(record);

        let engine = self.clone();
        if running.record.lock().unwrap().ultra.is_some() {
            // An orchestrator session plans and runs the work instead of a script
            tokio::spawn(async move { engine.run_ultra(running).await });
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

    /// `plyfold.ask`: show the question and wait for the person's answer
    async fn workflow_ask(&self, running: &Running, question: Value) -> Result<Value, String> {
        let receiver = self.ask_begin(running, question)?;
        receiver.await.map_err(|_| "The workflow was stopped before the question was answered.".to_string())
    }

    /// Show a question to the person; the answer comes through the receiver
    fn ask_begin(&self, running: &Running, question: Value) -> Result<tokio::sync::oneshot::Receiver<Value>, String> {
        let question = question_of(question)?;
        let (sender, receiver) = tokio::sync::oneshot::channel();
        {
            let mut slot = running.answer.lock().unwrap();
            if slot.is_some() {
                return Err("Another question is waiting for an answer. Ask one at a time.".into());
            }
            *slot = Some(sender);
        }
        let text = question.question.clone();
        self.change_workflow(running, |w| {
            w.question = Some(question);
            push_audit(w, "asked", None, text);
        });
        Ok(receiver)
    }

    /// `plyfold.state` and the state tools of its sessions: `{ op: "get", key? }` or `{ op: "set", key, value }`.
    /// `by` is the session that asked, or none for the program
    fn workflow_state(&self, running: &Arc<Running>, request: &Value, by: Option<&str>) -> Result<Value, String> {
        match state_call(request)? {
            StateCall::Get(key) => {
                let w = running.record.lock().unwrap();
                Ok(read_state(&w.state, key))
            }
            StateCall::Set(key, value) => {
                {
                    let mut sizes = running.state_sizes.lock().unwrap();
                    *sizes = resized(&sizes, &key, &value)?;
                }
                let text = if value.is_null() { format!("{key} cleared") } else { format!("{key} = {}", clip(&value.to_string(), 200)) };
                self.change_workflow_soon(running, |w| {
                    if value.is_null() {
                        w.state.remove(&key);
                    } else {
                        w.state.insert(key, value);
                    }
                    push_audit(w, "state", by, text);
                });
                Ok(Value::Null)
            }
        }
    }

    /// `plyfold.run`: one of the declared commands, in the folder of a session the workflow started (or, without one,
    /// the asking session's), sharing the place checks wait for
    async fn workflow_run(&self, running: &Arc<Running>, request: Value) -> Result<Value, String> {
        let (declared, parent, own) = {
            let w = running.record.lock().unwrap();
            (w.governance.commands.clone(), w.session_id.clone(), w.agents.iter().map(|a| a.session.clone()).collect::<Vec<_>>())
        };
        let (command, session) = run_call(&request, &declared, &own)?;
        let session = match session {
            Some(s) => {
                if self
                    .store()
                    .get_session(&s)
                    .is_ok_and(|r| matches!(r.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission))
                {
                    return Err("That session is still working; run the command after its turn ends.".into());
                }
                s
            }
            None => parent,
        };
        self.run_declared(running, command, session).await
    }

    /// Run a declared command in a session's folder, waiting for a place checks share
    async fn run_declared(&self, running: &Arc<Running>, command: String, session: String) -> Result<Value, String> {
        let (_, dir) = self.git_workspace(&session).map_err(|e| e.to_string())?;
        let slot = tokio::select! {
            slot = crate::hooks::check_slots().acquire() => slot.map_err(|e| e.to_string())?,
            () = running.stop.wait() => return Err("The workflow was stopped.".into()),
        };
        let result = tokio::select! {
            result = crate::hooks::run_check(&dir, &command) => result,
            () = running.stop.wait() => return Err("The workflow was stopped.".into()),
        };
        drop(slot);
        let status = result["status"].as_str().unwrap_or_default().to_string();
        let by = (session != running.record.lock().unwrap().session_id).then_some(session.as_str());
        self.change_workflow_soon(running, |w| push_audit(w, "command", by, format!("{command}: {status}")));
        Ok(result)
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

    /// The state tools of a session a workflow started
    pub fn session_workflow_state(&self, session: &str, request: &Value) -> Result<Value, CoreError> {
        let running = self.workflow_of_session(session).ok_or_else(|| refused("This session was not started by a running workflow."))?;
        self.workflow_state(&running, request, Some(session)).map_err(|e| refused(&e))
    }

    /// Stop the program and every session it started that is still working
    pub async fn stop_workflow(&self, id: &str) -> Result<(), CoreError> {
        let running = self.inner.workflows.lock().unwrap().get(id).cloned();
        let Some(running) = running else {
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
        self.deliver_delegate_result(from, to, text).await;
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

    async fn workflow_agent(&self, running: &Running, request: Value) -> Result<Value, String> {
        self.workflow_agent_as(running, request, Spawn::default()).await
    }

    /// `plyfold.agent`, or an Ultra Workflow's task_start with the access and task it gives
    async fn workflow_agent_as(&self, running: &Running, request: Value, spawn: Spawn) -> Result<Value, String> {
        let (parent, default_profile, governance, tokens, started) = {
            let w = running.record.lock().unwrap();
            (w.session_id.clone(), w.profile.clone(), w.governance.clone(), w.tokens, w.agents.iter().map(|a| a.session.clone()).collect::<Vec<_>>())
        };
        let asking = self.store().get_session(&parent).map_err(|e| e.to_string())?;
        let AgentCall { req, workspace, profile, title } =
            agent_call(request, &started, default_profile, &governance, &asking.profile, &|p| self.inner.profile_exists(p))?;
        if task_sessions(&running.record.lock().unwrap()) >= session_limit(&governance) {
            return Err(format!("This workflow may start at most {} sessions.", session_limit(&governance)));
        }
        if let Some(budget) = governance.budget_tokens
            && tokens >= budget
        {
            return Err(format!("The workflow's budget of {budget} tokens is used up."));
        }
        let repo = asking.repo_path.clone().ok_or("The session that asked has no repository.")?;
        // Shared and empty folders are read only: sessions working at once must not edit the same files
        let access = if workspace == Workspace::Worktree { spawn.access.unwrap_or(governance.access) } else { plyfold_store::Access::ReadOnly };

        // Queued beyond the concurrency; the place counts against the session limit from the call
        let placeholder = format!("pending:{}", crate::mailbox::token().unwrap_or_default());
        {
            let mut w = running.record.lock().unwrap();
            if task_sessions(&w) >= session_limit(&w.governance) {
                return Err(format!("This workflow may start at most {} sessions.", session_limit(&w.governance)));
            }
            let phase = w.phase.clone();
            w.agents.push(WorkflowAgent {
                session: placeholder.clone(),
                phase,
                title: title.clone(),
                // The card shows the start; the whole prompt is in the session
                prompt: clip(&req.prompt, PROMPT_SHOWN),
                profile: profile.clone(),
                model: req.model.clone(),
                effort: req.effort.clone(),
                started_at: None,
                finished_at: None,
                reasks: 0,
                retries: 0,
            });
        }
        self.change_workflow(running, |_| {});
        let unplace = |id: Option<&str>| {
            let mut w = running.record.lock().unwrap();
            if let Some(i) = w.agents.iter().position(|a| a.session == placeholder) {
                match id {
                    Some(id) => {
                        w.agents[i].session = id.to_string();
                        w.agents[i].started_at = Some(now_ms());
                    }
                    None => {
                        w.agents.remove(i);
                    }
                }
            }
        };
        let Ok(_slot) = running.slots.clone().acquire_owned().await else {
            unplace(None);
            return Err("The workflow was stopped.".into());
        };
        if running.stop.stopped() {
            unplace(None);
            return Err("The workflow was stopped.".into());
        }

        let workflow_id = running.record.lock().unwrap().id.clone();
        let (dir, worktree, base) = match workspace {
            Workspace::Worktree => {
                // Each session works in a worktree of its own; without a commit there is none to make
                // git runs off the async workers
                let (engine, repo_dir, from) = (self.clone(), repo.clone(), req.from.clone());
                let found = tokio::task::spawn_blocking(move || {
                    if plyfold_worktree::head(std::path::Path::new(&repo_dir)).is_none() {
                        return Err("The repository has no commit yet, so sessions cannot get worktrees of their own.".to_string());
                    }
                    from.map(|from| engine.snapshot_of(&from)).transpose()
                })
                .await
                .unwrap_or_else(|e| Err(e.to_string()));
                let base = match found {
                    Ok(base) => base,
                    Err(e) => {
                        unplace(None);
                        return Err(e);
                    }
                };
                (std::path::PathBuf::from(&repo), true, base)
            }
            Workspace::Shared => (std::path::PathBuf::from(asking.worktree_path.clone().unwrap_or(repo.clone())), false, None),
            Workspace::None => {
                let dir = crate::prompt_file::empty_folder(&self.inner.state_dir, &workflow_id);
                if let Err(e) = std::fs::create_dir_all(&dir) {
                    unplace(None);
                    return Err(format!("Cannot make an empty folder: {e}"));
                }
                (dir, false, None)
            }
        };
        let store = self.store();
        let access_map = &self.inner.workflow_access;
        let started = self
            .start_session_from(StartSession { profile: profile.clone(), title, repo: dir, worktree, ..Default::default() }, base, |rec| {
                let _ = store.set_delegate_of(&rec.id, &parent);
                // Before its agent can ask anything, so no request reaches the person
                access_map.lock().unwrap().insert(rec.id.clone(), (access, Some(workflow_id.clone())));
            })
            .await;
        let child = match started {
            Ok(child) => child,
            Err(e) => {
                unplace(None);
                return Err(e.to_string());
            }
        };
        unplace(Some(&child.id));
        let place = match (workspace, &req.from) {
            (Workspace::Worktree, Some(from)) => format!(" (worktree from {from})"),
            (Workspace::Worktree, None) => String::new(),
            (Workspace::Shared, _) => " (shared folder, read only)".into(),
            (Workspace::None, _) => " (no folder)".into(),
        };
        let task = spawn.task.as_deref().map(|t| format!(" for task {t}")).unwrap_or_default();
        self.change_workflow(running, |w| {
            push_audit(w, "started", Some(&child.id), format!("{profile}{place}{task}: {}", clip(&req.prompt, 200)));
            if let Some(t) = spawn.task.as_deref().and_then(|t| ultra::task_mut(w, t)) {
                t.session = Some(child.id.clone());
            }
        });
        // Stopped while it started: it gets no prompt
        if running.stop.stopped() {
            let _ = self.close_session(&child.id).await;
            return Err("The workflow was stopped.".into());
        }

        let mut notes = Vec::new();
        // A mode that asks before acting, so Plyfold's answers by access apply (a mode that never asks would skip them)
        if let Some(mode) = self.session_info(&child.id).as_ref().and_then(crate::options::workflow_mode)
            && let Err(e) = self.set_category(&child.id, Category::Mode, &mode).await
        {
            notes.push(format!("mode {mode}: {e}"));
        }
        for (category, value) in [(Category::Model, &req.model), (Category::ThoughtLevel, &req.effort)] {
            if let Some(value) = value
                && let Err(e) = self.set_by_category(&child.id, category, value).await
            {
                notes.push(format!("{value}: {e}"));
            }
        }
        let deadline = req.timeout_minutes.map(|minutes| Deadline { at: tokio::time::Instant::now() + Duration::from_secs_f64(minutes * 60.0), minutes });
        let turns = Turns {
            prompt: prompt_with_schema(&req.prompt, req.schema.as_ref()),
            notes,
            schema: req.schema.clone(),
            retries: req.retries.unwrap_or(0),
            deadline,
        };
        self.run_child_turns(running, &child.id, turns).await
    }

    /// Another session's work as a commit a new worktree can start from
    fn snapshot_of(&self, session: &str) -> Result<String, String> {
        let rec = self.store().get_session(session).map_err(|e| e.to_string())?;
        if matches!(rec.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled) {
            return Err(format!("Session \"{session}\" is still working; start from it once its turn has ended."));
        }
        let wt = crate::git::worktree_of(&rec).ok_or_else(|| format!("Session \"{session}\" has no worktree to start from."))?;
        plyfold_worktree::snapshot_commit(&wt).map_err(|e| e.to_string())
    }

    async fn workflow_reply(&self, running: &Running, session: String, prompt: String, options: Value) -> Result<Value, String> {
        let started: Vec<String> = running.record.lock().unwrap().agents.iter().map(|a| a.session.clone()).collect();
        let schema = reply_call(&started, &session, &prompt, options)?;
        let Ok(_slot) = running.slots.clone().acquire_owned().await else { return Err("The workflow was stopped.".into()) };
        if running.stop.stopped() {
            return Err("The workflow was stopped.".into());
        }
        // A session that cannot be reopened is a failed answer, not an invalid call: the script goes on
        if !self.is_running(&session)
            && let Err(e) = self.reopen_session(&session).await
        {
            let mut value = self.child_value(
                &session,
                TurnEnd::Ended { stop_reason: None, error: Some(format!("The session could not be reopened: {e}")) },
                Vec::new(),
                None,
            );
            if schema.is_some() {
                value["data"] = Value::Null;
            }
            return Ok(value);
        }
        let turns = Turns { prompt: prompt_with_schema(&prompt, schema.as_ref()), notes: Vec::new(), schema, retries: 0, deadline: None };
        self.run_child_turns(running, &session, turns).await
    }

    /// The first turn of a call, then what follows it: a prompt to continue after a failed turn (as many as the call
    /// asked for), and with a schema, a re-ask while the answer's value is missing or does not match (at most
    /// MAX_REASKS). Each is counted on the session's row and noted in the record. With a schema the value gets `data`:
    /// the answer's value, or null when there is none
    async fn run_child_turns(&self, running: &Running, id: &str, turns: Turns) -> Result<Value, String> {
        let Turns { prompt, notes, schema, retries, deadline } = turns;
        let mut value = self.run_child_turn(running, id, &prompt, notes.clone(), deadline).await?;
        let (mut retried, mut reasked) = (0, 0);
        loop {
            if running.stop.stopped() {
                break;
            }
            let status = value["status"].as_str().unwrap_or_default().to_string();
            let next = if status == "failed" && retried < retries {
                retried += 1;
                let error = value["error"].as_str().unwrap_or("unknown error").to_string();
                self.count_follow_up(running, id, FollowUp::Retry, format!("{retried} of {retries}: {}", clip(&error, 200)));
                continue_prompt(&error)
            } else if status == "done"
                && let Some(schema) = &schema
            {
                match plyfold_workflow::schema::typed_result(schema, value["text"].as_str().unwrap_or_default()) {
                    Ok(data) => {
                        value["data"] = data;
                        break;
                    }
                    Err(problem) if reasked < MAX_REASKS => {
                        reasked += 1;
                        self.count_follow_up(running, id, FollowUp::Reask, format!("{reasked} of {MAX_REASKS}: {}", clip(&problem.to_string(), 300)));
                        plyfold_workflow::schema::reask(schema, &problem)
                    }
                    Err(problem) => {
                        value["status"] = json!("failed");
                        value["error"] = json!(clip(&format!("The answer did not match the schema after {MAX_REASKS} re-asks: {problem}"), 2_000));
                        break;
                    }
                }
            } else {
                break;
            };
            // Its agent stopped when the turn ended
            if !self.is_running(id)
                && let Err(e) = self.reopen_session(id).await
            {
                value = self.child_value(
                    id,
                    TurnEnd::Ended { stop_reason: None, error: Some(format!("The session could not be reopened: {e}")) },
                    notes.clone(),
                    None,
                );
                continue;
            }
            match self.run_child_turn(running, id, &next, notes.clone(), deadline).await {
                Ok(next) => value = next,
                // Stopped: the last turn's value stands
                Err(_) => break,
            }
        }
        // Set only once a value matched
        if schema.is_some() && value.get("data").is_none() {
            value["data"] = Value::Null;
        }
        Ok(value)
    }

    /// Note a retry or a re-ask on the session's row and in the record
    fn count_follow_up(&self, running: &Running, id: &str, kind: FollowUp, text: String) {
        self.change_workflow(running, |w| {
            for agent in w.agents.iter_mut().filter(|a| a.session == id) {
                match kind {
                    FollowUp::Retry => agent.retries += 1,
                    FollowUp::Reask => agent.reasks += 1,
                }
            }
            push_audit(w, if kind == FollowUp::Retry { "retry" } else { "reask" }, Some(id), text);
        });
    }

    /// Send `prompt` and wait for the turn to end, or stop it at `deadline`: what one turn of `plyfold.agent` and
    /// `plyfold.reply` resolves to
    async fn run_child_turn(&self, running: &Running, id: &str, prompt: &str, notes: Vec<String>, deadline: Option<Deadline>) -> Result<Value, String> {
        if running.stop.stopped() {
            return Err("The workflow was stopped.".into());
        }
        self.mark_agent(running, id, None);
        // A long prompt goes to a file where the session can read it (see prompt_file)
        let mut timed_out = None;
        let end = match self.prompt_to_send(id, prompt).await {
            Ok(prompt) => {
                // Listen before sending, so a quick turn cannot end unseen
                let mut events = self.subscribe();
                match self.prompt(id, &prompt).await {
                    Ok(()) => match deadline {
                        None => turn_end(self, &mut events, id).await,
                        Some(deadline) => match tokio::time::timeout_at(deadline.at, turn_end(self, &mut events, id)).await {
                            Ok(end) => end,
                            Err(_) => {
                                timed_out = Some(deadline.minutes);
                                let _ = self.cancel(id).await;
                                tokio::time::timeout(STOP_WAIT, turn_end(self, &mut events, id)).await.unwrap_or(TurnEnd::Gone)
                            }
                        },
                    },
                    Err(e) => TurnEnd::Ended { stop_reason: None, error: Some(e.to_string()) },
                }
            }
            Err(e) => TurnEnd::Ended { stop_reason: None, error: Some(e.to_string()) },
        };
        self.mark_agent(running, id, Some(now_ms()));
        let value = self.child_value(id, end, notes, timed_out);
        let status = value["status"].as_str().unwrap_or_default().to_string();
        self.change_workflow(running, |w| push_audit(w, "ended", Some(id), status));
        self.count_tokens(running).await;
        // Its agent stops between turns (plyfold.reply starts it again), so finished sessions hold no processes
        let _ = self.close_session(id).await;
        Ok(value)
    }

    /// When a session's latest turn ended; None while one is under way
    fn mark_agent(&self, running: &Running, id: &str, finished_at: Option<i64>) {
        let changed = running.record.lock().unwrap().agents.iter().any(|a| a.session == id && a.finished_at != finished_at);
        if changed {
            self.change_workflow(running, |w| {
                for agent in w.agents.iter_mut().filter(|a| a.session == id) {
                    agent.finished_at = finished_at;
                }
            });
        }
    }

    /// What each session of a workflow did with its tools, by session
    pub fn workflow_activity(&self, id: &str) -> Result<HashMap<String, ToolActivity>, CoreError> {
        // While it runs, its sessions are in memory: no need to read the whole record back
        let running = self.inner.workflows.lock().unwrap().get(id).cloned();
        let sessions: Vec<String> = match running {
            Some(running) => running.record.lock().unwrap().agents.iter().filter(|a| !a.queued()).map(|a| a.session.clone()).collect(),
            None => self.workflow(id)?.agents.iter().filter(|a| !a.queued()).map(|a| a.session.clone()).collect(),
        };
        let mut out = HashMap::new();
        for session in &sessions {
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

    /// What a turn resolves to. `timed_out` is the timeout it was stopped at, if it was
    fn child_value(&self, id: &str, end: TurnEnd, notes: Vec<String>, timed_out: Option<f64>) -> Value {
        let answer = crate::delegate::full_answer(self, id);
        let mut r = self.delegate_result_with(id, end, notes, answer.as_deref());
        if let Some(minutes) = timed_out {
            r.status = crate::delegate::DelegateStatus::Stopped;
            r.error = Some(format!("The session's turn was stopped at its timeout of {minutes} minutes."));
        }
        json!({
            "session": r.session,
            "title": r.title,
            "profile": r.profile,
            "status": r.status,
            // The script gets the whole answer; only what reaches an agent's context is cut
            "text": answer.unwrap_or_default(),
            "branch": r.branch,
            "changes": r.changes,
            "error": r.error,
            "notes": r.notes,
        })
    }

    /// Add up what the workflow's sessions used; past the budget, stop it
    async fn count_tokens(&self, running: &Running) {
        let (since, sessions, budget) = {
            let w = running.record.lock().unwrap();
            let sessions: Vec<String> = w.agents.iter().filter(|a| !a.queued()).map(|a| a.session.clone()).collect();
            (w.created_at, sessions, w.governance.budget_tokens)
        };
        let engine = self.clone();
        let counts = running.tokens.clone();
        // Only the results recorded since the last count are read
        let counted = tokio::task::spawn_blocking(move || {
            let mut counts = counts.lock().unwrap();
            for session in &sessions {
                let (cursor, tokens) = counts.entry(session.clone()).or_default();
                engine.store().read_turn_results(session, since, cursor, |payload| {
                    let Ok(msg) = serde_json::from_str::<Value>(payload) else { return };
                    if let Some((input, output)) = crate::usage::result_tokens(&msg) {
                        *tokens = tokens.saturating_add(input).saturating_add(output);
                    }
                })?;
            }
            Ok::<u64, plyfold_store::StoreError>(sessions.iter().filter_map(|s| counts.get(s)).map(|(_, t)| *t).fold(0, u64::saturating_add))
        })
        .await;
        let Ok(Ok(used)) = counted else { return };
        let over = budget.filter(|b| used >= *b);
        self.change_workflow(running, |w| {
            // Counts only grow: one that finished counting earlier but arrives later does not undo a newer one
            w.tokens = w.tokens.max(used);
            if let Some(b) = over {
                push_audit(w, "budget", None, format!("{used} of {b} tokens used"));
            }
        });
        if let Some(b) = over {
            *running.stopped_because.lock().unwrap() = Some(format!("The workflow's budget of {b} tokens was used up ({used} tokens)."));
            running.stop.stop();
        }
    }

    fn workflow_progress(&self, running: &Arc<Running>, progress: Progress) {
        self.change_workflow_soon(running, |w| match progress {
            Progress::Phase(phase) => w.phase = Some(phase),
            Progress::Log(line) => {
                w.log.push(line);
                if w.log.len() > MAX_LOG {
                    let extra = w.log.len() - MAX_LOG;
                    w.log.drain(..extra);
                }
            }
        });
    }
}

/// The program's way to the engine. Calls come from the program's own thread; the work runs on the engine's runtime
struct EngineHost {
    engine: Engine,
    running: Arc<Running>,
    handle: tokio::runtime::Handle,
}

type Answer = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;

impl Host for EngineHost {
    fn agent(&self, request: Value) -> Answer {
        let (engine, running) = (self.engine.clone(), self.running.clone());
        let task = self.handle.spawn(async move { engine.workflow_agent(&running, request).await });
        Box::pin(async move { task.await.map_err(|e| e.to_string())? })
    }

    fn reply(&self, session: String, prompt: String, options: Value) -> Answer {
        let (engine, running) = (self.engine.clone(), self.running.clone());
        let task = self.handle.spawn(async move { engine.workflow_reply(&running, session, prompt, options).await });
        Box::pin(async move { task.await.map_err(|e| e.to_string())? })
    }

    fn ask(&self, question: Value) -> Answer {
        let (engine, running) = (self.engine.clone(), self.running.clone());
        let task = self.handle.spawn(async move { engine.workflow_ask(&running, question).await });
        Box::pin(async move { task.await.map_err(|e| e.to_string())? })
    }

    fn run(&self, request: Value) -> Answer {
        let (engine, running) = (self.engine.clone(), self.running.clone());
        let task = self.handle.spawn(async move { engine.workflow_run(&running, request).await });
        Box::pin(async move { task.await.map_err(|e| e.to_string())? })
    }

    fn state(&self, request: Value) -> Answer {
        let _runtime = self.handle.enter();
        let answer = self.engine.workflow_state(&self.running, &request, None);
        Box::pin(async move { answer })
    }

    fn progress(&self, progress: Progress) {
        // A later save it plans runs on the engine's runtime, not the program's thread
        let _runtime = self.handle.enter();
        self.engine.workflow_progress(&self.running, progress);
    }
}

/// What one shared value adds to the state as JSON: the quoted key, a colon, the value and a comma
fn entry_size(key: &str, value: &Value) -> usize {
    key.len() + 4 + serde_json::to_string(value).map_or(0, |v| v.len())
}

/// Commands a workflow may declare, and how long each may be
const MAX_COMMANDS: usize = 10;
const MAX_COMMAND: usize = 500;

/// How much the shared state may hold
const MAX_STATE_KEYS: usize = 100;
const MAX_STATE_KEY: usize = 100;
const MAX_STATE_BYTES: usize = 256 * 1024;

/// Choices a question may offer, and how long its parts may be
const MAX_OPTIONS: usize = 10;
const MAX_QUESTION: usize = 2000;
const MAX_LABEL: usize = 200;
const MAX_WRITTEN: usize = 4000;

/// What `plyfold.ask` was given, checked: `{ question, options?, multiple?, other? }`, each option a label or
/// `{ label, description? }`
fn question_of(request: Value) -> Result<WorkflowQuestion, String> {
    let question = request["question"].as_str().map(str::trim).unwrap_or_default();
    if question.is_empty() || question.len() > MAX_QUESTION {
        return Err(format!("plyfold.ask needs a question of 1 to {MAX_QUESTION} bytes."));
    }
    let raw = match &request["options"] {
        Value::Null => Vec::new(),
        Value::Array(items) => items.clone(),
        _ => return Err("options must be a list of labels or { label, description } objects.".into()),
    };
    if raw.len() > MAX_OPTIONS {
        return Err(format!("plyfold.ask offers at most {MAX_OPTIONS} options."));
    }
    let mut options: Vec<WorkflowOption> = Vec::new();
    for item in raw {
        let (label, description) = match &item {
            Value::String(label) => (label.trim().to_string(), None),
            Value::Object(o) => (
                o.get("label").and_then(Value::as_str).unwrap_or_default().trim().to_string(),
                o.get("description").and_then(Value::as_str).map(|d| clip(d.trim(), MAX_QUESTION)).filter(|d| !d.is_empty()),
            ),
            _ => return Err("Each option is a label or a { label, description } object.".into()),
        };
        if label.is_empty() || label.len() > MAX_LABEL {
            return Err(format!("Each option needs a label of 1 to {MAX_LABEL} bytes."));
        }
        if options.iter().any(|o| o.label == label) {
            return Err(format!("The option {label} is given twice."));
        }
        options.push(WorkflowOption { label, description });
    }
    let multiple = request["multiple"].as_bool().unwrap_or(false) && !options.is_empty();
    // With no choices, the answer is written
    let other = request["other"].as_bool().unwrap_or(false) || options.is_empty();
    Ok(WorkflowQuestion { question: question.to_string(), options, multiple, other })
}

/// The person's answer, checked against the question: a string, or a list of strings when several may be picked
fn checked_answer(question: &WorkflowQuestion, answer: Value) -> Result<Value, String> {
    let allowed = |s: &str| -> Result<String, String> {
        let s = s.trim();
        if question.options.iter().any(|o| o.label == s) {
            return Ok(s.to_string());
        }
        if question.other && !s.is_empty() && s.len() <= MAX_WRITTEN {
            return Ok(s.to_string());
        }
        Err("The answer is not one of the choices.".into())
    };
    match answer {
        // Several may be picked: the program always gets a list
        Value::String(s) if question.multiple => Ok(json!([allowed(&s)?])),
        Value::String(s) => Ok(Value::String(allowed(&s)?)),
        Value::Array(items) if question.multiple => {
            let picked = items
                .iter()
                .map(|i| i.as_str().ok_or_else(|| "The answer is a list of labels.".to_string()).and_then(allowed))
                .collect::<Result<Vec<_>, _>>()?;
            if picked.is_empty() {
                return Err("Pick at least one choice.".into());
            }
            Ok(json!(picked))
        }
        _ => Err("The answer is a label, or a list of labels when several may be picked.".into()),
    }
}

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

/// What an Ultra Workflow's task_start adds to a `plyfold.agent` call
#[derive(Default)]
struct Spawn {
    /// The access the task gets (held to the workflow's), instead of the workflow's own
    access: Option<Access>,
    /// The task the session works on
    task: Option<String>,
}

/// Sessions a workflow started for its work, and those waiting for a place: an Ultra Workflow's orchestrator does
/// not count
fn task_sessions(w: &WorkflowRecord) -> usize {
    let orchestrator = w.ultra.as_ref().and_then(|u| u.orchestrator.as_deref());
    w.agents.iter().filter(|a| Some(a.session.as_str()) != orchestrator).count()
}

/// Sessions a workflow may start (a record from before limits has none, so the engine's)
fn session_limit(g: &WorkflowGovernance) -> usize {
    if g.max_sessions == 0 { MAX_SESSIONS } else { (g.max_sessions as usize).min(MAX_SESSIONS) }
}

const NO_SESSIONS: &str = "This script never calls plyfold.agent, so it would start no session. Do not run a workflow to inspect the API: the run_workflow description is all of it. plyfold.agent({ prompt, profile?, title?, model?, effort?, workspace?: 'worktree' | 'shared' | 'none', from?: session, schema?, retries?: 0 to 3, timeout_minutes? }) resolves to { session, title, profile, status, text, branch, changes, error }, and data with a schema; plyfold.reply(session, prompt, { schema? }) sends a follow-up; plyfold.ask(question or { question, options?, multiple?, other? }) asks the person and resolves to their answer; plyfold.phase(text) and plyfold.log(...values) show progress; inputs is the inputs argument; the return value is the result.";

fn no_profile(profile: &str) -> String {
    format!("There is no profile named {profile}. Call list_profiles for the names.")
}

/// A `plyfold.agent` call, checked: where the session works, its profile and title
struct AgentCall {
    req: AgentRequest,
    workspace: Workspace,
    profile: String,
    title: String,
}

/// The checks on a `plyfold.agent` call that need nothing started, shared by the real run and the dry run. `started`
/// are the sessions the workflow started so far
fn agent_call(
    request: Value,
    started: &[String],
    default_profile: Option<String>,
    governance: &WorkflowGovernance,
    asking_profile: &str,
    known: &dyn Fn(&str) -> bool,
) -> Result<AgentCall, String> {
    let req: AgentRequest = serde_json::from_value(request).map_err(|e| format!("Invalid plyfold.agent arguments: {e}"))?;
    if let Some(schema) = &req.schema {
        plyfold_workflow::schema::check_schema(schema).map_err(|e| format!("plyfold.agent: {e}"))?;
    }
    if req.retries.is_some_and(|r| r > MAX_RETRIES) {
        return Err(format!("plyfold.agent: retries is 0 to {MAX_RETRIES}."));
    }
    if req.timeout_minutes.is_some_and(|t| !(t > 0.0 && t <= MAX_TIMEOUT_MINUTES)) {
        return Err(format!("plyfold.agent: timeout_minutes is more than 0 and at most {MAX_TIMEOUT_MINUTES}."));
    }
    // An empty prompt is refused as such, before the schema's instruction is added
    crate::prompt_file::check_prompt(&req.prompt)?;
    // A long prompt is handed over as a file when it is sent (see prompt_file); only one over the cap is refused
    crate::prompt_file::check_prompt(&prompt_with_schema(&req.prompt, req.schema.as_ref()))?;
    let workspace = match req.workspace.as_deref().unwrap_or("worktree") {
        "worktree" => Workspace::Worktree,
        "shared" => Workspace::Shared,
        "none" => Workspace::None,
        other => return Err(format!("workspace is \"worktree\", \"shared\" or \"none\", not \"{other}\".")),
    };
    if req.from.is_some() && workspace != Workspace::Worktree {
        return Err("from only works with a worktree of its own.".into());
    }
    if let Some(from) = &req.from
        && !started.contains(from)
    {
        return Err("from takes a session this workflow started.".into());
    }
    let profile = req.profile.clone().or(default_profile).unwrap_or_else(|| governance.profiles.first().cloned().unwrap_or_else(|| asking_profile.to_string()));
    if !known(&profile) {
        return Err(no_profile(&profile));
    }
    if !governance.profiles.is_empty() && !governance.profiles.contains(&profile) {
        return Err(format!("This workflow may only use the profiles {}.", governance.profiles.join(", ")));
    }
    let title = req.title.clone().filter(|t| !t.trim().is_empty()).map(|t| t.chars().take(MAX_TITLE).collect()).unwrap_or_else(|| title_of(&req.prompt));
    Ok(AgentCall { req, workspace, profile, title })
}

/// The checks on a `plyfold.reply` call; the schema it asks for, if any
fn reply_call(started: &[String], session: &str, prompt: &str, options: Value) -> Result<Option<Value>, String> {
    if !started.iter().any(|s| s == session) {
        return Err("plyfold.reply only takes a session this workflow started.".into());
    }
    let options: ReplyOptions = match options {
        Value::Null => ReplyOptions::default(),
        options => serde_json::from_value(options).map_err(|e| format!("Invalid plyfold.reply options (it takes {{ schema }}): {e}"))?,
    };
    if let Some(schema) = &options.schema {
        plyfold_workflow::schema::check_schema(schema).map_err(|e| format!("plyfold.reply: {e}"))?;
    }
    crate::prompt_file::check_prompt(prompt)?;
    crate::prompt_file::check_prompt(&prompt_with_schema(prompt, options.schema.as_ref()))?;
    Ok(options.schema)
}

/// A prompt with the instruction to end the answer with a value of `schema`, when there is one
fn prompt_with_schema(prompt: &str, schema: Option<&Value>) -> String {
    match schema {
        Some(schema) => format!("{prompt}{}", plyfold_workflow::schema::instruction(schema)),
        None => prompt.to_string(),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FollowUp {
    Retry,
    Reask,
}

/// The checks on a `plyfold.run` call: the command as declared, and the session it runs in (none: the asking one's)
fn run_call(request: &Value, declared: &[String], started: &[String]) -> Result<(String, Option<String>), String> {
    let command = request["command"].as_str().unwrap_or_default().trim().to_string();
    if !declared.contains(&command) {
        let list = if declared.is_empty() { "none were declared".to_string() } else { declared.join(", ") };
        return Err(format!("\"{command}\" is not one of the workflow's commands ({list}). Declare it in run_workflow's commands."));
    }
    match request["session"].as_str() {
        Some(s) if started.iter().any(|o| o == s) => Ok((command, Some(s.to_string()))),
        Some(_) => Err("plyfold.run takes a session this workflow started.".into()),
        None => Ok((command, None)),
    }
}

/// A `plyfold.state` call, checked
enum StateCall {
    Get(Option<String>),
    Set(String, Value),
}

fn state_call(request: &Value) -> Result<StateCall, String> {
    let key = match &request["key"] {
        Value::Null => None,
        Value::String(k) if !k.is_empty() && k.chars().count() <= MAX_STATE_KEY => Some(k.clone()),
        _ => return Err(format!("A key is a string of 1 to {MAX_STATE_KEY} characters.")),
    };
    match request["op"].as_str() {
        Some("get") => Ok(StateCall::Get(key)),
        Some("set") => Ok(StateCall::Set(key.ok_or("Setting a value needs a key.")?, request.get("value").cloned().unwrap_or(Value::Null))),
        _ => Err("The op is get or set.".into()),
    }
}

fn read_state(state: &serde_json::Map<String, Value>, key: Option<String>) -> Value {
    match key {
        Some(key) => state.get(&key).cloned().unwrap_or(Value::Null),
        None => Value::Object(state.clone()),
    }
}

/// The sizes of the shared values once `key` is set to `value` (null removes it), if that stays within the limits
fn resized(sizes: &HashMap<String, usize>, key: &str, value: &Value) -> Result<HashMap<String, usize>, String> {
    let mut next = sizes.clone();
    if value.is_null() {
        next.remove(key);
    } else {
        next.insert(key.to_string(), entry_size(key, value));
    }
    if next.len() > MAX_STATE_KEYS {
        return Err(format!("The shared state holds at most {MAX_STATE_KEYS} keys."));
    }
    if 2 + next.values().sum::<usize>() > MAX_STATE_BYTES {
        return Err(format!("The shared state holds at most {} KB.", MAX_STATE_BYTES / 1024));
    }
    Ok(next)
}

/// Check a script before the person is asked to allow it: compile it and run it against [`DryRunHost`] (see
/// `plyfold_workflow::dry_run`). The error says what went wrong, with the line when known
async fn dry_run(script: &str, inputs: Value, host: DryRunHost) -> Result<(), String> {
    let script = script.to_string();
    // QuickJS is not Send: like a real run, the check gets a thread and a runtime of its own
    tokio::task::spawn_blocking(move || {
        let rt = tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?;
        rt.block_on(plyfold_workflow::dry_run(&script, inputs, Arc::new(host), Limits::default()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The stub a dry run calls instead of the engine: it starts nothing and answers at once, with the same checks on
/// each call as the real one and results of the same shape
struct DryRunHost {
    known: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    asking_profile: String,
    default_profile: Option<String>,
    governance: WorkflowGovernance,
    made: Mutex<DryRun>,
}

/// What a dry run made so far: its pretend sessions (id, title, profile) and the shared values
#[derive(Default)]
struct DryRun {
    sessions: Vec<(String, String, String)>,
    state: serde_json::Map<String, Value>,
    sizes: HashMap<String, usize>,
}

impl DryRunHost {
    fn new(known: Arc<dyn Fn(&str) -> bool + Send + Sync>, asking_profile: &str, default_profile: Option<String>, governance: WorkflowGovernance) -> Self {
        Self { known, asking_profile: asking_profile.to_string(), default_profile, governance, made: Mutex::default() }
    }

    fn started(&self) -> Vec<String> {
        self.made.lock().unwrap().sessions.iter().map(|(id, _, _)| id.clone()).collect()
    }

    /// What `plyfold.agent` and `plyfold.reply` resolve to, as the real `child_value` shapes it
    fn session_value(id: &str, title: &str, profile: &str) -> Value {
        json!({
            "session": id,
            "title": title,
            "profile": profile,
            "status": "done",
            "text": "",
            "branch": format!("plyfold/{id}"),
            "changes": { "files": 0, "added": 0, "removed": 0 },
            "error": null,
            "notes": [],
        })
    }

    fn agent_now(&self, request: Value) -> Result<Value, String> {
        let call = agent_call(request, &self.started(), self.default_profile.clone(), &self.governance, &self.asking_profile, &*self.known)?;
        let mut made = self.made.lock().unwrap();
        let id = format!("dry-run-{}", made.sessions.len() + 1);
        made.sessions.push((id.clone(), call.title.clone(), call.profile.clone()));
        Ok(Self::typed(Self::session_value(&id, &call.title, &call.profile), call.req.schema.as_ref()))
    }

    fn reply_now(&self, session: &str, prompt: &str, options: Value) -> Result<Value, String> {
        let schema = reply_call(&self.started(), session, prompt, options)?;
        let made = self.made.lock().unwrap();
        let (id, title, profile) = made.sessions.iter().find(|(id, _, _)| id == session).cloned().unwrap_or_default();
        Ok(Self::typed(Self::session_value(&id, &title, &profile), schema.as_ref()))
    }

    /// With a schema, `data` holds a value that matches it, so a script that reads into it runs on
    fn typed(mut value: Value, schema: Option<&Value>) -> Value {
        if let Some(schema) = schema {
            value["data"] = plyfold_workflow::schema::sample(schema);
        }
        value
    }

    fn state_now(&self, request: &Value) -> Result<Value, String> {
        let mut made = self.made.lock().unwrap();
        match state_call(request)? {
            StateCall::Get(key) => Ok(read_state(&made.state, key)),
            StateCall::Set(key, value) => {
                made.sizes = resized(&made.sizes, &key, &value)?;
                if value.is_null() {
                    made.state.remove(&key);
                } else {
                    made.state.insert(key, value);
                }
                Ok(Value::Null)
            }
        }
    }
}

impl Host for DryRunHost {
    fn agent(&self, request: Value) -> Answer {
        let answer = self.agent_now(request);
        Box::pin(async move { answer })
    }

    fn reply(&self, session: String, prompt: String, options: Value) -> Answer {
        let answer = self.reply_now(&session, &prompt, options);
        Box::pin(async move { answer })
    }

    fn ask(&self, question: Value) -> Answer {
        // The first choice, as the person might pick it
        let answer = question_of(question).map(|q| match q.options.first() {
            None => Value::String(String::new()),
            Some(first) if q.multiple => json!([first.label]),
            Some(first) => Value::String(first.label.clone()),
        });
        Box::pin(async move { answer })
    }

    fn state(&self, request: Value) -> Answer {
        let answer = self.state_now(&request);
        Box::pin(async move { answer })
    }

    fn run(&self, request: Value) -> Answer {
        let answer = run_call(&request, &self.governance.commands, &self.started())
            .map(|(command, _)| json!({ "command": command, "status": "passed", "exit_code": 0, "output": "", "truncated": false, "duration_ms": 0 }));
        Box::pin(async move { answer })
    }

    fn progress(&self, _: Progress) {}
}

/// Whether a script calls plyfold.agent (directly or after taking it out of plyfold)
fn starts_sessions(script: &str) -> bool {
    let bytes = script.as_bytes();
    script.match_indices("agent").any(|(i, _)| {
        let before = script[..i].chars().next_back();
        if before.is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '$') {
            return false;
        }
        let rest = script[i + 5..].trim_start();
        let after = bytes.get(i + 5).copied();
        !after.is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'$') && rest.starts_with('(')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_script_must_call_agent() {
        assert!(starts_sessions("const r = await plyfold.agent({ prompt: 'x' }); return r;"));
        assert!(starts_sessions("const { agent } = plyfold; await Promise.all(xs.map((x) => agent ({ prompt: x })));"));
        assert!(!starts_sessions("return { keys: Object.keys(plyfold) };"));
        assert!(!starts_sessions("return { src: String(plyfold.agent), arity: plyfold.agent.length };"));
        assert!(!starts_sessions("return reagent(1);"));
        assert!(!starts_sessions("return agents(1);"));
    }

    fn stub(profiles: &[&str], commands: &[&str]) -> DryRunHost {
        let governance = WorkflowGovernance {
            access: Access::default(),
            profiles: profiles.iter().map(|p| p.to_string()).collect(),
            max_sessions: MAX_SESSIONS as u32,
            budget_tokens: None,
            commands: commands.iter().map(|c| c.to_string()).collect(),
        };
        DryRunHost::new(Arc::new(|p: &str| ["claude", "codex"].contains(&p)), "claude", None, governance)
    }

    async fn check(script: &str, host: DryRunHost) -> Result<(), String> {
        dry_run(script, json!({ "files": ["a.rs", "b.rs"] }), host).await
    }

    #[tokio::test]
    async fn a_valid_script_passes() {
        let script = r#"
            plyfold.phase("Fan out");
            const results = await Promise.all(inputs.files.map((f) => plyfold.agent({ prompt: `Test ${f}`, profile: "codex" })));
            const fixed = await plyfold.reply(results[0].session, "Fix it");
            const next = await plyfold.agent({ prompt: "Go on", from: fixed.session });
            const picked = await plyfold.ask({ question: "Which?", options: ["a", "b"] });
            await plyfold.state.set("done", results.map((r) => r.branch));
            const check = await plyfold.run("npm test", { session: next.session });
            plyfold.log(picked, check.status, results[0].changes.files);
            return { status: results.map((r) => r.status), text: next.text };
        "#;
        assert_eq!(check(script, stub(&[], &["npm test"])).await, Ok(()));
    }

    #[tokio::test]
    async fn the_stub_results_have_the_real_shape() {
        let host = stub(&[], &["npm test"]);
        let agent = host.agent_now(json!({ "prompt": "Add tests", "title": "Tests" })).unwrap();
        assert_eq!(
            agent,
            json!({ "session": "dry-run-1", "title": "Tests", "profile": "claude", "status": "done", "text": "", "branch": "plyfold/dry-run-1",
                    "changes": { "files": 0, "added": 0, "removed": 0 }, "error": null, "notes": [] })
        );
        assert_eq!(host.agent_now(json!({ "prompt": "More" })).unwrap()["session"], "dry-run-2");
        let run = host.run(json!({ "command": "npm test" })).await.unwrap();
        assert_eq!(run, json!({ "command": "npm test", "status": "passed", "exit_code": 0, "output": "", "truncated": false, "duration_ms": 0 }));
        assert_eq!(host.ask(json!({ "question": "Go?" })).await.unwrap(), json!(""));
        assert_eq!(host.ask(json!({ "question": "Which?", "options": ["x", "y"], "multiple": true })).await.unwrap(), json!(["x"]));
    }

    #[tokio::test]
    async fn a_syntax_error_fails_with_its_line() {
        let script = "const a = 1;\nconst b = (;\nawait plyfold.agent({ prompt: 'x' });";
        let error = check(script, stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("line 2, column"), "{error}");
    }

    #[tokio::test]
    async fn an_unknown_api_member_fails_with_its_line() {
        let script = "const r = await plyfold.agent({ prompt: 'x' });\nawait plyfold.agnet({ prompt: 'y' });";
        let error = check(script, stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("not a function") && error.contains("line 2"), "{error}");
        // A property read on undefined
        let error = check("const r = await plyfold.agent({ prompt: 'x' });\nreturn r.result.text;", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("cannot read property") && error.contains("line 2"), "{error}");
    }

    #[tokio::test]
    async fn an_undeclared_command_fails() {
        let script = "const s = await plyfold.agent({ prompt: 'x' });\nawait plyfold.run('npm run lint', { session: s.session });\nreturn 1;";
        let error = check(script, stub(&[], &["npm test"])).await.unwrap_err();
        assert!(error.contains("not one of the workflow's commands"), "{error}");
        // Refused as for real: a script that catches the refusal goes on
        let script = "await plyfold.agent({ prompt: 'x' });\ntry { await plyfold.run('npm run lint'); } catch (e) { return String(e); }";
        assert_eq!(check(script, stub(&[], &["npm test"])).await, Ok(()));
        // Declared exactly as written
        let script = "const s = await plyfold.agent({ prompt: 'x' });\nawait plyfold.run('npm run lint', { session: s.session });";
        assert_eq!(check(script, stub(&[], &["npm run lint"])).await, Ok(()));
    }

    #[tokio::test]
    async fn bad_agent_arguments_fail() {
        let unknown = check("await plyfold.agent({ prompt: 'x', profile: 'gemini' });", stub(&[], &[])).await.unwrap_err();
        assert!(unknown.contains("no profile named gemini"), "{unknown}");
        let outside = check("await plyfold.agent({ prompt: 'x', profile: 'codex' });", stub(&["claude"], &[])).await.unwrap_err();
        assert!(outside.contains("may only use the profiles claude"), "{outside}");
        let empty = check("await plyfold.agent({ prompt: '  ' });", stub(&[], &[])).await.unwrap_err();
        assert!(empty.contains("prompt is empty"), "{empty}");
        let workspace = check("await plyfold.agent({ prompt: 'x', workspace: 'tmp' });", stub(&[], &[])).await.unwrap_err();
        assert!(workspace.contains("workspace is"), "{workspace}");
        let from = check("await plyfold.agent({ prompt: 'x', from: 's123' });", stub(&[], &[])).await.unwrap_err();
        assert!(from.contains("from takes a session"), "{from}");
    }

    #[tokio::test]
    async fn a_bad_schema_fails_the_check_with_its_place() {
        let error =
            check("await plyfold.agent({ prompt: 'x', schema: { type: 'object', properties: { n: { type: 'int' } } } });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("plyfold.agent: schema.properties.n.type") && error.contains("not one of"), "{error}");
        let error = check("await plyfold.agent({ prompt: 'x', schema: { type: 'string', pattern: '^a' } });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("\"pattern\" is not supported"), "{error}");
        let error =
            check("const r = await plyfold.agent({ prompt: 'x' });\nawait plyfold.reply(r.session, 'y', { schema: { required: 'a' } });", stub(&[], &[]))
                .await
                .unwrap_err();
        assert!(error.contains("plyfold.reply: schema.required"), "{error}");
        let error =
            check("const r = await plyfold.agent({ prompt: 'x' });\nawait plyfold.reply(r.session, 'y', { retries: 2 });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("plyfold.reply options"), "{error}");
    }

    #[tokio::test]
    async fn retries_and_timeout_are_checked() {
        let error = check("await plyfold.agent({ prompt: 'x', retries: 4 });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("retries is 0 to 3"), "{error}");
        let error = check("await plyfold.agent({ prompt: 'x', retries: -1 });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("Invalid plyfold.agent arguments"), "{error}");
        for bad in ["0", "-5", "241"] {
            let error = check(&format!("await plyfold.agent({{ prompt: 'x', timeout_minutes: {bad} }});"), stub(&[], &[])).await.unwrap_err();
            assert!(error.contains("timeout_minutes is more than 0"), "{bad}: {error}");
        }
        assert_eq!(check("await plyfold.agent({ prompt: 'x', retries: 3, timeout_minutes: 0.5 });", stub(&[], &[])).await, Ok(()));
    }

    #[tokio::test]
    async fn a_typed_call_resolves_with_a_matching_sample_in_the_check() {
        // A script that reads into data runs on in the check
        let script = r#"
            const schema = { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "object", properties: { path: { type: "string" } } } } } };
            const survey = await plyfold.agent({ prompt: "List the files", schema });
            await Promise.all(survey.data.files.map((f) => plyfold.agent({ prompt: `Test ${f.path.toUpperCase()}` })));
            const again = await plyfold.reply(survey.session, "Count them", { schema: { type: "integer" } });
            return again.data + 1;
        "#;
        assert_eq!(check(script, stub(&[], &[])).await, Ok(()));
        let host = stub(&[], &[]);
        let typed = host.agent_now(json!({ "prompt": "x", "schema": { "enum": ["yes", "no"] } })).unwrap();
        assert_eq!(typed["data"], json!("yes"));
        assert!(host.agent_now(json!({ "prompt": "x" })).unwrap().get("data").is_none());
    }

    #[test]
    fn a_schema_prompt_ends_with_the_instruction() {
        let schema = json!({ "type": "integer" });
        let prompt = prompt_with_schema("Count the files", Some(&schema));
        assert!(prompt.starts_with("Count the files\n\nEnd your answer with one fenced ```json"), "{prompt}");
        assert_eq!(prompt_with_schema("Count the files", None), "Count the files");
        assert!(continue_prompt("API Error: 500").contains("API Error: 500"));
    }

    #[tokio::test]
    async fn long_prompts_pass_the_check_and_only_those_over_the_cap_fail() {
        use crate::prompt_file::{MAX_INLINE_PROMPT, MAX_PROMPT};
        // Built in the script, as a survey builds them from earlier answers
        let long = format!(
            "const r = await plyfold.agent({{ prompt: 'あ'.repeat({}) }});\nawait plyfold.reply(r.session, 'x'.repeat({}));",
            MAX_INLINE_PROMPT, MAX_PROMPT
        );
        assert_eq!(check(&long, stub(&[], &[])).await, Ok(()));
        let over = format!("await plyfold.agent({{ prompt: 'x'.repeat({}) }});", MAX_PROMPT + 1);
        let error = check(&over, stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("over the limit") && error.contains("summary"), "{error}");
        let over_reply = format!("const r = await plyfold.agent({{ prompt: 'x' }});\nawait plyfold.reply(r.session, 'x'.repeat({}));", MAX_PROMPT + 1);
        let error = check(&over_reply, stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("over the limit"), "{error}");
    }

    #[tokio::test]
    async fn the_check_before_asking_writes_no_prompt_file() {
        let dir = std::env::temp_dir().join(format!("plyfold-dry-run-prompts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (state, repo) = (dir.join("state"), dir.join("repo"));
        std::fs::create_dir_all(&state).unwrap();
        std::fs::create_dir_all(&repo).unwrap();
        let engine = Engine::open(crate::EngineOptions {
            state_dir: state.clone(),
            data_dir: None,
            config: plyfold_profile::Config::from_toml("[agents.mock]\ncommand = \"mock\"\n").unwrap(),
            secrets: Arc::new(plyfold_profile::MemoryStore::default()),
            stall_after: Duration::from_secs(60),
        })
        .unwrap();
        let asking = engine
            .store()
            .create_session(plyfold_store::NewSession {
                title: "t".into(),
                profile: "mock".into(),
                agent: "mock".into(),
                repo_path: Some(repo.display().to_string()),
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
            .unwrap();
        let request = |script: String| WorkflowRequest {
            script,
            title: None,
            inputs: None,
            profile: None,
            concurrency: None,
            access: None,
            profiles: None,
            max_sessions: None,
            budget_tokens: None,
            commands: None,
        };
        let script = |size: usize, workspace: &str| format!("await plyfold.agent({{ prompt: 'x'.repeat({size}), workspace: '{workspace}' }});");

        let over = engine.request_workflow(&asking.id, request(script(crate::prompt_file::MAX_PROMPT + 1, "shared"))).await.unwrap_err();
        assert!(over.to_string().contains("over the limit"), "{over}");
        for workspace in ["worktree", "shared", "none"] {
            let size = crate::prompt_file::MAX_INLINE_PROMPT * 4;
            let record = engine.request_workflow(&asking.id, request(script(size, workspace))).await.unwrap();
            assert_eq!(record.status, WorkflowStatus::Pending);
            // Answered, so the next request is not refused as a second one waiting
            assert!(engine.store().transition_workflow(&record.id, WorkflowStatus::Pending, WorkflowStatus::Denied).unwrap());
        }
        assert!(!state.join("prompts").exists() && !state.join("superweave").exists(), "nothing under the state directory");
        assert!(!repo.join(".plyfold").exists(), "nothing in the person's folder");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_script_that_loops_until_a_check_passes_is_cut_and_passes() {
        // The stub's text never says DONE, so this would loop for ever
        let script = r#"
            let r = await plyfold.agent({ prompt: "Fix the tests" });
            while (!r.text.includes("DONE")) {
                await plyfold.run("npm test", { session: r.session });
                r = await plyfold.reply(r.session, "Not yet: go on");
            }
            return r.text;
        "#;
        let started = Instant::now();
        assert_eq!(check(script, stub(&[], &["npm test"])).await, Ok(()));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn a_script_that_throws_or_starts_nothing_fails() {
        let thrown = check("await plyfold.agent({ prompt: 'x' });\nthrow new Error('boom');", stub(&[], &[])).await.unwrap_err();
        assert!(thrown.contains("boom") && thrown.contains("line 2"), "{thrown}");
        // Calls agent only on a path the run never takes
        let none = check("if (inputs.files.length > 5) await plyfold.agent({ prompt: 'x' });\nreturn 0;", stub(&[], &[])).await.unwrap_err();
        assert!(none.contains("without calling plyfold.agent"), "{none}");
    }
}
