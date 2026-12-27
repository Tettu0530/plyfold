//! Conversations an agent's CLI already has: listing them, and opening one in Plyfold

use std::collections::HashSet;
use std::path::Path;
use std::sync::Arc;

use plyfold_acp::{AcpClient, AcpError, AgentMessage};
use plyfold_store::{NewSession, SessionRecord};
use serde::Serialize;

use crate::launch::Resume;
use crate::{CoreError, Engine, EngineEvent};

/// A conversation the CLI already has, and Plyfold does not
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CliSession {
    pub acp_session_id: String,
    pub title: Option<String>,
    pub updated_at: Option<String>,
}

impl Engine {
    /// Conversations this CLI already has in `repo`, excluding ones Plyfold already recorded.
    /// The agent process used for the list is stopped before this returns.
    pub async fn list_cli_sessions(&self, profile: &str, repo: &Path) -> Result<Vec<CliSession>, CoreError> {
        // The agent reads the repository with git as soon as it starts
        self.check_repo_async(repo).await?;
        let dir = plyfold_worktree::repo_root(repo).unwrap_or_else(|_| repo.to_path_buf());
        let inner = &self.inner;
        let cfg = inner.config.read().unwrap().clone();
        let profile_owned = profile.to_string();
        let state_dir = inner.state_dir.clone();
        let dir_clone = dir.clone();
        let secrets = inner.secrets.clone();
        let resolved = tokio::task::spawn_blocking(move || cfg.resolve(&profile_owned, &state_dir, &dir_clone, secrets.as_ref()))
            .await
            .map_err(|e| CoreError::Provision(e.to_string()))??;
        let (client, mut rx) = AcpClient::connect(&resolved.spawn, None).await?;
        let client = Arc::new(client);
        let reader = {
            let client = client.clone();
            tokio::spawn(async move {
                while let Some(msg) = rx.recv().await {
                    match msg {
                        AgentMessage::PermissionRequest { request_id, .. } => {
                            let _ = client.respond_permission(request_id, None).await;
                        }
                        AgentMessage::OtherRequest { request_id, .. } => {
                            let _ = client.respond_unsupported(request_id).await;
                        }
                        AgentMessage::Closed => break,
                        AgentMessage::Update { .. } | AgentMessage::OtherNotification { .. } => {}
                    }
                }
            })
        };
        let listed = async {
            if !client.supports_list() {
                return Err(CoreError::ListUnsupported);
            }
            let mut known: HashSet<String> = inner.store.list_sessions()?.into_iter().filter_map(|s| s.acp_session_id).collect();
            known.extend(inner.store.dismissed_conversations()?);
            let mut sessions = Vec::new();
            for info in client.list_sessions(&dir).await? {
                let acp_session_id = info.session_id.0.to_string();
                if acp_session_id.is_empty() || known.contains(&acp_session_id) {
                    continue;
                }
                let title = info.title.filter(|t| !t.trim().is_empty());
                sessions.push(CliSession { acp_session_id, title, updated_at: info.updated_at });
            }
            sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.title.cmp(&b.title)));
            Ok(sessions)
        }
        .await;
        reader.abort();
        client.shutdown().await;
        match listed {
            Err(CoreError::Acp(AcpError::Rpc { code: AcpError::METHOD_NOT_FOUND, .. })) => Err(CoreError::ListUnsupported),
            other => other,
        }
    }

    /// Open a conversation the CLI already has, in a new worktree. Uncommitted files stay in `repo`.
    /// With `worktree`, the conversation continues in a worktree of its own; without it, or when `repo` is not a git
    /// repository, in the folder itself
    pub async fn adopt_session(&self, profile: &str, repo: &Path, acp_session_id: &str, title: &str, worktree: bool) -> Result<SessionRecord, CoreError> {
        self.adopt_session_with_created(profile, repo, acp_session_id, title, worktree, |_| {}).await
    }

    /// `created` is called as soon as the session's record exists, before its folder is prepared and the agent loads
    /// the conversation, so a caller can show the session while that happens
    pub async fn adopt_session_with_created(
        &self,
        profile: &str,
        repo: &Path,
        acp_session_id: &str,
        title: &str,
        worktree: bool,
        created: impl FnOnce(&SessionRecord) + Send,
    ) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        if acp_session_id.is_empty() {
            return Err(CoreError::NoConversation(String::new()));
        }
        if inner.store.list_sessions()?.iter().any(|s| s.acp_session_id.as_deref() == Some(acp_session_id)) {
            return Err(CoreError::AlreadyInPlyfold);
        }
        self.admit_repo_async(repo).await?;
        let agent = inner.agent_of(profile);
        let title = if title.trim().is_empty() {
            plyfold_i18n::tr!("（無題）", "(untitled)", "（无标题）", "(sin título)", "(sem título)", "(sans titre)", "(제목 없음)", "(Беззапятнанный)")
        } else {
            title.to_string()
        };
        let rec = inner.store.create_session(NewSession { title, profile: profile.to_string(), agent, ..Default::default() })?;
        inner.emit(EngineEvent::SessionCreated { session: rec.clone() });
        created(&rec);
        let in_git = plyfold_worktree::repo_root(repo).is_ok();
        let prepared = if worktree && in_git {
            inner.worktrees.create(repo, &rec.id, None).map_err(CoreError::from)
        } else {
            inner.store.set_workspace(&rec.id, Some(&repo.display().to_string()), None, None, None)?;
            inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(&rec.id)? });
            self.launch(&rec.id, profile, repo, Resume::Load { session_id: acp_session_id.to_string(), adopted: true }).await?;
            return Ok(inner.store.get_session(&rec.id)?);
        };
        let cwd = match prepared {
            Ok(wt) => {
                inner.store.set_workspace(
                    &rec.id,
                    Some(&wt.repo.display().to_string()),
                    Some(&wt.path.display().to_string()),
                    Some(&wt.branch),
                    Some(&wt.base),
                )?;
                wt.path
            }
            Err(e) => {
                inner.workspace_failed(&rec.id, &e);
                return Err(e);
            }
        };
        inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(&rec.id)? });
        self.launch(&rec.id, profile, &cwd, Resume::Load { session_id: acp_session_id.to_string(), adopted: true }).await?;
        Ok(inner.store.get_session(&rec.id)?)
    }
}
