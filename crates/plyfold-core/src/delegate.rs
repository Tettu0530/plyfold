//! Delegation: an agent asks Plyfold, through the `delegate` tool of the plyfold-mailbox MCP server, to start a
//! session with another profile (possibly another agent: Claude Code handing work to Codex, for example). The new
//! session is an ordinary Plyfold session in its own worktree, remembered as the child of the one that asked
//! (`delegate_of`). The tool waits a little for its turn to end; a longer task answers later, as a message to the
//! session that asked.
use std::time::Duration;

use plyfold_store::{Access, EventKind, SessionStatus};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::sync::broadcast::error::RecvError;

use crate::{Category, CoreError, Engine, EngineEvent, StartSession};

/// Children of one session working at once
pub const MAX_ACTIVE: usize = 8;
/// How long the tool call takes at most by default, starting the agent included, under the tool timeouts agents use
/// (Codex: 60 seconds)
pub const DEFAULT_WAIT: Duration = Duration::from_secs(40);
pub const MAX_WAIT: Duration = Duration::from_secs(55);
/// What a child's answer may take up in the asking agent's context, and read_result's default page: well under the
/// tool output limits agents set (Claude Code: 25,000 tokens)
pub const MAX_ANSWER: usize = 20_000;
/// read_result pages, in bytes
pub const MIN_PAGE: usize = 1_000;
pub const MAX_PAGE: usize = 30_000;
/// The longest answer kept whole (for a workflow's script and read_result)
const MAX_FULL_ANSWER: usize = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DelegateRequest {
    /// The handle of another computer the person named (see errand)
    #[serde(default)]
    pub computer: Option<String>,
    /// A profile name, or an agent name for its default profile
    pub profile: String,
    pub prompt: String,
    #[serde(default)]
    pub title: Option<String>,
    /// A model value as the profile's model option lists it
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub wait_seconds: Option<u64>,
    /// What the session may do without asking anyone; Plyfold answers its requests by it. Without
    /// it, the session edits files in its own worktree and runs no commands; a value that is not a level is refused
    #[serde(default = "default_access")]
    pub access: Access,
}

fn default_access() -> Access {
    Access::WorkspaceWrite
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DelegateStatus {
    /// The turn ended normally
    Done,
    Failed,
    /// Cancelled by the person
    Stopped,
    /// Still working when the tool stopped waiting; the answer comes as a message later
    Running,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DelegateResult {
    pub session: String,
    /// The other computer it works on, which has its branch and its changes
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub computer: Option<String>,
    pub title: String,
    pub profile: String,
    pub status: DelegateStatus,
    /// The child's final answer (the text after its last tool call), cut to MAX_ANSWER
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<String>,
    /// The commit its branch started from, when it works on another computer: that one's copy may be behind this one's
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changes: Option<Changes>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// Problems that did not stop the task (a model or effort the profile does not offer)
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Changes {
    pub files: usize,
    pub added: u64,
    pub removed: u64,
}

impl DelegateResult {
    /// It has only just started
    pub(crate) fn running(rec: plyfold_store::SessionRecord, notes: Vec<String>) -> Self {
        Self {
            session: rec.id,
            computer: None,
            title: rec.title,
            profile: rec.profile,
            status: DelegateStatus::Running,
            answer: None,
            started_from: None,
            branch: rec.branch,
            changes: None,
            error: None,
            notes,
        }
    }
}

/// A profile a delegating agent can choose
#[derive(Debug, Clone, Serialize)]
pub struct DelegateProfile {
    pub name: String,
    pub agent: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

fn refused(reason: &str) -> CoreError {
    CoreError::SessionMessage(reason.to_string())
}

impl Engine {
    /// Profiles a delegating agent can name: every configured profile, and each agent's default profile
    pub fn delegate_profiles(&self) -> Vec<DelegateProfile> {
        let config = self.inner.config.read().unwrap();
        let mut out: Vec<DelegateProfile> = config
            .agents
            .keys()
            .filter(|agent| agent.as_str() != "mock" || config.profiles.values().any(|p| &p.agent == *agent))
            .map(|agent| DelegateProfile { name: agent.clone(), agent: agent.clone(), label: None })
            .collect();
        out.extend(config.profiles.iter().map(|(name, p)| DelegateProfile { name: name.clone(), agent: p.agent.clone(), label: p.label.clone() }));
        out
    }

    /// Start `req` as a child of `parent` and wait a little for its answer (see the module notes)
    pub async fn delegate(&self, parent: &str, mut req: DelegateRequest) -> Result<DelegateResult, CoreError> {
        let started = std::time::Instant::now();
        if !req.access.agents_may_ask() {
            return Err(refused(crate::workflow::PERSON_ONLY));
        }
        let store = self.store();
        let asking = store.get_session(parent)?;
        if asking.side_of.is_some() || asking.trashed_at.is_some() || asking.chat {
            return Err(refused("Only a coding session can delegate."));
        }
        if asking.delegate_of.is_some() {
            return Err(refused("A delegated session cannot delegate further."));
        }
        let repo = asking.repo_path.clone().ok_or_else(|| refused("Delegating needs a repository."))?;
        // A session with a ceiling of its own hands on no more than that
        let ceiling = self.inner.workflow_access.lock().unwrap().get(parent).map(|(access, _)| *access);
        req.access = within_ceiling(req.access, ceiling);
        crate::prompt_file::check_prompt(&req.prompt).map_err(|e| refused(&e))?;
        if let Some(handle) = req.computer.clone().filter(|h| !h.is_empty()) {
            // A handle that names no computer is refused below, without a question to the person
            if self.errand_target(parent, &handle).is_some() {
                self.agree_on_access(parent, &repo, &req).await?;
            }
            return self.delegate_elsewhere(parent, &handle, req).await;
        }
        self.room_to_delegate(parent)?;
        if req.access == Access::FullAccess {
            // What would be refused anyway is not worth a question, and without a worktree the session only reads
            self.known_profile(&req.profile)?;
            self.check_repo_async(std::path::Path::new(&repo)).await?;
            if plyfold_worktree::head(std::path::Path::new(&repo)).is_some() {
                self.agree_on_access(parent, &repo, &req).await?;
                self.room_to_delegate(parent)?;
            } else {
                // Said now, as the repository may get its first commit before the session starts
                req.access = Access::ReadOnly;
            }
        }

        let (child, mut events, notes) = self.start_delegated(parent, &repo, &req).await?;
        // Starting the agent counts against the wait: the caller's tool timeout runs from its call
        let wait = req.wait_seconds.map(Duration::from_secs).unwrap_or(DEFAULT_WAIT).min(MAX_WAIT).saturating_sub(started.elapsed());
        match tokio::time::timeout(wait, turn_end(self, &mut events, &child.id)).await {
            Ok(end) => Ok(self.delegate_result(&child.id, end, notes)),
            Err(_) => {
                // Hand the answer over when it comes, as a message to the session that asked
                let engine = self.clone();
                let (child_id, parent_id) = (child.id.clone(), parent.to_string());
                tokio::spawn(async move {
                    let end = turn_end(&engine, &mut events, &child_id).await;
                    let result = engine.delegate_result(&child_id, end, Vec::new());
                    engine.hand_back(&child_id, &parent_id, &result).await;
                });
                Ok(DelegateResult::running(store.get_session(&child.id)?, notes))
            }
        }
    }

    fn room_to_delegate(&self, parent: &str) -> Result<(), CoreError> {
        let working = |r: &plyfold_store::SessionRecord| {
            r.delegate_of.as_deref() == Some(parent) && matches!(r.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission)
        };
        if self.store().list_sessions()?.iter().filter(|r| working(r)).count() >= MAX_ACTIVE {
            return Err(refused(&format!("{MAX_ACTIVE} delegated sessions are already working. Wait for one to finish.")));
        }
        Ok(())
    }

    fn known_profile(&self, profile: &str) -> Result<(), CoreError> {
        if self.inner.profile_exists(profile) {
            return Ok(());
        }
        Err(refused(&format!("There is no profile named {profile}. Call list_profiles for the names.")))
    }

    /// Full access needs the person's agreement (see agrees_to_full_access); less does not
    async fn agree_on_access(&self, parent: &str, repo: &str, req: &DelegateRequest) -> Result<(), CoreError> {
        if req.access != Access::FullAccess || self.agrees_to_full_access(parent, repo, req).await {
            return Ok(());
        }
        Err(refused(
            "The person did not agree to a session with full_access, so nothing was started. Do not ask again for the same task: delegate it with workspace_write (it can edit files but runs only commands that read) and run the commands yourself, or tell the person what needs full_access and why.",
        ))
    }

    /// Start `req` in `repo` and send it its prompt. `asker` becomes its `delegate_of`. The events are listened to from
    /// before the prompt, so a quick turn cannot end unseen
    pub(crate) async fn start_delegated(
        &self,
        asker: &str,
        repo: &str,
        req: &DelegateRequest,
    ) -> Result<(plyfold_store::SessionRecord, tokio::sync::broadcast::Receiver<EngineEvent>, Vec<String>), CoreError> {
        let store = self.store();
        // A long prompt is handed over as a file (see prompt_file); only one over the cap is refused
        crate::prompt_file::check_prompt(&req.prompt).map_err(|e| refused(&e))?;
        self.known_profile(&req.profile)?;
        let title = req.title.clone().filter(|t| !t.trim().is_empty()).unwrap_or_else(|| title_of(&req.prompt));
        self.check_repo_async(std::path::Path::new(repo)).await?;
        let worktree = plyfold_worktree::head(std::path::Path::new(repo)).is_some();
        // Without a worktree it would work in the repository itself: then it only reads
        let access = if worktree { req.access } else { Access::ReadOnly };
        let parent = store.get_session(asker).ok();
        let base = if worktree { self.start_commit(repo, parent.as_ref(), access.runs_commands()).await? } else { None };
        let access_map = &self.inner.workflow_access;
        let child = self
            .start_session_from(
                StartSession { profile: req.profile.clone(), title: title.clone(), repo: repo.into(), worktree, ..Default::default() },
                base,
                |rec| {
                    // Before the workspace event, so the window learns the parent with the rest of the record
                    let _ = store.set_delegate_of(&rec.id, asker);
                    // Before its agent can ask anything, so no request reaches the person
                    access_map.lock().unwrap().insert(rec.id.clone(), (access, None));
                },
            )
            .await?;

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

        let prompt = self.prompt_to_send(&child.id, &req.prompt).await?;
        let events = self.subscribe();
        self.prompt(&child.id, &prompt).await?;
        Ok((child, events, notes))
    }

    pub(crate) fn delegate_result(&self, child: &str, end: TurnEnd, notes: Vec<String>) -> DelegateResult {
        let answer = full_answer(self, child);
        self.delegate_result_with(child, end, notes, answer.as_deref())
    }

    /// `answer`: the child's whole answer (see full_answer), read once by the caller
    pub(crate) fn delegate_result_with(&self, child: &str, end: TurnEnd, notes: Vec<String>, answer: Option<&str>) -> DelegateResult {
        let rec = self.store().get_session(child).ok();
        let changes = self.diff_stats(child, false).ok().map(|d| Changes { files: d.files, added: d.added, removed: d.removed });
        let (status, error) = match end {
            TurnEnd::Ended { error: Some(e), .. } => (DelegateStatus::Failed, Some(e)),
            TurnEnd::Ended { stop_reason, .. } if stop_reason.as_deref() == Some("cancelled") => (DelegateStatus::Stopped, None),
            TurnEnd::Ended { .. } => (DelegateStatus::Done, None),
            TurnEnd::Gone => (DelegateStatus::Failed, Some("The session stopped before its turn ended.".to_string())),
        };
        DelegateResult {
            session: child.to_string(),
            computer: None,
            title: rec.as_ref().map(|r| r.title.clone()).unwrap_or_default(),
            profile: rec.as_ref().map(|r| r.profile.clone()).unwrap_or_default(),
            status,
            answer: answer.map(|a| cut_for_context(a, child, MAX_ANSWER)),
            started_from: None,
            branch: rec.and_then(|r| r.branch),
            changes: changes.filter(|c| c.files > 0),
            error,
            notes,
        }
    }

    /// The answer of a child that took longer than the tool waited, as a message to the session that asked
    async fn hand_back(&self, child: &str, parent: &str, result: &DelegateResult) {
        let (Ok(from), Ok(to)) = (self.store().get_session(child), self.store().get_session(parent)) else { return };
        let text = serde_json::to_string_pretty(result).unwrap_or_default();
        self.deliver_delegate_result((&from).into(), to, text).await;
    }
}

pub(crate) enum TurnEnd {
    Ended {
        stop_reason: Option<String>,
        error: Option<String>,
    },
    /// The session closed or failed without a turn end
    Gone,
}

pub(crate) async fn turn_end(engine: &Engine, events: &mut tokio::sync::broadcast::Receiver<EngineEvent>, id: &str) -> TurnEnd {
    loop {
        match events.recv().await {
            Ok(EngineEvent::TurnEnded { session_id, stop_reason, error, .. }) if session_id == id => return TurnEnd::Ended { stop_reason, error },
            Ok(EngineEvent::Status { session_id, status: SessionStatus::Closed | SessionStatus::Error | SessionStatus::Suspended }) if session_id == id => {
                return TurnEnd::Gone;
            }
            Ok(_) => {}
            // Events were missed, maybe the turn's end among them: the session's status tells
            Err(RecvError::Lagged(_)) => match engine.store().get_session(id).map(|r| r.status) {
                Ok(SessionStatus::Idle) => return TurnEnd::Ended { stop_reason: None, error: None },
                Ok(SessionStatus::Closed | SessionStatus::Error | SessionStatus::Suspended) | Err(_) => return TurnEnd::Gone,
                Ok(_) => {}
            },
            Err(RecvError::Closed) => return TurnEnd::Gone,
        }
    }
}

/// What a session asks for another one, at most its own ceiling when it has one
fn within_ceiling(asked: Access, ceiling: Option<Access>) -> Access {
    ceiling.map_or(asked, |ceiling| asked.at_most(ceiling))
}

/// A title from the start of the prompt
pub(crate) fn title_of(prompt: &str) -> String {
    let line = prompt.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim();
    let mut title: String = line.chars().take(48).collect();
    if line.chars().count() > 48 {
        title.push('…');
    }
    title
}

/// `text` if it fits in `max` bytes; else its start and a note that read_result gives the rest
pub(crate) fn cut_for_context(text: &str, id: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let cut = (0..=max).rev().find(|i| text.is_char_boundary(*i)).unwrap_or(0);
    format!("{}\n\n[cut at byte {cut} of {}: call read_result with id \"{id}\" and offset {cut} for the rest]", &text[..cut], text.len())
}

/// One page of `text` from byte `offset` (moved back to a character boundary), for read_result
pub fn page(text: &str, offset: usize, size: usize) -> Value {
    // At least one whole character, so that a page always moves on
    let size = size.max(4);
    let offset = (0..=offset.min(text.len())).rev().find(|i| text.is_char_boundary(*i)).unwrap_or(0);
    let end = offset.saturating_add(size).min(text.len());
    let end = (offset..=end).rev().find(|i| text.is_char_boundary(*i)).unwrap_or(text.len());
    json!({
        "text": &text[offset..end],
        "offset": offset,
        "next_offset": (end < text.len()).then_some(end),
        "total": text.len(),
    })
}

/// A full_answer kept until the child's log grows: (newest event id when read, the answer)
pub(crate) type CachedAnswer = (i64, Option<String>);

/// The text the child wrote after its last tool call in its last turn: what it answers with. Only updates of the ACP
/// session that prompt went to count (not a subagent's, which share the connection). Read_result pages through it a
/// call at a time, so the answer is kept until the log grows rather than read from the whole turn again per page
pub(crate) fn full_answer(engine: &Engine, child: &str) -> Option<String> {
    let newest = engine.store().last_event_id(child).ok()?;
    if let Some((at, answer)) = engine.inner.answers.lock().unwrap().get(child)
        && *at == newest
    {
        return answer.clone();
    }
    let answer = read_full_answer(engine, child);
    engine.inner.answers.lock().unwrap().insert(child.to_string(), (newest, answer.clone()));
    answer
}

fn read_full_answer(engine: &Engine, child: &str) -> Option<String> {
    let start = engine.store().last_prompt_id(child).ok()??;
    let prompt_ev = engine.store().event(start).ok()??;
    let prompt: Value = serde_json::from_str(&prompt_ev.payload).ok()?;
    let sid = prompt["params"]["sessionId"].as_str().unwrap_or_default().to_string();
    let mut answer = String::new();
    engine
        .store()
        .visit_events_after(child, start, 100_000, |kind, payload| {
            if kind != EventKind::FrameIn {
                return;
            }
            let is_chunk = payload.contains("\"agent_message_chunk\"");
            let is_tool = !is_chunk && payload.contains("\"tool_call\"");
            if !is_chunk && !is_tool {
                return;
            }
            let Ok(v) = serde_json::from_str::<Value>(payload) else { return };
            if !sid.is_empty() && v["params"]["sessionId"].as_str() != Some(sid.as_str()) {
                return;
            }
            let update = &v["params"]["update"];
            match update["sessionUpdate"].as_str() {
                Some("tool_call") => answer.clear(),
                Some("agent_message_chunk") => answer.push_str(update["content"]["text"].as_str().unwrap_or("")),
                _ => {}
            }
        })
        .ok()?;
    let answer = answer.trim();
    if answer.is_empty() {
        return None;
    }
    Some(if answer.len() > MAX_FULL_ANSWER {
        let cut = (0..=MAX_FULL_ANSWER).rev().find(|i| answer.is_char_boundary(*i)).unwrap_or(0);
        format!("{}\n\n[cut: the answer was {} bytes; the rest is only in the session]", &answer[..cut], answer.len())
    } else {
        answer.to_string()
    })
}

#[cfg(test)]
mod tests {
    use super::{DelegateRequest, cut_for_context, page, within_ceiling};
    use plyfold_store::Access;

    #[test]
    fn access_is_full_only_when_asked_for_by_name() {
        let read = |access: serde_json::Value| {
            let mut args = serde_json::json!({ "profile": "codex", "prompt": "x" });
            if !access.is_null() {
                args["access"] = access;
            }
            serde_json::from_value::<DelegateRequest>(args).map(|r| r.access)
        };
        assert_eq!(read(serde_json::Value::Null).unwrap(), Access::WorkspaceWrite);
        assert_eq!(read("read_only".into()).unwrap(), Access::ReadOnly);
        assert_eq!(read("full_access".into()).unwrap(), Access::FullAccess);
        for unknown in [serde_json::json!("everything"), serde_json::json!(""), serde_json::json!(2), serde_json::json!({ "level": "full_access" })] {
            assert!(read(unknown.clone()).is_err(), "{unknown}");
        }
        let null = serde_json::json!({ "profile": "codex", "prompt": "x", "access": null });
        assert!(serde_json::from_value::<DelegateRequest>(null).is_err());
    }

    #[test]
    fn a_session_hands_on_no_more_than_its_own_ceiling() {
        assert_eq!(within_ceiling(Access::FullAccess, Some(Access::WorkspaceWrite)), Access::WorkspaceWrite);
        assert_eq!(within_ceiling(Access::WorkspaceWrite, Some(Access::ReadOnly)), Access::ReadOnly);
        assert_eq!(within_ceiling(Access::ReadOnly, Some(Access::FullAccess)), Access::ReadOnly);
        assert_eq!(within_ceiling(Access::FullAccess, None), Access::FullAccess);
    }

    #[test]
    fn pages_move_on_and_meet_the_cut_note() {
        let text = "あいうえお".repeat(10);
        // A page smaller than a character still moves on; a mid-character offset goes back to the character's start
        let p = page(&text, 0, 0);
        assert_eq!(p["text"], "あ");
        assert_eq!(p["next_offset"], 3);
        assert_eq!(page(&text, 4, 6)["offset"], 3);
        assert_eq!(page(&text, usize::MAX, usize::MAX)["text"], "");
        assert_eq!(page("", 0, 10)["next_offset"], serde_json::Value::Null);
        // The note's offset is where the next page starts
        let cut = cut_for_context(&text, "s1", 10);
        assert!(cut.starts_with("あいう\n\n[cut at byte 9 of 150"), "{cut}");
        assert_eq!(page(&text, 9, 3)["text"], "え");
    }
}
