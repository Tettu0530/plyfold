//! Forks of a session's conversation: a new session that carries it on, and a side chat beside it

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use plyfold_store::{NewSession, SessionRecord, SessionStatus};

use crate::launch::Resume;
use crate::{Category, CoreError, Engine, EngineEvent, workspace_in_use};

impl Engine {
    /// A new session with the source conversation.
    /// `new_worktree` gives it its own worktree (uncommitted files stay in the source).
    /// The same workspace is refused while any agent is running there, so two agents never edit one directory.
    pub async fn fork_session(&self, id: &str, new_worktree: bool) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let src = inner.store.get_session(id)?;
        let acp = src.acp_session_id.clone().ok_or_else(|| CoreError::NoConversation(id.into()))?;
        if src.status == SessionStatus::Starting {
            return Err(CoreError::Busy(id.into()));
        }
        if self.is_running(id) {
            let live = inner.live(id)?;
            if live.in_turn.load(Ordering::SeqCst) {
                return Err(CoreError::Busy(id.into()));
            }
        }
        let repo = src.repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        self.check_repo_async(Path::new(&repo)).await?;
        if !new_worktree {
            let dir = src.worktree_path.clone().unwrap_or_else(|| repo.clone());
            if workspace_in_use(inner, &dir) {
                return Err(CoreError::SharedWorkspace(id.into()));
            }
        }
        let t = src.title.clone();
        let title = plyfold_i18n::tr!(
            "「{t}」の分岐",
            "Fork of {t}",
            "「{t}」的分叉",
            "Bifurcación de {t}",
            "Bifurcação de {t}",
            "Bifurcation de {t}",
            "{t}의 복제본",
            "Реплика {t}:"
        );
        let rec = inner.store.create_session(NewSession {
            title,
            profile: src.profile.clone(),
            agent: src.agent.clone(),
            model: src.model.clone(),
            effort: src.effort.clone(),
            ..Default::default()
        })?;
        inner.store.copy_transcript(id, &rec.id)?;

        let cwd = if new_worktree {
            let at = src.worktree_path.as_deref().unwrap_or(repo.as_str());
            let base = plyfold_worktree::head(Path::new(at)).or(src.base_ref.clone());
            match inner.worktrees.create(Path::new(&repo), &rec.id, base.as_deref()) {
                Ok(wt) => {
                    inner.store.set_workspace(
                        &rec.id,
                        Some(&wt.repo.display().to_string()),
                        Some(&wt.path.display().to_string()),
                        Some(&wt.branch),
                        Some(&wt.base),
                    )?;
                    inner.store.set_base_branch(&rec.id, src.base_branch.as_deref())?;
                    wt.path
                }
                Err(e) => {
                    inner.workspace_failed(&rec.id, &e);
                    inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
                    return Err(e.into());
                }
            }
        } else {
            let cwd = src.worktree_path.clone().unwrap_or_else(|| repo.clone());
            inner.store.set_workspace(&rec.id, Some(&repo), src.worktree_path.as_deref(), src.branch.as_deref(), src.base_ref.as_deref())?;
            inner.store.set_base_branch(&rec.id, src.base_branch.as_deref())?;
            PathBuf::from(cwd)
        };
        inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
        self.launch(&rec.id, &src.profile, &cwd, Resume::Fork(acp)).await?;
        let note = if new_worktree {
            plyfold_i18n::tr!(
                "新しい worktree で分岐しました（未コミットの変更は含みません）",
                "Forked into a new worktree (uncommitted changes are not included)",
                "已在新 worktree 中分叉（不含未提交的更改）",
                "Bifurcado en un nuevo worktree (los cambios sin confirmar no están incluidos)",
                "Bifurcado em um novo worktree (alterações não confirmadas não estão incluídas)",
                "Bifurqué dans un nouveau worktree (les modifications non validées ne sont pas incluses)",
                "새로운 worktree로 분기됨 (커밍아웃된 변경사항은 포함되지 않음)",
                "Работа в новом worktree (не включены незавершенные изменения)"
            )
        } else {
            plyfold_i18n::tr!(
                "同じ作業場所で分岐しました",
                "Forked in this workspace",
                "已在同一工作区中分叉",
                "Bifurcado en este espacio de trabajo",
                "Bifurcado neste espaço de trabalho",
                "Bifurqué dans cet espace de travail",
                "이 작업 공간에서는 분기되었습니다",
                "В этой рабочей области происходит деление на несколько ветвей"
            )
        };
        inner.notice(&rec.id, note);
        Ok(inner.store.get_session(&rec.id)?)
    }

    /// Open a side chat on a session: a read-only fork in the same workspace, for questions that should not enter the
    /// main conversation. Allowed while the main session is working (the fork starts from what the agent has saved so
    /// far). Its workspace edits are declined, and a read-only mode is chosen when the agent has one
    pub async fn open_side_chat(&self, id: &str) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let src = inner.store.get_session(id)?;
        if src.side_of.is_some() {
            return Err(CoreError::NoConversation(id.into()));
        }
        let acp = src.acp_session_id.clone().ok_or_else(|| CoreError::NoConversation(id.into()))?;
        if src.status == SessionStatus::Starting {
            return Err(CoreError::Busy(id.into()));
        }
        let repo = src.repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        let cwd = src.worktree_path.clone().unwrap_or_else(|| repo.clone());
        let title = plyfold_i18n::tr!("サイドチャット", "Side chat", "侧边对话", "Chat lateral", "Chat lateral", "Chat latéral", "사이드 채팅", "Боковой чат");
        let rec = inner.store.create_session(NewSession {
            title,
            profile: src.profile.clone(),
            agent: src.agent.clone(),
            repo_path: Some(repo),
            worktree_path: src.worktree_path.clone(),
            branch: src.branch.clone(),
            base_ref: src.base_ref.clone(),
            side_of: Some(id.to_string()),
            chat: src.chat,
            review: false,
            model: src.model.clone(),
            effort: src.effort.clone(),
            delegate_of: None,
            base_branch: src.base_branch.clone(),
        })?;
        inner.emit(EngineEvent::SessionCreated { session: rec.clone() });
        if let Err(e) = self.launch(&rec.id, &src.profile, Path::new(&cwd), Resume::Fork(acp)).await {
            let _ = self.close_side_chat(&rec.id).await;
            return Err(e);
        }
        // Ask the agent itself not to edit too, where it has such a mode (see side_mode: Claude Code keeps its default
        // without the edit tools, Codex: read-only, OpenCode: plan)
        if let Some(mode) = self.side_mode(&rec.id) {
            let _ = self.set_category(&rec.id, Category::Mode, &mode).await;
        }
        Ok(inner.store.get_session(&rec.id)?)
    }

    /// Close a side chat: stop its agent and delete it. Its agent-side conversation is remembered so it is not offered
    /// as a CLI conversation to open
    pub async fn close_side_chat(&self, id: &str) -> Result<(), CoreError> {
        let rec = self.inner.store.get_session(id)?;
        if rec.side_of.is_none() {
            return Err(CoreError::NoConversation(id.into()));
        }
        self.close_session(id).await?;
        if let Some(acp) = &rec.acp_session_id {
            self.inner.store.dismiss_conversation(acp)?;
        }
        self.forget_session(id);
        if rec.chat && rec.review {
            let _ = std::fs::remove_dir_all(self.inner.chat_dir(id));
        }
        self.inner.store.delete_session(id)?;
        Ok(())
    }
}
