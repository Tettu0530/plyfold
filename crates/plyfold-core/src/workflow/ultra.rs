//! Ultra Workflows: a workflow whose coordinator is an agent session instead of a script. The person gives a goal
//! (`run_ultra_workflow`) and allows it on the same approval card as a script's workflow; Plyfold then starts one
//! orchestrator session in its own worktree, with [`ORCHESTRATOR_INSTRUCTIONS`] and the goal. The orchestrator plans
//! and runs the work through its own tools (plan_set, task_start, task_wait, task_reply, task_done, run_check,
//! state_get, state_set, ask_person, finish), served by the plyfold-mailbox MCP server to that session only.
//!
//! It is a workflow of another kind, not a parallel system: the record, the approval, the access levels, the declared
//! commands, the budget, the session limit, the concurrency queue and the child sessions are a script workflow's.
//! Plyfold enforces dependencies, the access ceiling, the allowed profiles, the declared commands, the budget, the
//! session limit, the concurrency and a wall-clock limit, and notes every tool call in the record. It also keeps the
//! orchestrator going: it restarts it once after a failed turn, wakes it when a task ends while its turn is over, and
//! asks it once to continue or finish when nothing is running.
use plyfold_store::{UltraFollowUp, UltraState, UltraTask, UltraTaskStatus, WorkflowAgent};
use tokio::sync::watch;

use super::calls::{Workspace, agent_call, reply_call};
use super::sessions::{Spawn, session_limit, sessions_used, tokens_used};
use super::*;
use crate::Category;
use crate::delegate::title_of;

/// How long an Ultra Workflow may run in all
pub const TIME_LIMIT: Duration = Duration::from_secs(4 * 60 * 60);
const MAX_GOAL: usize = 20_000;
const MAX_TASKS: usize = 100;
const MAX_TASK_ID: usize = 64;
const MAX_TASK_TITLE: usize = 200;
const MAX_DETAIL: usize = 4_000;
const MAX_NOTE: usize = 2_000;
const MAX_SUMMARY: usize = 20_000;
const MAX_BRANCHES: usize = 20;
/// Times one Ultra Workflow may be carried on
const MAX_FOLLOW_UPS: usize = 50;
/// Times Plyfold restarts an orchestrator whose turn failed
const RESTARTS: u32 = 1;
/// How long the orchestrator's turn may go on after finish before Plyfold stops it
const FINISH_GRACE: Duration = Duration::from_secs(10);
/// How much of a long answer task_wait shows next to the file that holds it
const ANSWER_START: usize = 2_000;

/// What the orchestrator is told before the goal. It names the tools and how to use them; the limits and the goal
/// follow (see `first_prompt`). Documented in docs/workflows.md
pub const ORCHESTRATOR_INSTRUCTIONS: &str = "You are the orchestrator of a Plyfold Ultra Workflow. You do not do the work yourself: you plan it, hand each task to a session of its own, check what comes back and bring it together. Plyfold starts those sessions and enforces the limits listed below. Your tools come from the plyfold-mailbox MCP server.

Tools:
- plan_set({ tasks: [{ id, title, detail, depends_on: [ids], profile?, access?, workspace? }] }) replaces the plan the person sees. Keep ids stable when you revise it. A task that was started cannot be removed.
- task_start({ id, prompt, profile?, model?, effort?, access?, workspace?, from_task?, files?, schema?, retries? }) starts a session for a planned task once every task it depends on is done. Beyond the concurrency it waits for a free place. The session sees neither this conversation nor the plan, so write a prompt that stands alone. files names files the person attached that the task needs.
- task_wait({ ids?, any?, timeout_seconds }) waits for started tasks to end and returns each one's status, answer (or answer_file, a file holding a long answer: read it), data, branch and changes. With any: true it returns as soon as one ends.
- task_reply({ id, prompt, files?, schema? }) sends a follow-up to a task's session after its run ended.
- run_check({ command, task? }) runs one of the declared commands, exactly as written, in a task's worktree once its run ended, or in your own.
- task_done({ id, outcome: \"done\" | \"skipped\", note }) records your judgment of a task. Only done tasks count as met dependencies.
- state_get({ key? }) and state_set({ key, value }) read and set values the task sessions share through their workflow_state tools.
- ask_person({ question, options? }) asks the person. Use it only for decisions only they can make.
- finish({ summary, result?, branches? }) ends the workflow and sends your summary to the session that started it. Call it last, then end your turn.

How to work:
1. Plan first: call plan_set with the tasks and their dependencies before you start any. Keep tasks small, and independent where you can, so they run side by side.
2. Start every task whose dependencies are done, then call task_wait. Build on finished work with from_task (in a worktree) instead of doing it again.
3. Verify before you call a task done: run_check the relevant command in its worktree, and read its answer and changes. If it falls short, task_reply with what is missing, or start it again.
4. Ask for typed results (schema) for anything you must compare or count, instead of reading it out of prose.
5. Integrate: the final work must end up in one branch. Plan a last task that starts from_task the right predecessor, brings in the other tasks' branches, and passes the checks.
6. Call finish with what changed and where: the branch to merge, what was verified, and anything left undone.

If your turn ends while tasks are still running, Plyfold sends you a message when one ends. If a turn ends with nothing running and without finish, Plyfold asks you once to continue or finish, then stops the workflow as failed.";

/// The tools only an orchestrator gets
pub const ORCHESTRATOR_TOOLS: [&str; 10] =
    ["plan_set", "task_start", "task_wait", "task_reply", "task_done", "run_check", "state_get", "state_set", "ask_person", "finish"];

/// What `run_ultra_workflow` takes
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UltraRequest {
    pub goal: String,
    #[serde(default)]
    pub title: Option<String>,
    /// The orchestrator's profile (default: the asking session's)
    #[serde(default)]
    pub profile: Option<String>,
    /// The only profiles its tasks may use (default: any)
    #[serde(default)]
    pub profiles: Option<Vec<String>>,
    /// The most a task (and the orchestrator) may do; the person can lower it
    #[serde(default)]
    pub access: Option<Access>,
    #[serde(default)]
    pub commands: Option<Vec<String>>,
    #[serde(default)]
    pub budget_tokens: Option<u64>,
    #[serde(default)]
    pub max_sessions: Option<u32>,
    #[serde(default)]
    pub concurrency: Option<u32>,
}

/// What a running Ultra Workflow keeps in memory besides its record
pub(super) struct UltraRun {
    /// Bumped when a task ends, an answer arrives or the orchestrator finishes: what task_wait and the supervisor
    /// wait on
    changed: watch::Sender<u64>,
    /// What finish handed over, once it was called
    finished: Mutex<Option<Value>>,
    /// The person's answers to ask_person the orchestrator has not seen yet
    answers: Mutex<Vec<Value>>,
}

impl Default for UltraRun {
    fn default() -> Self {
        Self { changed: watch::channel(0).0, finished: Mutex::default(), answers: Mutex::default() }
    }
}

impl UltraRun {
    fn bump(&self) {
        self.changed.send_modify(|n| *n = n.wrapping_add(1));
    }
}

pub(super) fn task_mut<'a>(w: &'a mut WorkflowRecord, id: &str) -> Option<&'a mut UltraTask> {
    w.ultra.as_mut()?.tasks.iter_mut().find(|t| t.id == id)
}

fn ultra_of(w: &WorkflowRecord) -> Result<&UltraState, String> {
    w.ultra.as_ref().ok_or_else(|| "This workflow is not an Ultra Workflow.".to_string())
}

/// Planned tasks whose dependencies are all done
fn ready(u: &UltraState) -> Vec<String> {
    u.tasks
        .iter()
        .filter(|t| t.status == UltraTaskStatus::Planned)
        .filter(|t| t.depends_on.iter().all(|d| u.tasks.iter().any(|o| &o.id == d && o.status == UltraTaskStatus::Done)))
        .map(|t| t.id.clone())
        .collect()
}

/// The plan as the orchestrator reads it
fn plan_view(u: &UltraState) -> Value {
    let tasks: Vec<Value> = u
        .tasks
        .iter()
        .map(|t| {
            json!({
                "id": t.id, "title": t.title, "status": t.status.as_str(), "depends_on": t.depends_on,
                "session": t.session, "outcome": t.outcome, "note": t.note,
            })
        })
        .collect();
    json!({ "tasks": tasks, "ready": ready(u) })
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PlannedTask {
    id: String,
    title: String,
    #[serde(default)]
    detail: String,
    #[serde(default)]
    depends_on: Vec<String>,
    #[serde(default)]
    profile: Option<String>,
    #[serde(default)]
    access: Option<Access>,
    #[serde(default)]
    workspace: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanSet {
    tasks: Vec<PlannedTask>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskStart {
    id: String,
    prompt: String,
    #[serde(default)]
    profile: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    access: Option<Access>,
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    from_task: Option<String>,
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    schema: Option<Value>,
    #[serde(default)]
    retries: Option<u32>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskWait {
    #[serde(default)]
    ids: Option<Vec<String>>,
    #[serde(default)]
    any: bool,
    #[serde(default)]
    timeout_seconds: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskReply {
    id: String,
    prompt: String,
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    schema: Option<Value>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TaskDone {
    id: String,
    outcome: String,
    #[serde(default)]
    note: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RunCheck {
    command: String,
    #[serde(default)]
    task: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Finish {
    summary: String,
    #[serde(default)]
    result: Option<Value>,
    #[serde(default)]
    branches: Vec<String>,
}

fn parse<T: serde::de::DeserializeOwned>(tool: &str, args: &Value) -> Result<T, String> {
    serde_json::from_value(args.clone()).map_err(|e| format!("Invalid {tool} arguments: {e}"))
}

fn valid_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= MAX_TASK_ID && id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// A plan as the orchestrator gave it, checked: ids, titles, known and allowed profiles, workspaces, dependencies on
/// tasks of the same plan, and no cycle
fn checked_plan(tasks: Vec<PlannedTask>, governance: &WorkflowGovernance, known: &dyn Fn(&str) -> bool) -> Result<Vec<PlannedTask>, String> {
    if tasks.len() > MAX_TASKS {
        return Err(format!("A plan has at most {MAX_TASKS} tasks."));
    }
    let mut ids: Vec<&str> = Vec::new();
    for t in &tasks {
        if !valid_id(&t.id) {
            return Err(format!("Task id \"{}\" is not 1 to {MAX_TASK_ID} letters, digits, '-', '_' or '.'.", t.id));
        }
        if ids.contains(&t.id.as_str()) {
            return Err(format!("Task id {} is given twice.", t.id));
        }
        ids.push(&t.id);
    }
    for t in &tasks {
        if t.title.trim().is_empty() {
            return Err(format!("Task {} needs a title.", t.id));
        }
        for d in &t.depends_on {
            if d == &t.id {
                return Err(format!("Task {} depends on itself.", t.id));
            }
            if !ids.contains(&d.as_str()) {
                return Err(format!("Task {} depends on {d}, which is not in the plan.", t.id));
            }
        }
        if let Some(profile) = &t.profile {
            if !known(profile) {
                return Err(no_profile(profile));
            }
            if !governance.profiles.is_empty() && !governance.profiles.contains(profile) {
                return Err(format!("This workflow may only use the profiles {}.", governance.profiles.join(", ")));
            }
        }
        if let Some(workspace) = &t.workspace
            && !matches!(workspace.as_str(), "worktree" | "shared" | "none")
        {
            return Err(format!("workspace is \"worktree\", \"shared\" or \"none\", not \"{workspace}\"."));
        }
    }
    // Kahn's algorithm: whatever is left once nothing more can be taken is on a cycle
    let mut left: Vec<&PlannedTask> = tasks.iter().collect();
    let mut taken: Vec<&str> = Vec::new();
    loop {
        let before = left.len();
        left.retain(|t| {
            let free = t.depends_on.iter().all(|d| taken.contains(&d.as_str()));
            if free {
                taken.push(&t.id);
            }
            !free
        });
        if left.is_empty() {
            break;
        }
        if left.len() == before {
            let names: Vec<&str> = left.iter().map(|t| t.id.as_str()).collect();
            return Err(format!("The dependencies of {} go round in a circle.", names.join(", ")));
        }
    }
    Ok(tasks)
}

/// A short line for the record of what a tool was asked
fn brief(tool: &str, args: &Value) -> String {
    let id = args["id"].as_str().unwrap_or_default();
    match tool {
        "plan_set" => format!("plan_set: {} tasks", args["tasks"].as_array().map_or(0, Vec::len)),
        "task_start" | "task_reply" => format!("{tool} {id}"),
        "task_done" => format!("task_done {id}: {}", args["outcome"].as_str().unwrap_or_default()),
        "task_wait" => match args["ids"].as_array() {
            Some(ids) => format!("task_wait {}", ids.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")),
            None => "task_wait".into(),
        },
        "run_check" => match args["task"].as_str() {
            Some(task) => format!("run_check {} in {task}", args["command"].as_str().unwrap_or_default()),
            None => format!("run_check {}", args["command"].as_str().unwrap_or_default()),
        },
        "state_get" | "state_set" => format!("{tool} {}", args["key"].as_str().unwrap_or_default()),
        "ask_person" => format!("ask_person: {}", args["question"].as_str().unwrap_or_default()),
        other => other.to_string(),
    }
}

impl Engine {
    /// Record an agent's request for an Ultra Workflow; nothing runs until the person allows it
    pub async fn request_ultra_workflow(&self, parent: &str, req: UltraRequest) -> Result<WorkflowRecord, CoreError> {
        self.record_ultra_request(parent, req, None).await
    }

    /// The person starts an Ultra Workflow from the window, with limits they set there: it runs at once, without the
    /// question an agent's request waits for. The files go to the orchestrator with the goal (see files)
    pub async fn request_ultra_workflow_by_person(
        &self,
        parent: &str,
        req: UltraRequest,
        attachments: Vec<crate::Attachment>,
    ) -> Result<WorkflowRecord, CoreError> {
        self.record_ultra_request(parent, req, Some(attachments)).await
    }

    /// `by_person` holds the files they attached; None for an agent's request
    async fn record_ultra_request(&self, parent: &str, req: UltraRequest, by_person: Option<Vec<crate::Attachment>>) -> Result<WorkflowRecord, CoreError> {
        let asking = self.store().get_session(parent)?;
        self.check_asking(&asking)?;
        let goal = req.goal.trim();
        if goal.is_empty() || goal.len() > MAX_GOAL {
            return Err(refused(&format!("The goal is empty or longer than {MAX_GOAL} bytes.")));
        }
        let proposed = Proposed {
            default_profile: req.profile.clone(),
            // The orchestrator's profile; profiles are for its tasks
            default_in_profiles: false,
            access: req.access,
            profiles: req.profiles.clone(),
            max_sessions: req.max_sessions,
            budget_tokens: req.budget_tokens,
            commands: req.commands.clone(),
            by_person: by_person.is_some(),
        };
        let governance = self.proposed_governance(parent, proposed)?;
        let id = format!("w{}", crate::mailbox::token().unwrap_or_default());
        let kept_in = self.ultra_files(&id);
        let started = by_person.is_some();
        let files = {
            let dir = kept_in.clone();
            tokio::task::spawn_blocking(move || files::keep(&dir, &by_person.unwrap_or_default(), Vec::new())).await.map_err(std::io::Error::other)?
        }
        .map_err(|e: String| refused(&e))?;
        let record = WorkflowRecord {
            id,
            session_id: parent.to_string(),
            title: req.title.filter(|t| !t.trim().is_empty()).map(|t| t.chars().take(MAX_TITLE).collect()).unwrap_or_else(|| title_of(goal)),
            script: String::new(),
            inputs: Value::Null,
            profile: None,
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
            ultra: Some(UltraState { goal: goal.to_string(), files, orchestrator_profile: req.profile.unwrap_or(asking.profile), ..Default::default() }),
        };
        if let Err(e) = self.store().insert_workflow(&record) {
            let _ = std::fs::remove_dir_all(&kept_in);
            return Err(e.into());
        }
        if started {
            // Who set the limits has allowed them by starting it
            self.approve_workflow(&record.id, None)?;
            return Ok(shown(self.store().get_workflow(&record.id)?));
        }
        self.inner.emit(EngineEvent::Workflow { workflow: Arc::new(shown(record.clone())) });
        Ok(record)
    }

    /// The person carries on an Ultra Workflow that ended: with something more to do, or (after a failure or a stop)
    /// from where it was. Its orchestrator goes on in the same conversation, under the limits it was allowed with, which
    /// count anew. The files go to it with the request
    pub fn continue_ultra_workflow(&self, id: &str, prompt: &str, attachments: &[crate::Attachment]) -> Result<(), CoreError> {
        let mut record = self.store().get_workflow(id)?;
        let ended = record.status;
        if !matches!(ended, WorkflowStatus::Done | WorkflowStatus::Failed | WorkflowStatus::Stopped) || self.inner.workflows.lock().unwrap().contains_key(id) {
            return Err(refused("Only a workflow that has ended can be continued."));
        }
        self.check_asking(&self.store().get_session(&record.session_id)?)?;
        let used = sessions_used(&record) as u32 + record.ultra.as_ref().and_then(|u| u.follow_ups.last()).map_or(0, |f| f.sessions_before);
        let Some(u) = record.ultra.as_mut() else { return Err(refused("Only an Ultra Workflow can be continued.")) };
        // Set when the person allowed it: one that never was has no limits they agreed to
        if u.deadline_at.is_none() {
            return Err(refused("This workflow was never allowed, so it cannot be continued."));
        }
        let prompt = prompt.trim();
        if prompt.len() > MAX_GOAL {
            return Err(refused(&format!("The request is longer than {MAX_GOAL} bytes.")));
        }
        if prompt.is_empty() && attachments.is_empty() && ended == WorkflowStatus::Done {
            return Err(refused("Say what to do next."));
        }
        if u.follow_ups.len() >= MAX_FOLLOW_UPS {
            return Err(refused(&format!("A workflow can be continued {MAX_FOLLOW_UPS} times. Start a new one.")));
        }
        // The orchestrator it had, unless it is gone. The person may be talking to it
        let orchestrator = u.orchestrator.as_ref().and_then(|o| self.store().get_session(o).ok()).filter(|o| o.trashed_at.is_none());
        if orchestrator
            .as_ref()
            .is_some_and(|o| matches!(o.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled))
        {
            return Err(refused("The orchestrator is still answering in its own session. Continue once it is done."));
        }
        let kept_in = self.ultra_files(id);
        let files = files::keep(&kept_in, attachments, files::all_names(u)).map_err(|e| refused(&e))?;
        let moved = self.store().transition_workflow(id, ended, WorkflowStatus::Running);
        if !matches!(moved, Ok(true)) {
            files::drop_kept(&kept_in, &files);
            moved?;
            return Err(refused("Only a workflow that has ended can be continued."));
        }

        let result = record.result.take().unwrap_or(Value::Null);
        u.follow_ups.push(UltraFollowUp {
            prompt: prompt.to_string(),
            files,
            at: now_ms(),
            before: ended.as_str().to_string(),
            summary: result["summary"].as_str().map(str::to_string),
            branches: result["branches"].as_array().map(|b| b.iter().filter_map(|b| b.as_str().map(str::to_string)).collect()).unwrap_or_default(),
            error: record.error.take(),
            sessions_before: used,
            tokens_before: record.tokens,
        });
        u.orchestrator = orchestrator.map(|o| o.id);
        u.deadline_at = Some(now_ms() + TIME_LIMIT.as_millis() as i64);
        u.restarts = 0;
        // Runs that were cut off when it ended: to be looked at again, or started if they never got a session
        for t in u.tasks.iter_mut().filter(|t| t.status == UltraTaskStatus::Running) {
            if t.session.is_some() {
                t.status = UltraTaskStatus::Ended;
                t.outcome = Some("stopped".into());
            } else {
                t.status = UltraTaskStatus::Planned;
            }
        }
        let resume = u.orchestrator.clone();
        // Sessions the orchestrator may send follow-ups to, as task_start would have given them access
        let ceiling = record.governance.access;
        let mut access: Vec<(String, Access)> = resume.iter().map(|o| (o.clone(), ceiling)).collect();
        for t in u.tasks.iter().filter(|t| t.status == UltraTaskStatus::Ended) {
            let Some(session) = t.session.as_ref().and_then(|s| self.store().get_session(s).ok()) else { continue };
            let own = session.worktree_path.is_some() && !matches!(t.workspace.as_deref(), Some("shared" | "none"));
            access.push((session.id, if own { t.access.unwrap_or(ceiling).at_most(ceiling) } else { Access::ReadOnly }));
        }
        record.status = WorkflowStatus::Running;
        let ended_at = record.finished_at.take();
        record.question = None;
        record.agents.retain(|a| !a.queued());
        for a in record.agents.iter_mut().filter(|a| a.finished_at.is_none()) {
            a.finished_at = ended_at;
        }
        push_audit(&mut record, "continued", None, prompt.to_string());

        let running = Arc::new(Running::new(record.clone()));
        self.inner.workflows.lock().unwrap().insert(id.to_string(), running.clone());
        {
            let mut map = self.inner.workflow_access.lock().unwrap();
            for (session, access) in access {
                map.insert(session, (access, Some(id.to_string())));
            }
        }
        self.save_workflow(record);
        let engine = self.clone();
        tokio::spawn(async move { engine.run_ultra(running, resume).await });
        Ok(())
    }

    /// Run an allowed Ultra Workflow: start the orchestrator (or go on with `resume`, the one it had), keep it going
    /// until it finishes or something stops it, then finish the workflow as a script's would
    pub(super) async fn run_ultra(&self, running: Arc<Running>, resume: Option<String>) {
        // Whatever stops it (the Stop button, the budget, the time limit) stops every session it started
        {
            let (engine, running) = (self.clone(), running.clone());
            tokio::spawn(async move {
                running.stop.wait().await;
                engine.wind_down(&running).await;
            });
        }
        {
            let (engine, running) = (self.clone(), running.clone());
            tokio::spawn(async move {
                tokio::select! {
                    () = tokio::time::sleep(TIME_LIMIT) => {
                        let hours = TIME_LIMIT.as_secs() / 3600;
                        *running.stopped_because.lock().unwrap() = Some(format!("The workflow reached its time limit of {hours} hours."));
                        engine.change_workflow(&running, |w| push_audit(w, "time_limit", None, format!("{hours} hours")));
                        running.stop.stop();
                    }
                    () = running.stop.wait() => {}
                }
            });
        }
        let follow_up = self.follow_up_prompt(&running);
        if follow_up.is_some() {
            // The budget counts from here, whatever the person did in its sessions since
            self.add_up_tokens(&running).await;
            self.change_workflow(&running, |w| {
                let tokens = w.tokens;
                if let Some(f) = w.ultra.as_mut().and_then(|u| u.follow_ups.last_mut()) {
                    f.tokens_before = tokens;
                }
            });
        }
        let resumed = match resume {
            Some(id) => self.resume_orchestrator(&id).await.then_some(id),
            None => None,
        };
        let outcome = match (resumed, follow_up) {
            (Some(id), Some(prompt)) => {
                let files: Vec<String> = {
                    let w = running.record.lock().unwrap();
                    w.ultra.as_ref().and_then(|u| u.follow_ups.last()).map(|f| f.files.iter().map(|f| f.name.clone()).collect()).unwrap_or_default()
                };
                self.supervise(&running, &id, prompt + &files::note(&files), files).await
            }
            (_, follow_up) => match self.start_orchestrator(&running).await {
                Ok(id) => {
                    let first = self.first_prompt(&running);
                    let prompt = match follow_up {
                        Some(more) => format!("{first}\n\nAnother orchestrator worked on this goal before you.\n\n{more}"),
                        None => first,
                    };
                    // One that took over has seen none of them
                    let files = running.record.lock().unwrap().ultra.as_ref().map(files::all_names).unwrap_or_default();
                    self.supervise(&running, &id, prompt + &files::note(&files), files).await
                }
                Err(e) => Outcome::Failed(e),
            },
        };
        self.finish_workflow(&running, outcome).await;
    }

    /// The orchestrator an ended workflow had, ready for another turn. False when its conversation cannot be opened again
    async fn resume_orchestrator(&self, id: &str) -> bool {
        // An agent the person talked to since was started without the orchestrator's tools: start it again with them
        if self.is_running(id) {
            let _ = self.close_session(id).await;
        }
        if let Err(e) = self.reopen_session(id).await {
            tracing::warn!("cannot reopen the orchestrator, so another takes over: {e}");
            return false;
        }
        true
    }

    /// The orchestrator's session: in a worktree of its own, a child of the asking session, under the workflow's access
    async fn start_orchestrator(&self, running: &Arc<Running>) -> Result<String, String> {
        let (parent, workflow_id, access, profile, title, goal) = {
            let w = running.record.lock().unwrap();
            let u = ultra_of(&w)?;
            (w.session_id.clone(), w.id.clone(), w.governance.access, u.orchestrator_profile.clone(), w.title.clone(), u.goal.clone())
        };
        let asking = self.store().get_session(&parent).map_err(|e| e.to_string())?;
        let repo = asking.repo_path.clone().ok_or("The session that asked has no repository.")?;
        // The start branch picked on the start screen is the one the asking session was started from
        let base = self.start_commit(&repo, Some(&asking), access.runs_commands()).await.map_err(|e| e.to_string())?;
        if base.is_none() {
            return Err("The repository has no commit yet, so the orchestrator cannot get a worktree of its own.".into());
        }
        let access_map = &self.inner.workflow_access;
        let session_title: String = format!("Orchestrator: {title}").chars().take(MAX_TITLE).collect();
        let child = self
            .start_session_from(
                StartSession {
                    profile: profile.clone(),
                    title: session_title,
                    repo: std::path::PathBuf::from(&repo),
                    worktree: true,
                    delegate_of: Some(parent.clone()),
                    ..Default::default()
                },
                base,
                |rec| {
                    // Before its agent starts: it lists its tools while it does, and gets the orchestrator's only by this
                    if let Some(u) = running.record.lock().unwrap().ultra.as_mut() {
                        u.orchestrator = Some(rec.id.clone());
                    }
                    // Before its agent can ask anything, so no request reaches the person
                    access_map.lock().unwrap().insert(rec.id.clone(), (access, Some(workflow_id.clone())));
                },
            )
            .await
            .map_err(|e| format!("The orchestrator could not start: {e}"))?;
        self.change_workflow(running, |w| {
            w.agents.push(WorkflowAgent {
                session: child.id.clone(),
                phase: None,
                title: "Orchestrator".into(),
                prompt: clip(&goal, PROMPT_SHOWN),
                profile: profile.clone(),
                model: None,
                effort: None,
                started_at: Some(now_ms()),
                finished_at: None,
                reasks: 0,
                retries: 0,
            });
            push_audit(w, "started", Some(&child.id), format!("orchestrator on {profile}"));
        });
        if running.stop.stopped() {
            let _ = self.close_session(&child.id).await;
            return Err("The workflow was stopped.".into());
        }
        // A mode that asks before acting, so Plyfold's answers by access apply
        if let Some(mode) = self.session_info(&child.id).as_ref().and_then(crate::options::workflow_mode) {
            let _ = self.set_category(&child.id, Category::Mode, &mode).await;
        }
        Ok(child.id)
    }

    /// One turn of the orchestrator: its status ("done", "failed" or "stopped") and error. None when the workflow
    /// was stopped before it could run
    async fn orchestrator_turn(&self, running: &Arc<Running>, id: &str, prompt: &str, files: &[String]) -> Option<(String, Option<String>)> {
        // Its agent stops between turns
        if !self.is_running(id)
            && let Err(e) = self.reopen_session(id).await
        {
            return Some(("failed".into(), Some(format!("The orchestrator could not be reopened: {e}"))));
        }
        self.enter_workflow_mode(id).await;
        let value = self.run_child_turn(running, id, prompt, files, Vec::new(), None).await.ok()?;
        Some((value["status"].as_str().unwrap_or("failed").to_string(), value["error"].as_str().map(str::to_string)))
    }

    /// Keep the orchestrator going until it finishes, fails twice, gives up, or the workflow is stopped. `files` go with
    /// its first prompt, and again after a turn that failed
    async fn supervise(&self, running: &Arc<Running>, orchestrator: &str, mut prompt: String, mut files: Vec<String>) -> Outcome {
        let mut nudged = false;
        loop {
            if running.stop.stopped() {
                return Outcome::Stopped;
            }
            let turn = self.orchestrator_turn(running, orchestrator, &prompt, &files).await;
            if let Some(result) = running.ultra.finished.lock().unwrap().clone() {
                return Outcome::Done(result);
            }
            let Some((status, error)) = turn else { return Outcome::Stopped };
            if running.stop.stopped() {
                return Outcome::Stopped;
            }
            if status == "failed" {
                let error = error.unwrap_or_else(|| "unknown error".into());
                let restarts = running.record.lock().unwrap().ultra.as_ref().map_or(0, |u| u.restarts);
                if restarts >= RESTARTS {
                    return Outcome::Failed(format!("The orchestrator failed again after Plyfold restarted it: {}", clip(&error, 1_000)));
                }
                self.change_workflow(running, |w| {
                    if let Some(u) = w.ultra.as_mut() {
                        u.restarts += 1;
                    }
                    for agent in w.agents.iter_mut().filter(|a| a.session == orchestrator) {
                        agent.retries += 1;
                    }
                    push_audit(w, "retry", Some(orchestrator), clip(&error, 300));
                });
                prompt = self.restart_prompt(running, &error);
                continue;
            }
            files.clear();
            // Its turn ended without finish: wait for something to tell it, if something is under way
            if !self.has_news(running) && self.busy(running) {
                self.wait_for_news(running).await;
                if running.stop.stopped() {
                    return Outcome::Stopped;
                }
            }
            if let Some(news) = self.take_news(running).await {
                nudged = false;
                self.change_workflow(running, |w| {
                    if let Some(u) = w.ultra.as_mut() {
                        u.wakes += 1;
                    }
                    push_audit(w, "wake", Some(orchestrator), String::new());
                });
                prompt = format!(
                    "Plyfold: news while your turn was over.\n\n{}\n\nJudge what ended (run_check, then task_done), start the tasks that are ready, and call finish when the goal is met.",
                    serde_json::to_string_pretty(&news).unwrap_or_default()
                );
                continue;
            }
            if nudged {
                return Outcome::Failed(
                    "The orchestrator ended its turn without calling finish, with no task running, after Plyfold asked it to continue or finish.".into(),
                );
            }
            nudged = true;
            self.change_workflow(running, |w| {
                if let Some(u) = w.ultra.as_mut() {
                    u.nudges += 1;
                }
                push_audit(w, "nudge", Some(orchestrator), String::new());
            });
            prompt = "Plyfold: your turn ended without finish, and no task is running. Continue the plan (start the tasks that are ready) or call finish with what was done. If this turn also ends without either, Plyfold stops the workflow as failed.".into();
        }
    }

    /// The orchestrator's first prompt: its instructions, the limits it works under, and the goal
    fn first_prompt(&self, running: &Running) -> String {
        let w = running.record.lock().unwrap();
        let g = &w.governance;
        let (goal, profile) = w.ultra.as_ref().map(|u| (u.goal.clone(), u.orchestrator_profile.clone())).unwrap_or_default();
        let list = |items: &[String], none: &str| if items.is_empty() { none.to_string() } else { items.join(", ") };
        let budget = g.budget_tokens.map_or_else(|| "none".to_string(), |b| format!("{b} tokens for all sessions, yours included"));
        format!(
            "{ORCHESTRATOR_INSTRUCTIONS}\n\nLimits Plyfold enforces:\n- Access: at most {} for every task (a task never gets more)\n- Profiles for tasks: {} (yours is {profile}; list_profiles names them)\n- Declared commands for run_check: {}\n- Sessions: at most {} besides you, {} at once\n- Budget: {budget}\n- Time: {} hours from now\n\nGoal:\n{goal}",
            g.access.as_str(),
            list(&g.profiles, "any"),
            list(&g.commands, "none"),
            session_limit(g),
            w.concurrency,
            TIME_LIMIT.as_secs() / 3600,
        )
    }

    /// What the orchestrator is told when the person carried the workflow on; None the first time it runs
    fn follow_up_prompt(&self, running: &Running) -> Option<String> {
        let w = running.record.lock().unwrap();
        let u = w.ultra.as_ref()?;
        let f = u.follow_ups.last()?;
        let g = &w.governance;
        let error = f.error.as_ref().map(|e| format!(" ({})", clip(e, 500))).unwrap_or_default();
        let asked = match (f.prompt.is_empty(), f.files.is_empty()) {
            (false, _) => f.prompt.as_str(),
            (true, false) => "What the attached files call for.",
            (true, true) => "Go on from where it stopped, and meet the goal.",
        };
        let branches = if f.branches.is_empty() { String::new() } else { format!("\nIts work ended on: {}.", f.branches.join(", ")) };
        let budget = g.budget_tokens.map(|b| format!(", {b} tokens")).unwrap_or_default();
        Some(format!(
            "Plyfold: the person carries this Ultra Workflow on. It had ended as {}{error}.{branches}\n\nWhat they ask for now:\n{asked}\n\nThe plan and the state of each task:\n{}\n\nThe limits are as before and count anew: {} more sessions{budget}, {} hours from now. Keep the tasks of the plan, add what this needs with plan_set, and build on finished work with from_task. If a task's worktree is gone, its work may have been merged: look at the repository. When this is met, call finish again; its summary takes the place of the last one.",
            f.before,
            serde_json::to_string_pretty(&plan_view(u)).unwrap_or_default(),
            session_limit(g),
            TIME_LIMIT.as_secs() / 3600,
        ))
    }

    /// The prompt that restarts the orchestrator after a failed turn: the error, the plan and each task's state
    fn restart_prompt(&self, running: &Running, error: &str) -> String {
        let plan = running.record.lock().unwrap().ultra.as_ref().map(plan_view).unwrap_or(Value::Null);
        format!(
            "Plyfold restarted you after your turn failed: {}\n\nYour instructions and the goal are earlier in this conversation. The plan and the state of each task now:\n{}\n\nContinue with the orchestrator tools from where you left off, and call finish when the goal is met.",
            clip(error, 500),
            serde_json::to_string_pretty(&plan).unwrap_or_default()
        )
    }

    /// Something the orchestrator has not seen: a task that ended, or the person's answer
    fn has_news(&self, running: &Running) -> bool {
        if !running.ultra.answers.lock().unwrap().is_empty() {
            return true;
        }
        let w = running.record.lock().unwrap();
        w.ultra.as_ref().is_some_and(|u| u.tasks.iter().any(|t| t.status == UltraTaskStatus::Ended && t.unreported))
    }

    /// Something under way that will bring news: a running task, or a question the person has not answered
    fn busy(&self, running: &Running) -> bool {
        let w = running.record.lock().unwrap();
        w.question.is_some() || w.ultra.as_ref().is_some_and(|u| u.tasks.iter().any(|t| t.status == UltraTaskStatus::Running))
    }

    async fn wait_for_news(&self, running: &Running) {
        let mut changed = running.ultra.changed.subscribe();
        while !self.has_news(running) && self.busy(running) && !running.stop.stopped() {
            tokio::select! {
                r = changed.changed() => if r.is_err() { return },
                () = running.stop.wait() => return,
            }
        }
    }

    /// What the orchestrator has not seen, as a wake-up prompt carries it; the tasks in it count as reported
    async fn take_news(&self, running: &Running) -> Option<Value> {
        let ended: Vec<String> = {
            let w = running.record.lock().unwrap();
            w.ultra.as_ref()?.tasks.iter().filter(|t| t.status == UltraTaskStatus::Ended && t.unreported).map(|t| t.id.clone()).collect()
        };
        let answers: Vec<Value> = std::mem::take(&mut *running.ultra.answers.lock().unwrap());
        if ended.is_empty() && answers.is_empty() {
            return None;
        }
        let tasks = self.task_reports(running, &ended).await;
        Some(json!({ "tasks": tasks, "answers": answers }))
    }

    /// What task_wait and a wake-up return of each task, and the tasks now count as reported. A long answer goes to a
    /// file where the orchestrator can read it, as long prompts do
    async fn task_reports(&self, running: &Running, ids: &[String]) -> Vec<Value> {
        let (orchestrator, tasks) = {
            let w = running.record.lock().unwrap();
            let Some(u) = w.ultra.as_ref() else { return Vec::new() };
            (u.orchestrator.clone().unwrap_or_default(), u.tasks.iter().filter(|t| ids.contains(&t.id)).cloned().collect::<Vec<_>>())
        };
        let place = self.store().get_session(&orchestrator).ok().map(|rec| crate::prompt_file::place_of(&self.inner.state_dir, &rec));
        let mut out = Vec::new();
        for t in &tasks {
            let mut v = json!({
                "id": t.id, "title": t.title, "status": t.status.as_str(), "outcome": t.outcome, "session": t.session,
                "branch": t.branch, "changes": t.changes, "error": t.error,
            });
            if let Some(data) = &t.data {
                v["data"] = data.clone();
            }
            let answer = match t.session.clone() {
                Some(session) => {
                    let engine = self.clone();
                    tokio::task::spawn_blocking(move || crate::delegate::full_answer(&engine, &session)).await.ok().flatten()
                }
                None => None,
            };
            if let Some(answer) = answer {
                if answer.len() <= crate::delegate::MAX_ANSWER {
                    v["answer"] = json!(answer);
                } else if let Some(place) = place.clone() {
                    let text = answer.clone();
                    let written = tokio::task::spawn_blocking(move || crate::prompt_file::write_text(&place, &text)).await;
                    match written {
                        Ok(Ok(path)) => {
                            v["answer_file"] = json!(path.display().to_string());
                            v["answer_bytes"] = json!(answer.len());
                            v["answer_start"] = json!(answer.chars().take(ANSWER_START).collect::<String>());
                        }
                        _ => {
                            v["answer"] =
                                json!(crate::delegate::cut_for_context(&answer, t.session.as_deref().unwrap_or_default(), crate::delegate::MAX_ANSWER))
                        }
                    }
                }
            }
            out.push(v);
        }
        self.change_workflow(running, |w| {
            if let Some(u) = w.ultra.as_mut() {
                for t in u.tasks.iter_mut().filter(|t| ids.contains(&t.id)) {
                    t.unreported = false;
                }
            }
        });
        out
    }

    /// The orchestrator of a running Ultra Workflow
    fn orchestrated_by(&self, session: &str) -> Option<Arc<Running>> {
        self.workflow_of_session(session).filter(|r| r.record.lock().unwrap().ultra.as_ref().and_then(|u| u.orchestrator.as_deref()) == Some(session))
    }

    /// Whether a session is the orchestrator of a running Ultra Workflow (it gets the orchestrator tools)
    pub fn is_orchestrator(&self, session: &str) -> bool {
        self.orchestrated_by(session).is_some()
    }

    /// One of the orchestrator's tools (see [`ORCHESTRATOR_TOOLS`]), called by `session`. Each call is noted in the
    /// workflow's record, refused ones with why
    pub async fn orchestrator_call(&self, session: &str, tool: &str, args: Value) -> Result<Value, CoreError> {
        let running = self.orchestrated_by(session).ok_or_else(|| refused("Only the orchestrator of a running Ultra Workflow has this tool."))?;
        let args = if args.is_null() { json!({}) } else { args };
        let answer = if running.stop.stopped() {
            Err("The workflow was stopped.".to_string())
        } else if running.ultra.finished.lock().unwrap().is_some() && tool != "state_get" {
            Err("You already called finish: end your turn.".to_string())
        } else {
            match tool {
                "plan_set" => self.plan_set(&running, &args),
                "task_start" => self.task_start(&running, &args),
                "task_wait" => self.task_wait(&running, session, &args).await,
                "task_reply" => self.task_reply(&running, &args),
                "task_done" => self.task_done(&running, &args),
                "run_check" => self.run_check(&running, session, &args).await,
                "state_get" => self.workflow_state(&running, &json!({ "op": "get", "key": args["key"] }), Some(session)),
                "state_set" => self.workflow_state(
                    &running,
                    &json!({ "op": "set", "key": args["key"], "value": args.get("value").cloned().unwrap_or(Value::Null) }),
                    Some(session),
                ),
                "ask_person" => self.ask_person(&running, session, &args).await,
                "finish" => self.ultra_finish(&running, session, &args),
                other => Err(format!("There is no orchestrator tool named {other}.")),
            }
        };
        let line = match &answer {
            Ok(_) => brief(tool, &args),
            Err(e) => format!("{} refused: {e}", brief(tool, &args)),
        };
        self.change_workflow_soon(&running, |w| push_audit(w, "tool", Some(session), line));
        answer.map_err(|e| refused(&e))
    }

    /// plan_set: replace the plan. Tasks keep their state by id; one that was started cannot be removed
    fn plan_set(&self, running: &Arc<Running>, args: &Value) -> Result<Value, String> {
        let plan: PlanSet = parse("plan_set", args)?;
        let governance = running.record.lock().unwrap().governance.clone();
        let planned = checked_plan(plan.tasks, &governance, &|p| self.inner.profile_exists(p))?;
        let view = {
            let mut w = running.record.lock().unwrap();
            let u = w.ultra.as_mut().ok_or("This workflow is not an Ultra Workflow.")?;
            for old in &u.tasks {
                if !matches!(old.status, UltraTaskStatus::Planned | UltraTaskStatus::Skipped) && !planned.iter().any(|t| t.id == old.id) {
                    return Err(format!("Task {} is {}, so it cannot be removed from the plan.", old.id, old.status.as_str()));
                }
            }
            let mut tasks = Vec::new();
            for p in planned {
                let mut task = u.tasks.iter().find(|t| t.id == p.id).cloned().unwrap_or_default();
                task.id = p.id;
                task.title = clip(p.title.trim(), MAX_TASK_TITLE);
                task.detail = clip(p.detail.trim(), MAX_DETAIL);
                task.depends_on = p.depends_on;
                task.depends_on.dedup();
                task.profile = p.profile;
                task.access = p.access;
                task.workspace = p.workspace;
                tasks.push(task);
            }
            u.tasks = tasks;
            plan_view(u)
        };
        self.change_workflow(running, |_| {});
        Ok(view)
    }

    /// task_start: a session for a planned task whose dependencies are done, queued beyond the concurrency
    fn task_start(&self, running: &Arc<Running>, args: &Value) -> Result<Value, String> {
        let req: TaskStart = parse("task_start", args)?;
        let (request, access, governance, started, orchestrator_profile, tokens, count, files) = {
            let w = running.record.lock().unwrap();
            let u = ultra_of(&w)?;
            let task =
                u.tasks.iter().find(|t| t.id == req.id).ok_or_else(|| format!("There is no task {} in the plan; add it with plan_set first.", req.id))?;
            if !matches!(task.status, UltraTaskStatus::Planned | UltraTaskStatus::Ended) {
                return Err(format!("Task {} is {}; only a planned task, or one whose run ended, can be started.", task.id, task.status.as_str()));
            }
            let missing: Vec<&str> =
                task.depends_on.iter().filter(|d| !u.tasks.iter().any(|t| &t.id == *d && t.status == UltraTaskStatus::Done)).map(String::as_str).collect();
            if !missing.is_empty() {
                return Err(format!(
                    "Task {} depends on tasks that are not done yet: {}. Start it once task_done has marked them done.",
                    task.id,
                    missing.join(", ")
                ));
            }
            let from = match &req.from_task {
                None => None,
                Some(from) => {
                    let source = u.tasks.iter().find(|t| &t.id == from).ok_or_else(|| format!("There is no task {from} in the plan."))?;
                    match (&source.session, source.status) {
                        (Some(session), UltraTaskStatus::Ended | UltraTaskStatus::Done) => Some(session.clone()),
                        _ => return Err(format!("from_task takes a task whose run has ended; {from} is {}.", source.status.as_str())),
                    }
                }
            };
            let files = files::checked_names(u, req.files)?;
            let ceiling = w.governance.access;
            let access = req.access.or(task.access).unwrap_or(ceiling).at_most(ceiling);
            let request = json!({
                "prompt": req.prompt,
                "title": task.title,
                "profile": req.profile.clone().or(task.profile.clone()),
                "model": req.model,
                "effort": req.effort,
                "workspace": req.workspace.clone().or(task.workspace.clone()),
                "from": from,
                "schema": req.schema,
                "retries": req.retries,
            });
            let started: Vec<String> = w.agents.iter().map(|a| a.session.clone()).collect();
            (request, access, w.governance.clone(), started, u.orchestrator_profile.clone(), tokens_used(&w), sessions_used(&w), files)
        };
        // The same checks a script's call gets, before anything is marked
        let default = (governance.profiles.is_empty() || governance.profiles.contains(&orchestrator_profile)).then(|| orchestrator_profile.clone());
        let call = agent_call(request.clone(), &started, default, &governance, &orchestrator_profile, &|p| self.inner.profile_exists(p))?;
        if count >= session_limit(&governance) {
            return Err(format!("This workflow may start at most {} sessions.", session_limit(&governance)));
        }
        if let Some(budget) = governance.budget_tokens
            && tokens >= budget
        {
            return Err(format!("The workflow's budget of {budget} tokens is used up."));
        }
        let access = if call.workspace == Workspace::Worktree { access } else { Access::ReadOnly };
        let mut request = request;
        // The profile it resolved to, whatever the start would default to
        request["profile"] = json!(call.profile);
        let queued = running.slots.available_permits() == 0;
        let id = req.id;
        self.change_workflow(running, |w| {
            if let Some(t) = task_mut(w, &id) {
                t.status = UltraTaskStatus::Running;
                t.runs += 1;
                t.unreported = false;
                t.session = None;
                t.outcome = None;
                t.error = None;
                t.data = None;
                t.note = None;
            }
        });
        let (engine, r, task) = (self.clone(), running.clone(), id.clone());
        tokio::spawn(async move {
            let result = engine.workflow_agent_as(&r, request, Spawn { access: Some(access), task: Some(task.clone()), files }).await;
            engine.task_ended(&r, &task, result);
        });
        Ok(json!({ "id": id, "status": if queued { "queued" } else { "started" }, "profile": call.profile, "access": access.as_str() }))
    }

    /// A task's run ended (or could not start): its result waits for task_wait or the next wake-up
    fn task_ended(&self, running: &Running, id: &str, result: Result<Value, String>) {
        self.change_workflow(running, |w| {
            let Some(t) = task_mut(w, id) else { return };
            if t.status != UltraTaskStatus::Running {
                return;
            }
            t.status = UltraTaskStatus::Ended;
            t.unreported = true;
            match result {
                Ok(v) => {
                    let text = |key: &str| v[key].as_str().map(str::to_string);
                    t.outcome = text("status");
                    t.error = text("error");
                    t.branch = text("branch");
                    t.changes = v.get("changes").filter(|c| !c.is_null()).cloned();
                    t.data = v.get("data").filter(|d| !d.is_null()).cloned();
                    if let Some(session) = text("session") {
                        t.session = Some(session);
                    }
                }
                Err(e) => {
                    t.outcome = Some("failed".into());
                    t.error = Some(e);
                }
            }
        });
        running.ultra.bump();
    }

    /// task_wait: wait for started tasks to end (all of them, or with any the first), up to the timeout
    async fn task_wait(&self, running: &Arc<Running>, orchestrator: &str, args: &Value) -> Result<Value, String> {
        let req: TaskWait = parse("task_wait", args)?;
        // As long as the orchestrator's agent waits for a tool
        let most = self.approval_wait(orchestrator).as_secs();
        let wait = Duration::from_secs(req.timeout_seconds.unwrap_or(most).min(most));
        let ids: Vec<String> = {
            let w = running.record.lock().unwrap();
            let u = ultra_of(&w)?;
            match req.ids {
                Some(ids) => {
                    for id in &ids {
                        match u.tasks.iter().find(|t| &t.id == id) {
                            None => return Err(format!("There is no task {id} in the plan.")),
                            Some(t) if t.status == UltraTaskStatus::Planned => return Err(format!("Task {id} was not started; task_start it first.")),
                            Some(_) => {}
                        }
                    }
                    ids
                }
                None => u
                    .tasks
                    .iter()
                    .filter(|t| t.status == UltraTaskStatus::Running || (t.status == UltraTaskStatus::Ended && t.unreported))
                    .map(|t| t.id.clone())
                    .collect(),
            }
        };
        let split = |running: &Running| -> (Vec<String>, Vec<String>) {
            let w = running.record.lock().unwrap();
            let tasks = w.ultra.as_ref().map(|u| u.tasks.clone()).unwrap_or_default();
            ids.iter().cloned().partition(|id| tasks.iter().any(|t| &t.id == id && t.status != UltraTaskStatus::Running))
        };
        let until = tokio::time::Instant::now() + wait;
        let mut changed = running.ultra.changed.subscribe();
        let mut timed_out = false;
        loop {
            let (ended, still) = split(running);
            if ids.is_empty() || (if req.any { !ended.is_empty() } else { still.is_empty() }) || running.stop.stopped() {
                break;
            }
            tokio::select! {
                r = changed.changed() => if r.is_err() { break },
                () = tokio::time::sleep_until(until) => { timed_out = true; break }
                () = running.stop.wait() => break,
            }
        }
        let (ended, still) = split(running);
        let tasks = self.task_reports(running, &ended).await;
        let mut answer = json!({ "tasks": tasks, "running": still, "timed_out": timed_out });
        let answers: Vec<Value> = std::mem::take(&mut *running.ultra.answers.lock().unwrap());
        if !answers.is_empty() {
            answer["answers"] = json!(answers);
        }
        Ok(answer)
    }

    /// task_reply: a follow-up in a task's session once its run ended
    fn task_reply(&self, running: &Arc<Running>, args: &Value) -> Result<Value, String> {
        let req: TaskReply = parse("task_reply", args)?;
        let (session, started, files) = {
            let w = running.record.lock().unwrap();
            let u = ultra_of(&w)?;
            let files = files::checked_names(u, req.files)?;
            let task = u.tasks.iter().find(|t| t.id == req.id).ok_or_else(|| format!("There is no task {} in the plan.", req.id))?;
            match (&task.session, task.status) {
                (Some(session), UltraTaskStatus::Ended) => (session.clone(), w.agents.iter().map(|a| a.session.clone()).collect::<Vec<_>>(), files),
                _ => return Err(format!("Task {} is {}; only a task whose run ended and was not judged yet takes a reply.", task.id, task.status.as_str())),
            }
        };
        let options = json!({ "schema": req.schema });
        reply_call(&started, &session, &req.prompt, options.clone())?;
        let queued = running.slots.available_permits() == 0;
        let id = req.id;
        self.change_workflow(running, |w| {
            if let Some(t) = task_mut(w, &id) {
                t.status = UltraTaskStatus::Running;
                t.runs += 1;
                t.unreported = false;
            }
        });
        let (engine, r, task, prompt) = (self.clone(), running.clone(), id.clone(), req.prompt);
        tokio::spawn(async move {
            let result = engine.workflow_reply(&r, session, prompt, options, files).await;
            engine.task_ended(&r, &task, result);
        });
        Ok(json!({ "id": id, "status": if queued { "queued" } else { "started" } }))
    }

    /// task_done: the orchestrator's judgment of a task, done or skipped
    fn task_done(&self, running: &Arc<Running>, args: &Value) -> Result<Value, String> {
        let req: TaskDone = parse("task_done", args)?;
        let status = match req.outcome.as_str() {
            "done" => UltraTaskStatus::Done,
            "skipped" => UltraTaskStatus::Skipped,
            other => return Err(format!("outcome is \"done\" or \"skipped\", not \"{other}\".")),
        };
        let view = {
            let mut w = running.record.lock().unwrap();
            let u = w.ultra.as_mut().ok_or("This workflow is not an Ultra Workflow.")?;
            let task = u.tasks.iter_mut().find(|t| t.id == req.id).ok_or_else(|| format!("There is no task {} in the plan.", req.id))?;
            if task.status == UltraTaskStatus::Running {
                return Err(format!("Task {} is still running; judge it once its run ended (task_wait).", task.id));
            }
            if task.status == UltraTaskStatus::Done && status == UltraTaskStatus::Skipped {
                return Err(format!("Task {} is done already.", task.id));
            }
            task.status = status;
            task.unreported = false;
            let note = req.note.trim();
            task.note = (!note.is_empty()).then(|| clip(note, MAX_NOTE));
            json!({ "id": task.id, "status": status.as_str(), "ready": ready(u) })
        };
        self.change_workflow(running, |_| {});
        Ok(view)
    }

    /// run_check: a declared command in a task's worktree once its run ended, or in the orchestrator's own
    async fn run_check(&self, running: &Arc<Running>, orchestrator: &str, args: &Value) -> Result<Value, String> {
        let req: RunCheck = parse("run_check", args)?;
        let command = req.command.trim().to_string();
        let session = {
            let w = running.record.lock().unwrap();
            let declared = &w.governance.commands;
            if !declared.contains(&command) {
                let list = if declared.is_empty() { "none were declared".to_string() } else { declared.join(", ") };
                return Err(format!("\"{command}\" is not one of the workflow's commands ({list}). Only commands declared in run_ultra_workflow run."));
            }
            match &req.task {
                None => orchestrator.to_string(),
                Some(id) => {
                    let u = ultra_of(&w)?;
                    let task = u.tasks.iter().find(|t| &t.id == id).ok_or_else(|| format!("There is no task {id} in the plan."))?;
                    match (&task.session, task.status) {
                        (_, UltraTaskStatus::Running) => return Err(format!("Task {id} is still running; check it once its run ended.")),
                        (Some(session), _) => session.clone(),
                        (None, _) => return Err(format!("Task {id} has no session to check.")),
                    }
                }
            }
        };
        self.run_declared(running, command, session).await
    }

    /// ask_person: show the question in the inbox; the answer comes back now if the person answers within what the
    /// orchestrator's agent waits for a tool, else in a later message
    async fn ask_person(&self, running: &Arc<Running>, orchestrator: &str, args: &Value) -> Result<Value, String> {
        let receiver = self.ask_begin(running, args.clone())?;
        let question = args["question"].as_str().unwrap_or_default().to_string();
        let r = running.clone();
        tokio::spawn(async move {
            if let Ok(answer) = receiver.await {
                r.ultra.answers.lock().unwrap().push(json!({ "question": question, "answer": answer }));
                r.ultra.bump();
            }
        });
        let until = tokio::time::Instant::now() + self.approval_wait(orchestrator);
        let mut changed = running.ultra.changed.subscribe();
        loop {
            if let Some(answer) = running.ultra.answers.lock().unwrap().pop() {
                return Ok(json!({ "answer": answer["answer"] }));
            }
            tokio::select! {
                r = changed.changed() => if r.is_err() { break },
                () = tokio::time::sleep_until(until) => break,
                () = running.stop.wait() => return Err("The workflow was stopped.".into()),
            }
        }
        Ok(json!({
            "status": "waiting",
            "note": "The person has not answered yet. Their answer arrives in this session as a message (or in task_wait's answers) once they do; go on with other work or end your turn."
        }))
    }

    /// finish: hand over the summary, stop the tasks still working, and end the orchestrator's turn soon
    fn ultra_finish(&self, running: &Arc<Running>, orchestrator: &str, args: &Value) -> Result<Value, String> {
        let req: Finish = parse("finish", args)?;
        let summary = req.summary.trim();
        if summary.is_empty() || summary.len() > MAX_SUMMARY {
            return Err(format!("summary is 1 to {MAX_SUMMARY} bytes."));
        }
        if req.branches.len() > MAX_BRANCHES {
            return Err(format!("branches lists at most {MAX_BRANCHES} branches."));
        }
        if req.result.as_ref().is_some_and(|r| r.to_string().len() > MAX_STORED_RESULT) {
            return Err(format!("result is longer than {MAX_STORED_RESULT} bytes as JSON."));
        }
        let result = json!({ "summary": summary, "result": req.result, "branches": req.branches });
        *running.ultra.finished.lock().unwrap() = Some(result);
        // Nothing more starts, and what still works stops: the work is over
        running.slots.close();
        let working: Vec<String> = {
            let w = running.record.lock().unwrap();
            w.ultra
                .as_ref()
                .map(|u| u.tasks.iter().filter(|t| t.status == UltraTaskStatus::Running).filter_map(|t| t.session.clone()).collect())
                .unwrap_or_default()
        };
        let (engine, orchestrator, run) = (self.clone(), orchestrator.to_string(), running.clone());
        tokio::spawn(async move {
            for session in working {
                let _ = engine.cancel(&session).await;
            }
            // The orchestrator was told to end its turn; one that goes on is stopped
            tokio::time::sleep(FINISH_GRACE).await;
            let id = run.record.lock().unwrap().id.clone();
            // Unless this run is over by now: the person may have carried the workflow on since
            let current = engine.inner.workflows.lock().unwrap().get(&id).is_some_and(|now| Arc::ptr_eq(now, &run));
            if current
                && engine
                    .store()
                    .get_session(&orchestrator)
                    .is_ok_and(|r| matches!(r.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission))
            {
                let _ = engine.cancel(&orchestrator).await;
            }
        });
        running.ultra.bump();
        Ok(json!({ "status": "finished", "note": "Plyfold sends your summary to the session that started the workflow. End your turn now." }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn task(id: &str, deps: &[&str]) -> PlannedTask {
        PlannedTask {
            id: id.into(),
            title: format!("Task {id}"),
            detail: String::new(),
            depends_on: deps.iter().map(|d| d.to_string()).collect(),
            profile: None,
            access: None,
            workspace: None,
        }
    }

    fn check(tasks: Vec<PlannedTask>) -> Result<Vec<PlannedTask>, String> {
        let governance = WorkflowGovernance { profiles: vec!["claude".into()], ..Default::default() };
        checked_plan(tasks, &governance, &|p| ["claude", "codex"].contains(&p))
    }

    #[test]
    fn a_plan_is_checked_for_ids_dependencies_and_cycles() {
        assert!(check(vec![task("a", &[]), task("b", &["a"]), task("c", &["a", "b"])]).is_ok());
        assert!(check(vec![task("a", &[]), task("a", &[])]).unwrap_err().contains("given twice"));
        assert!(check(vec![task("a b", &[])]).unwrap_err().contains("not 1 to"));
        assert!(check(vec![task("a", &["z"])]).unwrap_err().contains("not in the plan"));
        assert!(check(vec![task("a", &["a"])]).unwrap_err().contains("depends on itself"));
        let cycle = check(vec![task("a", &["c"]), task("b", &["a"]), task("c", &["b"]), task("d", &[])]).unwrap_err();
        assert!(cycle.contains("circle") && cycle.contains("a, b, c"), "{cycle}");
        let mut outside = task("a", &[]);
        outside.profile = Some("codex".into());
        assert!(check(vec![outside]).unwrap_err().contains("may only use the profiles claude"));
        let mut unknown = task("a", &[]);
        unknown.profile = Some("gemini".into());
        assert!(check(vec![unknown]).unwrap_err().contains("no profile named gemini"));
        let mut place = task("a", &[]);
        place.workspace = Some("tmp".into());
        assert!(check(vec![place]).unwrap_err().contains("workspace is"));
        let mut untitled = task("a", &[]);
        untitled.title = " ".into();
        assert!(check(vec![untitled]).unwrap_err().contains("needs a title"));
    }

    #[test]
    fn ready_tasks_have_every_dependency_done() {
        let mut u = UltraState::default();
        for (id, deps, status) in [
            ("a", vec![], UltraTaskStatus::Done),
            ("b", vec!["a"], UltraTaskStatus::Planned),
            ("c", vec!["a", "d"], UltraTaskStatus::Planned),
            ("d", vec![], UltraTaskStatus::Ended),
            ("e", vec![], UltraTaskStatus::Skipped),
            ("f", vec!["e"], UltraTaskStatus::Planned),
        ] {
            u.tasks.push(UltraTask { id: id.into(), depends_on: deps.into_iter().map(String::from).collect(), status, ..Default::default() });
        }
        assert_eq!(ready(&u), vec!["b".to_string()]);
    }

    #[test]
    fn the_instructions_name_every_tool_and_no_mock_trigger() {
        for tool in ORCHESTRATOR_TOOLS {
            assert!(ORCHESTRATOR_INSTRUCTIONS.contains(&format!("{tool}(")), "{tool}");
        }
        // The mock agent acts on these words; the engine tests send the instructions to it
        for word in ["permission", "silent", "autonomous", " hang "] {
            assert!(!ORCHESTRATOR_INSTRUCTIONS.contains(word), "{word}");
        }
    }

    #[test]
    fn a_request_takes_only_known_fields() {
        let req: UltraRequest = serde_json::from_value(json!({ "goal": "Ship", "access": "workspace_write", "profiles": ["codex"] })).unwrap();
        assert_eq!(req.access, Some(Access::WorkspaceWrite));
        assert!(serde_json::from_value::<UltraRequest>(json!({ "goal": "Ship", "script": "x" })).is_err());
    }
}
