//! The sessions a workflow starts: finding a place, running their turns, and counting what they use

use std::time::Duration;

use plyfold_store::{Access, SessionStatus, WorkflowAgent, WorkflowGovernance, WorkflowRecord, now_ms};
use serde_json::{Value, json};

use super::calls::{AgentCall, Workspace, agent_call, prompt_with_schema, reply_call};
use super::{MAX_SESSIONS, PROMPT_SHOWN, Running, clip, push_audit, ultra};
use crate::delegate::{TurnEnd, turn_end};
use crate::sessions::StartCommit;
use crate::{Category, Engine, StartSession};

/// Times a session is asked again for an answer that does not match the schema
const MAX_REASKS: u32 = 2;
/// How long a session stopped at its timeout gets to end its turn
const STOP_WAIT: Duration = Duration::from_secs(30);

/// When a call's turns must have ended, and the minutes it was given (for the error)
#[derive(Debug, Clone, Copy)]
pub(super) struct Deadline {
    at: tokio::time::Instant,
    minutes: f64,
}

/// What a `plyfold.agent` or `plyfold.reply` call sends and how it goes on after a turn ends
struct Turns {
    prompt: String,
    /// Files of the workflow that go with the first prompt, by name
    files: Vec<String>,
    notes: Vec<String>,
    schema: Option<Value>,
    retries: u32,
    deadline: Option<Deadline>,
}

/// The prompt that follows a failed turn when the call asked for retries
fn continue_prompt(error: &str) -> String {
    format!("Your previous turn ended with an error: {}\n\nContinue the task from where you left off.", clip(error, 500))
}

/// A prompt with files: they are attached, and named in it, since an agent may show the model an image without its path
fn with_files(prompt: String, paths: Vec<std::path::PathBuf>) -> (String, Vec<crate::Attachment>) {
    if paths.is_empty() {
        return (prompt, Vec::new());
    }
    let list: Vec<String> = paths.iter().map(|p| format!("- {}", p.display())).collect();
    let attached = paths.iter().map(|p| crate::Attachment::File { path: p.to_string_lossy().into_owned() }).collect();
    (format!("{prompt}\n\nAttached files (copies outside git, to read; do not commit them there):\n{}", list.join("\n")), attached)
}

impl Engine {
    pub(super) async fn workflow_agent(&self, running: &Running, request: Value) -> Result<Value, String> {
        self.workflow_agent_as(running, request, Spawn::default()).await
    }

    /// `plyfold.agent`, or an Ultra Workflow's task_start with the access and task it gives
    pub(super) async fn workflow_agent_as(&self, running: &Running, request: Value, spawn: Spawn) -> Result<Value, String> {
        let (parent, default_profile, governance, tokens, started) = {
            let w = running.record.lock().unwrap();
            (w.session_id.clone(), w.profile.clone(), w.governance.clone(), tokens_used(&w), w.agents.iter().map(|a| a.session.clone()).collect::<Vec<_>>())
        };
        let asking = self.store().get_session(&parent).map_err(|e| e.to_string())?;
        let AgentCall { req, workspace, profile, title } =
            agent_call(request, &started, default_profile, &governance, &asking.profile, &|p| self.inner.profile_exists(p))?;
        if sessions_used(&running.record.lock().unwrap()) >= session_limit(&governance) {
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
            if sessions_used(&w) >= session_limit(&w.governance) {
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
                    engine.check_repo(std::path::Path::new(&repo_dir)).map_err(|e| e.to_string())?;
                    if plyfold_worktree::head(std::path::Path::new(&repo_dir)).is_none() {
                        return Err("The repository has no commit yet, so sessions cannot get worktrees of their own.".to_string());
                    }
                    from.map(|from| engine.snapshot_of(&from)).transpose()
                })
                .await
                .unwrap_or_else(|e| Err(e.to_string()));
                let base = match found {
                    Ok(commit) => {
                        let theirs = req.from.as_ref().and_then(|from| self.inner.workflow_access.lock().unwrap().get(from).map(|(a, _)| *a));
                        let set_up = access.runs_commands() || theirs.is_some_and(plyfold_store::Access::runs_commands);
                        match commit {
                            Some(commit) => {
                                let base_branch = req.from.as_ref().and_then(|from| self.store().get_session(from).ok()).and_then(|r| r.base_branch);
                                Some(StartCommit { commit, base_branch, set_up })
                            }
                            None => match self.start_commit(&repo, Some(&asking), access.runs_commands()).await {
                                Ok(base) => base,
                                Err(e) => {
                                    unplace(None);
                                    return Err(e.to_string());
                                }
                            },
                        }
                    }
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
        let access_map = &self.inner.workflow_access;
        let started = self
            .start_session_from(
                StartSession { profile: profile.clone(), title, repo: dir, worktree, delegate_of: Some(parent.clone()), ..Default::default() },
                base,
                |rec| {
                    // Before its agent can ask anything, so no request reaches the person
                    access_map.lock().unwrap().insert(rec.id.clone(), (access, Some(workflow_id.clone())));
                },
            )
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
            files: spawn.files,
            notes,
            schema: req.schema.clone(),
            retries: req.retries.unwrap_or(0),
            deadline,
        };
        self.run_child_turns(running, &child.id, turns).await
    }

    /// Back in the mode Plyfold's answers by access apply in: between two runs its mode was the person's to change
    pub(super) async fn enter_workflow_mode(&self, id: &str) {
        let Some(info) = self.session_info(id) else { return };
        let current = info.config.iter().find(|o| o.category == Category::Mode).and_then(|o| o.current.clone()).or_else(|| info.current_mode.clone());
        if let Some(mode) = crate::options::workflow_mode(&info)
            && current.as_deref() != Some(mode.as_str())
        {
            let _ = self.set_category(id, Category::Mode, &mode).await;
        }
    }

    /// Another session's work as a commit a new worktree can start from
    fn snapshot_of(&self, session: &str) -> Result<String, String> {
        let rec = self.store().get_session(session).map_err(|e| e.to_string())?;
        if matches!(rec.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled) {
            return Err(format!("Session \"{session}\" is still working; start from it once its turn has ended."));
        }
        let wt = crate::git::worktree_of(&rec).ok_or_else(|| format!("Session \"{session}\" has no worktree to start from."))?;
        self.check_repo(&wt.repo).map_err(|e| e.to_string())?;
        plyfold_worktree::snapshot_commit(&wt).map_err(|e| e.to_string())
    }

    /// `files` are files of the workflow to hand over with the prompt, by name
    pub(super) async fn workflow_reply(&self, running: &Running, session: String, prompt: String, options: Value, files: Vec<String>) -> Result<Value, String> {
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
        self.enter_workflow_mode(&session).await;
        let turns = Turns { prompt: prompt_with_schema(&prompt, schema.as_ref()), files, notes: Vec::new(), schema, retries: 0, deadline: None };
        self.run_child_turns(running, &session, turns).await
    }

    /// The first turn of a call, then what follows it: a prompt to continue after a failed turn (as many as the call
    /// asked for), and with a schema, a re-ask while the answer's value is missing or does not match (at most
    /// MAX_REASKS). Each is counted on the session's row and noted in the record. With a schema the value gets `data`:
    /// the answer's value, or null when there is none
    async fn run_child_turns(&self, running: &Running, id: &str, turns: Turns) -> Result<Value, String> {
        let Turns { prompt, files, notes, schema, retries, deadline } = turns;
        let mut value = self.run_child_turn(running, id, &prompt, &files, notes.clone(), deadline).await?;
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
            match self.run_child_turn(running, id, &next, &[], notes.clone(), deadline).await {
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
    /// `plyfold.reply` resolves to. `files` are files of the workflow that go with the prompt, by name
    pub(super) async fn run_child_turn(
        &self,
        running: &Running,
        id: &str,
        prompt: &str,
        files: &[String],
        notes: Vec<String>,
        deadline: Option<Deadline>,
    ) -> Result<Value, String> {
        if running.stop.stopped() {
            return Err("The workflow was stopped.".into());
        }
        self.mark_agent(running, id, None);
        // A long prompt goes to a file where the session can read it (see prompt_file)
        let mut timed_out = None;
        let sent = match self.hand_files(running, id, files).await {
            Ok(paths) => self.prompt_to_send(id, prompt).await.map(|prompt| with_files(prompt, paths)),
            Err(e) => Err(e),
        };
        let end = match sent {
            Ok((prompt, attached)) => {
                // Listen before sending, so a quick turn cannot end unseen
                let mut events = self.subscribe();
                match self.prompt_with(id, &prompt, &attached).await {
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

    /// What the workflow's sessions used in all, the record brought up to date with it
    pub(super) async fn add_up_tokens(&self, running: &Running) -> Option<u64> {
        let (since, sessions) = {
            let w = running.record.lock().unwrap();
            let sessions: Vec<String> = w.agents.iter().filter(|a| !a.queued()).map(|a| a.session.clone()).collect();
            (w.created_at, sessions)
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
        let Ok(Ok(used)) = counted else { return None };
        // Counts only grow: one that finished counting earlier but arrives later does not undo a newer one
        self.change_workflow(running, |w| w.tokens = w.tokens.max(used));
        Some(used)
    }

    /// Count the tokens; past the budget, stop the workflow
    async fn count_tokens(&self, running: &Running) {
        if self.add_up_tokens(running).await.is_none() {
            return;
        }
        let (used, budget) = {
            let w = running.record.lock().unwrap();
            (tokens_used(&w), w.governance.budget_tokens)
        };
        if let Some(b) = budget.filter(|b| used >= *b) {
            self.change_workflow(running, |w| push_audit(w, "budget", None, format!("{used} of {b} tokens used")));
            *running.stopped_because.lock().unwrap() = Some(format!("The workflow's budget of {b} tokens was used up ({used} tokens)."));
            running.stop.stop();
        }
    }
}

/// What an Ultra Workflow's task_start adds to a `plyfold.agent` call
#[derive(Default)]
pub(super) struct Spawn {
    /// The access the task gets (held to the workflow's), instead of the workflow's own
    pub(super) access: Option<Access>,
    /// The task the session works on
    pub(super) task: Option<String>,
    /// Files of the workflow that go with its first prompt, by name
    pub(super) files: Vec<String>,
}

/// Sessions a workflow started for its work, and those waiting for a place: an Ultra Workflow's orchestrator does
/// not count
fn task_sessions(w: &WorkflowRecord) -> usize {
    let orchestrator = w.ultra.as_ref().and_then(|u| u.orchestrator.as_deref());
    w.agents.iter().filter(|a| Some(a.session.as_str()) != orchestrator).count()
}

/// Of those, the ones that count against the limit: since the person last carried the workflow on
pub(super) fn sessions_used(w: &WorkflowRecord) -> usize {
    let before = w.ultra.as_ref().and_then(|u| u.follow_ups.last()).map_or(0, |f| f.sessions_before as usize);
    task_sessions(w).saturating_sub(before)
}

/// The tokens that count against the budget: since the person last carried the workflow on
pub(super) fn tokens_used(w: &WorkflowRecord) -> u64 {
    let before = w.ultra.as_ref().and_then(|u| u.follow_ups.last()).map_or(0, |f| f.tokens_before);
    w.tokens.saturating_sub(before)
}

/// Sessions a workflow may start (a record from before limits has none, so the engine's)
pub(super) fn session_limit(g: &WorkflowGovernance) -> usize {
    if g.max_sessions == 0 { MAX_SESSIONS } else { (g.max_sessions as usize).min(MAX_SESSIONS) }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FollowUp {
    Retry,
    Reask,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_schema_prompt_ends_with_the_instruction() {
        let schema = json!({ "type": "integer" });
        let prompt = prompt_with_schema("Count the files", Some(&schema));
        assert!(prompt.starts_with("Count the files\n\nEnd your answer with one fenced ```json"), "{prompt}");
        assert_eq!(prompt_with_schema("Count the files", None), "Count the files");
        assert!(continue_prompt("API Error: 500").contains("API Error: 500"));
    }
}
