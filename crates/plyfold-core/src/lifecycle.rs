//! A session after its work: stopping its agent, suspending it while idle, the trash, and deleting it for good

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use plyfold_store::{SessionRecord, SessionStatus};
use plyfold_worktree::KeptBranch;
use serde::Serialize;

use crate::git::{sessions_sharing_worktree, worktree_of};
use crate::launch::stop_agent;
use crate::live::Live;
use crate::subagents::SubagentEntry;
use crate::{CoreError, Engine, EngineEvent, SubagentState};

/// What emptying the trash did
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct EmptiedTrash {
    pub deleted: Vec<String>,
    /// Branches left in place because they hold commits found nowhere else
    pub kept: Vec<KeptBranch>,
}

/// A session's branch and the commits on it that are not merged
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct UnmergedBranch {
    pub id: String,
    #[serde(flatten)]
    pub branch: KeptBranch,
}

/// How often idle sessions are checked for suspension
const SUSPEND_SWEEP: Duration = Duration::from_secs(30);
/// How often a running app asks SQLite to refresh its planner statistics
const OPTIMIZE_EVERY: Duration = Duration::from_secs(4 * 3600);

impl Engine {
    /// Stop the agent (the record and worktree are kept)
    pub async fn close_session(&self, id: &str) -> Result<(), CoreError> {
        // A stopped session does not start again by itself
        self.drop_resume(id);
        let live = self.inner.live.lock().unwrap().remove(id);
        if let Some(live) = live {
            stop_agent(&self.inner, id, &live).await;
        }
        self.inner.set_status(id, SessionStatus::Closed);
        Ok(())
    }

    /// Suspend sessions left idle this long, freeing their agents (None: never). See suspend_idle_sessions
    pub fn set_suspend_after(&self, after: Option<Duration>) {
        self.inner.suspend_after_ms.store(after.map_or(0, |d| d.as_millis() as u64), Ordering::SeqCst);
    }

    /// Every half minute, stop the agent of each session idle for longer than set_suspend_after allows. The
    /// session shows as idle (Suspended) and its next prompt reopens it with session/load. Runs until the runtime ends
    pub async fn suspend_idle_sessions(self) {
        loop {
            tokio::time::sleep(SUSPEND_SWEEP).await;
            self.suspend_idle_now();
        }
    }

    /// Every few hours, let SQLite refresh the statistics its query planner uses. Runs until the runtime ends
    pub async fn optimize_store(self) {
        loop {
            tokio::time::sleep(OPTIMIZE_EVERY).await;
            let engine = self.clone();
            if let Ok(Err(e)) = tokio::task::spawn_blocking(move || engine.inner.store.optimize()).await {
                tracing::warn!("PRAGMA optimize: {e}");
            }
        }
    }

    /// One sweep of suspend_idle_sessions; returns the sessions it began to suspend
    pub fn suspend_idle_now(&self) -> Vec<String> {
        let after = Duration::from_millis(self.inner.suspend_after_ms.load(Ordering::SeqCst));
        if after.is_zero() {
            return Vec::new();
        }
        let live: Vec<(String, Arc<Live>)> = self.inner.live.lock().unwrap().iter().map(|(id, l)| (id.clone(), l.clone())).collect();
        let mut out = Vec::new();
        for (id, live) in live {
            if self.suspendable(&id, &live, after) {
                let engine = self.clone();
                out.push(id.clone());
                tokio::spawn(async move { engine.suspend(&id, &live).await });
            }
        }
        out
    }

    /// Nothing would be lost by stopping the agent now: no turn, question or background work, and session/load
    /// can bring the conversation back
    fn suspendable(&self, id: &str, live: &Live, after: Duration) -> bool {
        let inner = &self.inner;
        if live.in_turn.load(Ordering::SeqCst) || live.closing.load(Ordering::SeqCst) || live.stalled.load(Ordering::SeqCst) {
            return false;
        }
        if live.last_activity.lock().unwrap().elapsed() < after || !live.client.supports_load_session() {
            return false;
        }
        if !live.permissions.lock().unwrap().is_empty() || !live.forms.lock().unwrap().is_empty() || !live.tasks.lock().unwrap().is_empty() {
            return false;
        }
        let subagent_busy = |e: &SubagentEntry| {
            !e.active_tasks.is_empty() || matches!(e.info.state, SubagentState::Running | SubagentState::Waiting | SubagentState::RequiresAction)
        };
        if live.subagents.lock().unwrap().values().any(subagent_busy) {
            return false;
        }
        if inner.resumes.lock().unwrap().contains_key(id) || inner.starting_turns.lock().unwrap().contains(id) {
            return false;
        }
        let Ok(rec) = inner.store.get_session(id) else { return false };
        if rec.status != SessionStatus::Idle || rec.acp_session_id.is_none() {
            return false;
        }
        // Sessions it delegated to and workflows it started report back to it (indexed lookups: this runs every
        // half minute for each idle session)
        let Ok(child_busy) = inner.store.has_busy_delegate(id) else { return false };
        let workflow_busy = inner.store.has_unfinished_workflow(id).unwrap_or(true);
        !child_busy && !workflow_busy
    }

    /// Stop the agent of an idle session, leaving it Suspended. Nothing starts on it meanwhile
    async fn suspend(&self, id: &str, live: &Arc<Live>) {
        let Ok(_turn) = self.reserve_turn_start(id) else { return };
        {
            let mut map = self.inner.live.lock().unwrap();
            // Still the same agent, and still not in a turn
            if !map.get(id).is_some_and(|current| Arc::ptr_eq(current, live)) || live.in_turn.load(Ordering::SeqCst) {
                return;
            }
            map.remove(id);
        }
        stop_agent(&self.inner, id, live).await;
        self.inner.set_status(id, SessionStatus::Suspended);
    }

    /// Reopen a suspended session before something needs its agent
    pub(crate) async fn wake(&self, id: &str) -> Result<(), CoreError> {
        if !self.is_running(id) && self.inner.store.get_session(id)?.status == SessionStatus::Suspended {
            self.reopen_session(id).await?;
        }
        Ok(())
    }

    /// Move to the trash: the agent stops and the session leaves the list, but its record, conversation and worktree
    /// stay, so restore_session puts it back as it was
    pub async fn trash_session(&self, id: &str) -> Result<SessionRecord, CoreError> {
        for side in self.inner.store.list_sessions()?.into_iter().filter(|s| s.side_of.as_deref() == Some(id)) {
            if side.review && !side.chat {
                self.close_side_chat(&side.id).await?;
            } else {
                self.close_session(&side.id).await?;
            }
        }
        self.close_session(id).await?;
        self.inner.store.set_trashed(id, Some(plyfold_store::now_ms()))?;
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    /// Tie sessions started from one prompt into a comparison (None takes a session out of it)
    pub fn set_run_group(&self, id: &str, group: Option<&str>) -> Result<SessionRecord, CoreError> {
        self.inner.store.set_run_group(id, group)?;
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    /// Pin a session to the sidebar's top (`pinned` true) or unpin it, and set its place in the manual order
    pub fn arrange_session(&self, id: &str, pinned: bool, sort_rank: Option<f64>) -> Result<SessionRecord, CoreError> {
        let current = self.inner.store.get_session(id)?;
        // Keep the time of an existing pin, so the order between pins that share no rank stays what it was
        let pinned_at = pinned.then(|| current.pinned_at.unwrap_or_else(plyfold_store::now_ms));
        self.inner.store.set_arrangement(id, pinned_at, sort_rank)?;
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    /// Take a session out of the trash (it stays stopped until it is opened)
    pub fn restore_session(&self, id: &str) -> Result<SessionRecord, CoreError> {
        self.inner.store.set_trashed(id, None)?;
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    /// Delete every session in the trash for good (with `remove_worktree`, their worktrees and branches too).
    /// Returns the ids deleted and the branches kept because they hold unmerged commits
    pub async fn empty_trash(&self, remove_worktree: bool) -> Result<EmptiedTrash, CoreError> {
        let trashed: Vec<String> = self.inner.store.list_sessions()?.into_iter().filter(|s| s.trashed_at.is_some()).map(|s| s.id).collect();
        let mut kept = Vec::new();
        for id in &trashed {
            kept.extend(self.delete_session(id, remove_worktree).await?);
        }
        Ok(EmptiedTrash { deleted: trashed, kept })
    }

    /// For each session that has a worktree, the commits its branch holds that "delete worktree and branch" would keep
    /// it for (see `delete_session`). Sessions whose count cannot be made are left out
    pub fn unmerged_commits(&self, ids: &[String]) -> Result<Vec<UnmergedBranch>, CoreError> {
        let mut out = Vec::new();
        for id in ids {
            let rec = self.inner.store.get_session(id)?;
            if let Some(branch) = worktree_of(&rec).and_then(|wt| plyfold_worktree::unmerged_commits(&wt)) {
                out.push(UnmergedBranch { id: id.clone(), branch });
            }
        }
        Ok(out)
    }

    /// Delete the session and its record. With `remove_worktree`, also delete the worktree and its branch, unless
    /// another session still uses that worktree: then only the record goes, and the others are told it was kept. A branch
    /// with commits that are not merged anywhere is kept too (`git branch -d`) and returned, so the work is not lost
    pub async fn delete_session(&self, id: &str, remove_worktree: bool) -> Result<Option<KeptBranch>, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        for side in self.inner.store.list_sessions()?.into_iter().filter(|s| s.side_of.as_deref() == Some(id)) {
            self.close_side_chat(&side.id).await?;
        }
        self.close_session(id).await?;
        let mut kept = None;
        if remove_worktree && let Some(wt) = worktree_of(&rec) {
            let others = rec.worktree_path.as_deref().map(|path| sessions_sharing_worktree(&self.inner, id, path)).transpose()?.unwrap_or_default();
            if others.is_empty() {
                // git worktree remove, branch deletion and the folder walk: off the async workers
                let engine = self.clone();
                kept = tokio::task::spawn_blocking(move || engine.inner.worktrees.remove(&wt, true)).await.map_err(std::io::Error::other)??;
            } else {
                let note = plyfold_i18n::tr!(
                    "同じ worktree のセッションを消しました。このセッションが使っているので、worktree とブランチは保持しています",
                    "A session that shared this worktree was deleted. The worktree and branch were kept, because this session still uses them",
                    "已删除一个共用此 worktree 的会话。此会话仍在使用，因此保留了 worktree 和分支",
                    "Se eliminó una sesión que compartía este worktree. El worktree y la rama se conservaron porque esta sesión aún los usa",
                    "Uma sessão que compartilhava este worktree foi excluída. O worktree e a branch foram mantidos porque esta sessão ainda os usa",
                    "Une session qui partageait ce worktree a été supprimée. Le worktree et la branche ont été conservés car cette session les utilise encore",
                    "이 worktree를 공유했던 세션이 삭제되었습니다. worktree와 branch은 그대로 유지되었습니다. 왜냐하면 이 세션은 여전히 이를 사용하고 있기 때문입니다.",
                    "Сессия, на которой использовался этот worktree, была удалена. Однако worktree и ветка сохранились, так как эта сессия до сих пор использует их."
                );
                for other in &others {
                    self.inner.notice(other, note.clone());
                }
            }
        }
        // The trees kept for its per-turn changes
        if let Some(dir) = rec.repo_path.as_deref().or(rec.worktree_path.as_deref()).filter(|_| !rec.chat) {
            let dir = PathBuf::from(dir);
            let id = id.to_string();
            let _ = tokio::task::spawn_blocking(move || plyfold_worktree::turns::forget(&dir, &id)).await;
        }
        // A conversation's folder is Plyfold's own; it goes with the session
        if rec.chat {
            let dir = self.inner.chat_dir(id);
            let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(dir)).await;
        }
        // Long prompts Plyfold wrote under its state directory (see prompt_file): this session's, and those of the
        // workflows it asked for, whose records go with it
        let workflows = self.inner.store.workflows_of(id).unwrap_or_default();
        let (state_dir, session) = (self.inner.state_dir.clone(), id.to_string());
        let _ = tokio::task::spawn_blocking(move || {
            crate::prompt_file::forget(&state_dir, &session);
            for workflow in workflows {
                crate::prompt_file::forget_workflow(&state_dir, &workflow.id);
                for agent in workflow.agents.iter().filter(|a| !a.queued()) {
                    crate::prompt_file::forget(&state_dir, &agent.session);
                }
            }
        })
        .await;
        self.forget_session(id);
        self.inner.store.delete_session(id)?;
        Ok(kept)
    }

    /// Drop what the engine keeps in memory for a session that is being deleted (its agent is already stopped)
    pub(crate) fn forget_session(&self, id: &str) {
        let inner = &self.inner;
        inner.approval_modes.lock().unwrap().remove(id);
        inner.reviews.lock().unwrap().remove(id);
        inner.tool_tallies.lock().unwrap().remove(id);
        inner.answers.lock().unwrap().remove(id);
        inner.workflow_access.lock().unwrap().remove(id);
        inner.hook_prompts.lock().unwrap().remove(id);
        if let Some(mailbox) = inner.mailbox.read().unwrap().as_ref() {
            mailbox.forget(id, None);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::live::Policy;
    use crate::review::ReviewState;
    use crate::{ApprovalMode, EngineOptions};

    fn session(engine: &Engine, title: &str) -> SessionRecord {
        engine
            .inner
            .store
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
    }

    #[tokio::test]
    async fn deleting_a_session_drops_what_the_engine_kept_for_it() {
        let dir = std::env::temp_dir().join(format!("plyfold-cleanup-{}", std::process::id()));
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
        engine.enable_session_mailbox(PathBuf::from("plyfold")).await.unwrap();
        let (gone, kept) = (session(&engine, "gone"), session(&engine, "kept"));
        for id in [&gone.id, &kept.id] {
            let inner = &engine.inner;
            inner.approval_modes.lock().unwrap().insert(id.clone(), ApprovalMode::Auto);
            inner.reviews.lock().unwrap().insert(id.clone(), ReviewState::default());
            inner.tool_tallies.lock().unwrap().insert(id.clone(), Default::default());
            assert!(inner.mailbox.read().unwrap().as_ref().unwrap().server(id, Policy::Coding).is_some());
        }

        engine.delete_session(&gone.id, false).await.unwrap();

        let inner = &engine.inner;
        let mailbox = inner.mailbox.read().unwrap();
        let mailbox = mailbox.as_ref().unwrap();
        assert!(!inner.approval_modes.lock().unwrap().contains_key(&gone.id));
        assert!(!inner.reviews.lock().unwrap().contains_key(&gone.id));
        assert!(!inner.tool_tallies.lock().unwrap().contains_key(&gone.id));
        assert!(!mailbox.knows(&gone.id));
        // Other sessions keep theirs
        assert!(inner.approval_modes.lock().unwrap().contains_key(&kept.id));
        assert!(inner.reviews.lock().unwrap().contains_key(&kept.id));
        assert!(inner.tool_tallies.lock().unwrap().contains_key(&kept.id));
        assert!(mailbox.knows(&kept.id));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn deleting_a_session_removes_its_prompt_files_and_its_workflows() {
        use crate::prompt_file::{empty_folder, state_prompts};
        let dir = std::env::temp_dir().join(format!("plyfold-prompt-cleanup-{}", std::process::id()));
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
        let (parent, child, kept) = (session(&engine, "parent"), session(&engine, "child"), session(&engine, "kept"));
        let mut workflow: plyfold_store::WorkflowRecord = serde_json::from_value(serde_json::json!({
            "id": "w1", "session_id": parent.id, "title": "t", "script": "", "inputs": null, "concurrency": 1, "status": "done",
            "log": [], "agents": [], "created_at": 0,
        }))
        .unwrap();
        workflow.agents.push(serde_json::from_value(serde_json::json!({ "session": child.id })).unwrap());
        engine.inner.store.insert_workflow(&workflow).unwrap();
        let files = [
            state_prompts(&dir, &parent.id).join("1.md"),
            state_prompts(&dir, &child.id).join("1.md"),
            empty_folder(&dir, "w1").join(".plyfold/prompts/1.md"),
            state_prompts(&dir, &kept.id).join("1.md"),
        ];
        for file in &files {
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, "prompt").unwrap();
        }

        // The workflow's record goes with the session that asked for it, and its sessions' prompt files with it
        engine.delete_session(&parent.id, false).await.unwrap();
        assert!(!files[0].exists() && !files[1].exists() && !files[2].exists());
        assert!(files[3].exists(), "another session keeps its files");
        engine.delete_session(&kept.id, false).await.unwrap();
        assert!(!files[3].exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
