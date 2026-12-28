//! What the running program calls: questions, shared state, commands and progress, and its way to the engine

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use plyfold_store::SessionStatus;
use plyfold_workflow::{Host, Progress};
use serde_json::Value;

use super::calls::{StateCall, question_of, read_state, resized, run_call, state_call};
use super::{Running, clip, push_audit, refused};
use crate::{CoreError, Engine};

/// `plyfold.log` lines kept
const MAX_LOG: usize = 200;

impl Engine {
    /// `plyfold.ask`: show the question and wait for the person's answer
    async fn workflow_ask(&self, running: &Running, question: Value) -> Result<Value, String> {
        let receiver = self.ask_begin(running, question)?;
        receiver.await.map_err(|_| "The workflow was stopped before the question was answered.".to_string())
    }

    /// Show a question to the person; the answer comes through the receiver
    pub(super) fn ask_begin(&self, running: &Running, question: Value) -> Result<tokio::sync::oneshot::Receiver<Value>, String> {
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
    pub(super) fn workflow_state(&self, running: &Arc<Running>, request: &Value, by: Option<&str>) -> Result<Value, String> {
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
    pub(super) async fn run_declared(&self, running: &Arc<Running>, command: String, session: String) -> Result<Value, String> {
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

    /// The state tools of a session a workflow started
    pub fn session_workflow_state(&self, session: &str, request: &Value) -> Result<Value, CoreError> {
        let running = self.workflow_of_session(session).ok_or_else(|| refused("This session was not started by a running workflow."))?;
        self.workflow_state(&running, request, Some(session)).map_err(|e| refused(&e))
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
pub(super) struct EngineHost {
    pub(super) engine: Engine,
    pub(super) running: Arc<Running>,
    pub(super) handle: tokio::runtime::Handle,
}

pub(super) type Answer = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;

impl Host for EngineHost {
    fn agent(&self, request: Value) -> Answer {
        let (engine, running) = (self.engine.clone(), self.running.clone());
        let task = self.handle.spawn(async move { engine.workflow_agent(&running, request).await });
        Box::pin(async move { task.await.map_err(|e| e.to_string())? })
    }

    fn reply(&self, session: String, prompt: String, options: Value) -> Answer {
        let (engine, running) = (self.engine.clone(), self.running.clone());
        let task = self.handle.spawn(async move { engine.workflow_reply(&running, session, prompt, options, Vec::new()).await });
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
