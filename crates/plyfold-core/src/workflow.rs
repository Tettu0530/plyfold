//! Superweave: an agent hands Plyfold a JavaScript program (the `run_workflow` tool of the plyfold-mailbox MCP
//! server). The person allows it from the workflow card; then the program runs in `plyfold-workflow`'s isolated
//! runtime, starts sessions with `plyfold.agent`, and its return value comes back to the session that asked as a
//! message. Every session it starts is an ordinary session, the child of the asking one (`delegate_of`), so the
//! window shows it like a delegated one.
use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use plyfold_store::{SessionStatus, ToolActivity, WorkflowAgent, WorkflowRecord, WorkflowStatus, now_ms};
use plyfold_workflow::{Host, Limits, Outcome, Progress, StopHandle};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::Semaphore;

use crate::delegate::{TurnEnd, title_of, turn_end};
use crate::{Category, CoreError, Engine, EngineEvent, StartSession};

/// Sessions one workflow may start
pub const MAX_SESSIONS: usize = 50;
pub const DEFAULT_CONCURRENCY: u32 = 4;
pub const MAX_CONCURRENCY: u32 = 8;
/// `plyfold.log` lines kept
const MAX_LOG: usize = 200;
/// What the result may take up in the asking agent's context
const MAX_RESULT: usize = 12_000;
const MAX_PROMPT: usize = 60_000;
/// How long run_workflow waits for the person to allow the workflow, by what the asking agent tolerates
pub const APPROVAL_WAIT_LONG: Duration = Duration::from_secs(600);
pub const APPROVAL_WAIT_SHORT: Duration = Duration::from_secs(50);
/// What a workflow keeps of each prompt for its card
const PROMPT_SHOWN: usize = 2_000;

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
    #[serde(default)]
    workspace: Option<String>,
}

/// A workflow that was allowed and has not finished
pub(crate) struct Running {
    stop: StopHandle,
    record: Mutex<WorkflowRecord>,
    slots: Arc<Semaphore>,
}

pub(crate) type Registry = Mutex<HashMap<String, Arc<Running>>>;

fn refused(reason: &str) -> CoreError {
    CoreError::SessionMessage(reason.to_string())
}

/// A record as the window gets it: the script only while it waits to be allowed (it can be long)
fn shown(w: &WorkflowRecord) -> WorkflowRecord {
    let mut w = w.clone();
    if w.status != WorkflowStatus::Pending {
        w.script.clear();
    }
    w
}

impl Engine {
    /// Record an agent's request; nothing runs until the person allows it
    pub async fn request_workflow(&self, parent: &str, req: WorkflowRequest) -> Result<WorkflowRecord, CoreError> {
        let store = self.store();
        let asking = store.get_session(parent)?;
        if asking.side_of.is_some() || asking.trashed_at.is_some() || asking.chat {
            return Err(refused("Only a coding session can run a workflow."));
        }
        if asking.delegate_of.is_some() {
            return Err(refused("A session started by delegate or a workflow cannot run a workflow."));
        }
        if asking.repo_path.is_none() {
            return Err(refused("A workflow needs a repository."));
        }
        if req.script.trim().is_empty() || req.script.len() > plyfold_workflow::MAX_SCRIPT {
            return Err(refused(&format!("The script is empty or longer than {} bytes.", plyfold_workflow::MAX_SCRIPT)));
        }
        if let Some(profile) = &req.profile {
            self.workflow_profile_exists(profile)?;
        }
        let record = WorkflowRecord {
            id: format!("w{}", crate::mailbox::token().unwrap_or_default()),
            session_id: parent.to_string(),
            title: req.title.filter(|t| !t.trim().is_empty()).map(|t| t.chars().take(80).collect()).unwrap_or_else(|| "Superweave".into()),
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
        };
        store.insert_workflow(&record)?;
        self.inner.emit(EngineEvent::Workflow { workflow: shown(&record) });
        Ok(record)
    }

    /// The workflows a session asked for, oldest first
    pub fn workflows(&self, session: &str) -> Result<Vec<WorkflowRecord>, CoreError> {
        Ok(self.store().workflows_of(session)?.iter().map(shown).collect())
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

    /// The person allowed it: run the program
    pub fn approve_workflow(&self, id: &str) -> Result<(), CoreError> {
        let mut record = self.store().get_workflow(id)?;
        if record.status != WorkflowStatus::Pending {
            return Err(refused("This workflow is not waiting to be allowed."));
        }
        record.status = WorkflowStatus::Running;
        let running =
            Arc::new(Running { stop: StopHandle::default(), slots: Arc::new(Semaphore::new(record.concurrency as usize)), record: Mutex::new(record.clone()) });
        self.inner.workflows.lock().unwrap().insert(id.to_string(), running.clone());
        self.save_workflow(&record);

        let engine = self.clone();
        tokio::spawn(async move {
            let host: Arc<dyn Host> = Arc::new(EngineHost { engine: engine.clone(), running: running.clone(), handle: tokio::runtime::Handle::current() });
            let (script, inputs, stop) = (record.script.clone(), record.inputs.clone(), running.stop.clone());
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
        if record.status != WorkflowStatus::Pending {
            return Err(refused("This workflow is not waiting to be allowed."));
        }
        record.status = WorkflowStatus::Denied;
        record.finished_at = Some(now_ms());
        self.save_workflow(&record);
        self.hand_back_workflow(&record).await;
        Ok(())
    }

    /// Stop the program and every session it started that is still working
    pub async fn stop_workflow(&self, id: &str) -> Result<(), CoreError> {
        let running = self.inner.workflows.lock().unwrap().get(id).cloned();
        let Some(running) = running else {
            // Not running: a pending one is declined
            return self.deny_workflow(id).await;
        };
        running.stop.stop();
        let sessions: Vec<String> = running.record.lock().unwrap().agents.iter().map(|a| a.session.clone()).collect();
        for session in sessions {
            if let Ok(rec) = self.store().get_session(&session)
                && matches!(rec.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission)
            {
                let _ = self.cancel(&session).await;
            }
        }
        Ok(())
    }

    fn workflow_profile_exists(&self, profile: &str) -> Result<(), CoreError> {
        let config = self.inner.config.read().unwrap();
        if config.profiles.contains_key(profile) || config.agents.contains_key(profile) {
            Ok(())
        } else {
            Err(refused(&format!("There is no profile named {profile}. Call list_profiles for the names.")))
        }
    }

    fn save_workflow(&self, record: &WorkflowRecord) {
        if let Err(e) = self.store().update_workflow(record) {
            tracing::warn!("cannot save workflow: {e}");
        }
        self.inner.emit(EngineEvent::Workflow { workflow: shown(record) });
    }

    fn change_workflow(&self, running: &Running, change: impl FnOnce(&mut WorkflowRecord)) {
        let record = {
            let mut record = running.record.lock().unwrap();
            change(&mut record);
            record.clone()
        };
        self.save_workflow(&record);
    }

    async fn finish_workflow(&self, running: &Running, outcome: Outcome) {
        self.change_workflow(running, |w| {
            match outcome {
                Outcome::Done(value) => {
                    w.status = WorkflowStatus::Done;
                    w.result = Some(value);
                }
                Outcome::Failed(error) => {
                    w.status = WorkflowStatus::Failed;
                    w.error = Some(error);
                }
                Outcome::Stopped => w.status = WorkflowStatus::Stopped,
            }
            w.finished_at = Some(now_ms());
        });
        let record = running.record.lock().unwrap().clone();
        self.inner.workflows.lock().unwrap().remove(&record.id);
        self.hand_back_workflow(&record).await;
    }

    /// The outcome, as a message to the session that asked
    async fn hand_back_workflow(&self, record: &WorkflowRecord) {
        let Ok(to) = self.store().get_session(&record.session_id) else { return };
        let sessions: Vec<Value> = record
            .agents
            .iter()
            .filter_map(|a| self.store().get_session(&a.session).ok())
            .map(|s| json!({"session": s.id, "title": s.title, "profile": s.profile, "branch": s.branch}))
            .collect();
        let mut text = serde_json::to_string_pretty(&json!({
            "workflow": record.id,
            "title": record.title,
            "status": record.status,
            "result": record.result,
            "error": record.error,
            "sessions": sessions,
        }))
        .unwrap_or_default();
        if text.len() > MAX_RESULT {
            let cut = (0..=MAX_RESULT).rev().find(|i| text.is_char_boundary(*i)).unwrap_or(0);
            text.truncate(cut);
            text.push_str("\n\n[cut: the full result is in the workflow card]");
        }
        // Shown as from the workflow, not from a session
        let mut from = to.clone();
        from.id = record.id.clone();
        from.title = format!("Superweave: {}", record.title);
        self.deliver_delegate_result(from, to, text).await;
    }

    async fn workflow_agent(&self, running: &Running, request: Value) -> Result<Value, String> {
        let req: AgentRequest = serde_json::from_value(request).map_err(|e| format!("Invalid plyfold.agent arguments: {e}"))?;
        if req.prompt.trim().is_empty() || req.prompt.len() > MAX_PROMPT {
            return Err("The prompt is empty or too long.".into());
        }
        if let Some(workspace) = req.workspace.as_deref().filter(|w| *w != "worktree") {
            return Err(format!("workspace \"{workspace}\" is not supported yet; sessions get their own worktree."));
        }
        let (parent, default_profile) = {
            let w = running.record.lock().unwrap();
            if w.agents.len() >= MAX_SESSIONS {
                return Err(format!("A workflow can start at most {MAX_SESSIONS} sessions."));
            }
            (w.session_id.clone(), w.profile.clone())
        };
        let asking = self.store().get_session(&parent).map_err(|e| e.to_string())?;
        let profile = req.profile.clone().or(default_profile).unwrap_or_else(|| asking.profile.clone());
        self.workflow_profile_exists(&profile).map_err(|e| e.to_string())?;
        let repo = asking.repo_path.clone().ok_or("The session that asked has no repository.")?;

        // Queued beyond the concurrency; the place counts against the session limit from the call
        let placeholder = format!("pending:{}", crate::mailbox::token().unwrap_or_default());
        let title = req.title.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| title_of(&req.prompt));
        {
            let mut w = running.record.lock().unwrap();
            if w.agents.len() >= MAX_SESSIONS {
                return Err(format!("A workflow can start at most {MAX_SESSIONS} sessions."));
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

        let worktree = plyfold_worktree::head(std::path::Path::new(&repo)).is_some();
        let store = self.store();
        let started = self
            .start_session_with_created(StartSession { profile: profile.clone(), title, repo: repo.into(), worktree }, |rec| {
                let _ = store.set_delegate_of(&rec.id, &parent);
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
        self.change_workflow(running, |_| {});

        let mut notes = Vec::new();
        for (category, value) in [(Category::Model, &req.model), (Category::ThoughtLevel, &req.effort)] {
            if let Some(value) = value
                && let Err(e) = self.set_by_category(&child.id, category, value).await
            {
                notes.push(format!("{value}: {e}"));
            }
        }
        self.run_child_turn(running, &child.id, &req.prompt, notes).await
    }

    async fn workflow_reply(&self, running: &Running, session: String, prompt: String) -> Result<Value, String> {
        if !running.record.lock().unwrap().agents.iter().any(|a| a.session == session) {
            return Err("plyfold.reply only takes a session this workflow started.".into());
        }
        if prompt.trim().is_empty() || prompt.len() > MAX_PROMPT {
            return Err("The prompt is empty or too long.".into());
        }
        let Ok(_slot) = running.slots.clone().acquire_owned().await else { return Err("The workflow was stopped.".into()) };
        if running.stop.stopped() {
            return Err("The workflow was stopped.".into());
        }
        if !self.is_running(&session) {
            self.reopen_session(&session).await.map_err(|e| e.to_string())?;
        }
        self.run_child_turn(running, &session, &prompt, Vec::new()).await
    }

    /// Send `prompt` and wait for the turn to end: what `plyfold.agent` and `plyfold.reply` resolve to
    async fn run_child_turn(&self, running: &Running, id: &str, prompt: &str, notes: Vec<String>) -> Result<Value, String> {
        self.mark_agent(running, id, None);
        // Listen before sending, so a quick turn cannot end unseen
        let mut events = self.subscribe();
        let end = match self.prompt(id, prompt).await {
            Ok(()) => turn_end(&mut events, id).await,
            Err(e) => TurnEnd::Ended { stop_reason: None, error: Some(e.to_string()) },
        };
        self.mark_agent(running, id, Some(now_ms()));
        Ok(self.child_value(id, end, notes))
    }

    /// When a session's latest turn ended; None while one is under way
    fn mark_agent(&self, running: &Running, id: &str, finished_at: Option<i64>) {
        self.change_workflow(running, |w| {
            for agent in w.agents.iter_mut().filter(|a| a.session == id) {
                agent.finished_at = finished_at;
            }
        });
    }

    /// What each session of a workflow did with its tools, by session
    pub fn workflow_activity(&self, id: &str) -> Result<HashMap<String, ToolActivity>, CoreError> {
        let record = self.workflow(id)?;
        let mut out = HashMap::new();
        for agent in record.agents.iter().filter(|a| !a.queued()) {
            out.insert(agent.session.clone(), self.store().tool_activity(&agent.session)?);
        }
        Ok(out)
    }

    fn child_value(&self, id: &str, end: TurnEnd, notes: Vec<String>) -> Value {
        let r = self.delegate_result(id, end, notes);
        json!({
            "session": r.session,
            "title": r.title,
            "profile": r.profile,
            "status": r.status,
            "text": r.answer.unwrap_or_default(),
            "branch": r.branch,
            "changes": r.changes,
            "error": r.error,
            "notes": r.notes,
        })
    }

    fn workflow_progress(&self, running: &Running, progress: Progress) {
        self.change_workflow(running, |w| match progress {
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

    fn reply(&self, session: String, prompt: String) -> Answer {
        let (engine, running) = (self.engine.clone(), self.running.clone());
        let task = self.handle.spawn(async move { engine.workflow_reply(&running, session, prompt).await });
        Box::pin(async move { task.await.map_err(|e| e.to_string())? })
    }

    fn progress(&self, progress: Progress) {
        self.engine.workflow_progress(&self.running, progress);
    }
}
