//! Config options and modes: changing them, putting back the saved model and effort, and the mode Plyfold picks
//! for each kind of session

use plyfold_store::Store;
use serde_json::Value;

use crate::live::{Live, Policy, emit_info};
use crate::{Category, CoreError, Engine, Inner, SessionInfo};

impl Engine {
    /// The mode a side chat or reviewer runs in. For Claude Code, its default (it asks before acting, and Plyfold
    /// declines workspace edits) with the edit tools removed (see side_session_meta), not plan mode, which is for
    /// planning and keeps the agent talking about plans. Otherwise the agent's read-only mode, if it has one
    pub(crate) fn side_mode(&self, id: &str) -> Option<String> {
        let info = self.session_info(id)?;
        let claude = self.inner.live(id).is_ok_and(|live| live.client.init.agent_info.as_ref().is_some_and(|a| is_claude_adapter(&a.name)));
        if claude && let Some(mode) = first_mode(&info, &["default"]) { Some(mode) } else { read_only_mode(&info) }
    }

    /// Change a config option by ID.
    /// A side chat's or automatic reviewer's mode option stays as Plyfold set it (see set_by_category).
    pub async fn set_config_option(&self, id: &str, config_id: &str, value: &str) -> Result<(), CoreError> {
        let is_mode = self.inner.live(id)?.info.lock().unwrap().option(Category::Mode).is_some_and(|o| o.id == config_id);
        if is_mode && mode_locked(&self.inner, id, &self.inner.store.get_session(id)?) {
            return Err(CoreError::ModeLocked);
        }
        self.apply_config_option(id, config_id, value).await
    }

    async fn apply_config_option(&self, id: &str, config_id: &str, value: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let opts = live.client.set_config_option(&live.sid(), config_id, value).await?;
        {
            let mut info = live.info.lock().unwrap();
            if info.option(Category::Mode).is_some_and(|o| o.id == config_id) {
                *live.chosen_mode.lock().unwrap() = Some(value.to_string());
            }
            info.set_config(&opts);
            let mut pending = live.pending_restore.lock().unwrap();
            if info.option(Category::Model).is_some() {
                pending.0 = None;
            }
            if info.option(Category::ThoughtLevel).is_some() {
                pending.1 = None;
            }
        }
        sync_session_config(&self.inner.store, id, &live);
        emit_info(&self.inner, id, &live);
        Ok(())
    }

    /// Change model / effort / mode without caring how each agent names them.
    /// For mode, fall back to the legacy session/set_mode when configOptions lacks it.
    /// Model and effort can also be updated while a session is stopped; they are persisted and applied on next reopen.
    /// A side chat or automatic reviewer keeps the read-only mode Plyfold chose for it.
    pub async fn set_by_category(&self, id: &str, category: Category, value: &str) -> Result<(), CoreError> {
        let rec = self.inner.store.get_session(id)?;
        if category == Category::Mode && mode_locked(&self.inner, id, &rec) {
            return Err(CoreError::ModeLocked);
        }
        if !self.is_running(id) {
            let val = Some(value).filter(|s| !s.is_empty());
            match category {
                Category::Model => {
                    self.inner.store.set_session_model(id, val)?;
                    return Ok(());
                }
                Category::ThoughtLevel => {
                    self.inner.store.set_session_effort(id, val)?;
                    return Ok(());
                }
                _ => return Err(CoreError::NotRunning(id.into())),
            }
        }
        self.set_category(id, category, value).await?;
        if category == Category::Mode {
            self.allow_pending_for_mode(id, value).await?;
        }
        Ok(())
    }

    pub(crate) async fn set_category(&self, id: &str, category: Category, value: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let config_id = live.info.lock().unwrap().option(category).map(|o| o.id.clone());
        match (config_id, category) {
            (Some(cid), _) => self.apply_config_option(id, &cid, value).await,
            (None, Category::Mode) => self.apply_mode(id, value).await,
            (None, c) => Err(CoreError::NoSuchOption(c)),
        }
    }

    /// The legacy session/set_mode. Locked for side chats and automatic reviewers, like set_by_category.
    pub async fn set_mode(&self, id: &str, mode_id: &str) -> Result<(), CoreError> {
        if mode_locked(&self.inner, id, &self.inner.store.get_session(id)?) {
            return Err(CoreError::ModeLocked);
        }
        self.apply_mode(id, mode_id).await
    }

    async fn apply_mode(&self, id: &str, mode_id: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        live.client.set_mode(&live.sid(), mode_id).await?;
        live.info.lock().unwrap().current_mode = Some(mode_id.to_string());
        *live.chosen_mode.lock().unwrap() = Some(mode_id.to_string());
        emit_info(&self.inner, id, &live);
        Ok(())
    }
}

/// Whether the mode stays as Plyfold set it: a side chat's or reviewer's, and a session Plyfold answers for by access
/// (a workflow's or a delegated one), where a mode that never asks would skip those answers
pub(crate) fn mode_locked(inner: &Inner, id: &str, rec: &plyfold_store::SessionRecord) -> bool {
    Policy::of(rec).locks_mode() || inner.workflow_access.lock().unwrap().contains_key(id)
}

/// The ids of the modes the agent offers: its mode config option's choices, else the legacy mode list
fn mode_ids(info: &SessionInfo) -> Vec<&str> {
    match info.option(Category::Mode) {
        Some(o) => o.choices.iter().map(|c| c.value.as_str()).collect(),
        None => info.modes.iter().map(|c| c.value.as_str()).collect(),
    }
}

/// The first of `preferred` that the agent offers
fn first_mode(info: &SessionInfo, preferred: &[&str]) -> Option<String> {
    let ids = mode_ids(info);
    preferred.iter().find(|m| ids.contains(m)).map(|m| m.to_string())
}

/// The mode a workflow's session starts in: one that asks before acting, so Plyfold's answers by access apply
pub(crate) fn workflow_mode(info: &SessionInfo) -> Option<String> {
    first_mode(info, &["default", "read-only", "read_only"])
}

/// `_meta` for a reviewer's session (a side chat's is side_tools::side_chat_meta): Claude Code's adapter passes `claudeCode.options` to the
/// Claude Agent SDK, where `disallowedTools` takes the tools out of the model's reach. Other agents ignore it
pub(crate) fn side_session_meta() -> Value {
    serde_json::json!({ "claudeCode": { "options": { "disallowedTools": ["Edit", "Write", "MultiEdit", "NotebookEdit"] } } })
}

/// What a Claude Code session is told when its subagents run as Plyfold sessions
pub(crate) const DELEGATE_INSTRUCTIONS: &str = "Subagents in this session run as Plyfold sessions. The Agent and Task tools are not available. \
To hand off work, call the plyfold-mailbox delegate tool with your own profile (call list_profiles once if you do not know its name), \
a self-contained prompt and wait_seconds of 0 to 10. A child can edit files but run only commands that read unless you set access to full_access: \
set it when the task needs other commands, as tests and builds do (the user may be asked to agree), and read_only when it only has to read. Several delegates may run at once. Each child works in its own git worktree \
from the commit you have checked out, so it does not see uncommitted changes: commit first, or say in the prompt what it needs. \
While children run, keep working on something else or end your turn; each child's answer arrives later as a message.";

/// `_meta` that swaps Claude Code's own subagents for Plyfold sessions. A foreground subagent holds the turn, so
/// messages the person sends meanwhile wait until it ends; a delegated session returns at once and answers later.
/// The adapter appends `systemPrompt.append` to Claude Code's preset prompt
pub(crate) fn delegate_meta() -> Value {
    serde_json::json!({
        "claudeCode": { "options": { "disallowedTools": ["Agent", "Task"] } },
        "systemPrompt": { "append": DELEGATE_INSTRUCTIONS },
    })
}

pub(crate) fn is_claude_adapter(name: &str) -> bool {
    matches!(name, "@agentclientprotocol/claude-agent-acp" | "claude-agent-acp")
}

/// The initial mode for an everyday conversation: prefer `default` (asks before acting so Plyfold's approval
/// policy applies, while still allowing lightweight code/file work when confirmed), else plan/read-only.
pub(crate) fn chat_mode(info: &SessionInfo) -> Option<String> {
    first_mode(info, &["default", "plan", "read-only", "read_only"])
}

/// The mode in which the agent does not edit, if it has one
pub(crate) fn read_only_mode(info: &SessionInfo) -> Option<String> {
    first_mode(info, &["plan", "read-only", "read_only"])
}

/// Restore a single saved config option category if the agent currently offers it.
/// Returns `true` if the category is present on `live.info`, or `false` if the agent has not sent `configOptions` for it yet.
async fn restore_category_option(store: &Store, id: &str, live: &Live, sid: &str, category: Category, saved: Option<&str>) -> bool {
    let opt = {
        let info = live.info.lock().unwrap();
        info.option(category).map(|o| (o.id.clone(), o.current.clone(), o.choices.clone()))
    };
    let Some((opt_id, current, choices)) = opt else {
        return false;
    };
    if let Some(want) = saved {
        if current.as_deref() != Some(want)
            // A model may be one typed in by hand that the list does not name: the agent decides
            && (category == Category::Model || choices.is_empty() || choices.iter().any(|c| c.value == want))
            && let Ok(opts) = live.client.set_config_option(sid, &opt_id, want).await
        {
            live.info.lock().unwrap().set_config(&opts);
        }
    } else if let Some(cur) = current {
        match category {
            Category::Model => {
                let _ = store.set_session_model(id, Some(&cur));
            }
            Category::ThoughtLevel => {
                let _ = store.set_session_effort(id, Some(&cur));
            }
            _ => {}
        }
    }
    true
}

/// Apply the session's saved model and effort right after session/new, session/load, or session/fork,
/// before emitting EngineEvent::Info. Model is applied first because changing models can change available effort choices.
pub(crate) async fn restore_saved_config(inner: &Inner, id: &str, live: &Live, sid: &str) {
    let Ok(saved) = inner.store.get_session(id) else {
        return;
    };
    if !restore_category_option(&inner.store, id, live, sid, Category::Model, saved.model.as_deref()).await && saved.model.is_some() {
        live.pending_restore.lock().unwrap().0 = saved.model;
    }
    if !restore_category_option(&inner.store, id, live, sid, Category::ThoughtLevel, saved.effort.as_deref()).await && saved.effort.is_some() {
        live.pending_restore.lock().unwrap().1 = saved.effort;
    }
}

/// Apply any deferred model/effort restoration when an agent sends configOptions asynchronously after launch.
pub(crate) async fn apply_pending_restore(inner: &Inner, id: &str, live: &Live) {
    let (pending_model, pending_effort) = {
        let info = live.info.lock().unwrap();
        let mut pending = live.pending_restore.lock().unwrap();
        let m = if info.option(Category::Model).is_some() { pending.0.take() } else { None };
        let e = if info.option(Category::ThoughtLevel).is_some() { pending.1.take() } else { None };
        (m, e)
    };
    if pending_model.is_none() && pending_effort.is_none() {
        return;
    }
    let sid = live.sid();
    if let Some(m) = pending_model {
        restore_category_option(&inner.store, id, live, &sid, Category::Model, Some(&m)).await;
    }
    if let Some(e) = pending_effort {
        restore_category_option(&inner.store, id, live, &sid, Category::ThoughtLevel, Some(&e)).await;
    }
}

/// Persist the session's current model and effort to SQLite (skipping any category still awaiting deferred restore).
pub(crate) fn sync_session_config(store: &Store, id: &str, live: &Live) {
    let (model, effort) = {
        let info = live.info.lock().unwrap();
        let pending = live.pending_restore.lock().unwrap();
        let m = if pending.0.is_none() { info.option(Category::Model).and_then(|o| o.current.clone()) } else { None };
        let e = if pending.1.is_none() { info.option(Category::ThoughtLevel).and_then(|o| o.current.clone()) } else { None };
        (m, e)
    };
    if let Some(m) = model {
        let _ = store.set_session_model(id, Some(&m));
    }
    if let Some(e) = effort {
        let _ = store.set_session_effort(id, Some(&e));
    }
}

#[cfg(test)]
mod delegate_meta_tests {
    use super::*;

    #[test]
    fn delegate_meta_takes_the_subagent_tools_away_and_points_to_delegate() {
        let meta = delegate_meta();
        assert_eq!(meta["claudeCode"]["options"]["disallowedTools"], serde_json::json!(["Agent", "Task"]));
        assert!(meta["systemPrompt"]["append"].as_str().unwrap().contains("delegate"));
    }
}
