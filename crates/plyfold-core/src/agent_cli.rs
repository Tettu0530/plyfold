//! Open a session's conversation in its agent's own CLI (Claude Code, Codex), in the session's folder and with its
//! profile's environment, so the person sees the CLI itself.

use std::path::PathBuf;

use plyfold_store::SessionStatus;
use serde::Serialize;

use crate::{CoreError, Engine};

/// How to start the CLI on the conversation
#[derive(Debug, Clone, Serialize)]
pub struct AgentCli {
    pub program: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    #[serde(skip)]
    pub env_set: Vec<(String, String)>,
    #[serde(skip)]
    pub env_remove: Vec<String>,
    /// Opened as a copy, because the session is in a turn: what is typed in the CLI goes to a new conversation, so the
    /// session's own one is never written by two programs at once
    pub forked: bool,
}

/// The CLI command for an agent, when Plyfold knows how to resume its conversations
pub fn cli_command(agent: &str, conversation: &str, busy: bool) -> Option<(String, Vec<String>)> {
    let id = conversation.to_string();
    match agent {
        "claude" => {
            let mut args = vec!["--resume".to_string(), id];
            if busy {
                args.push("--fork-session".into());
            }
            Some(("claude".into(), args))
        }
        "codex" => Some(("codex".into(), vec![if busy { "fork" } else { "resume" }.into(), id])),
        _ => None,
    }
}

fn busy(status: SessionStatus) -> bool {
    matches!(status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled)
}

impl Engine {
    /// How to open `session`'s conversation in its agent's CLI
    pub async fn agent_cli(&self, session: &str) -> Result<AgentCli, CoreError> {
        let inner = &self.inner;
        let record = inner.store.get_session(session)?;
        let unsupported = || {
            CoreError::Provision(plyfold_i18n::tr!(
                "このセッションのエージェントは CLI で開けません（Claude Code と Codex のみ）",
                "This session's agent cannot be opened in its CLI (Claude Code and Codex only)",
                "此会话的代理无法在 CLI 中打开（仅支持 Claude Code 和 Codex）",
                "El agente de esta sesión no se puede abrir en su CLI (solo Claude Code y Codex)",
                "O agente desta sessão não pode ser aberto na CLI (somente Claude Code e Codex)",
                "L'agent de cette session ne peut pas être ouvert dans sa CLI (Claude Code et Codex uniquement)",
                "이 세션의 에이전트는 CLI로 열 수 없습니다 (Claude Code와 Codex만 가능)",
                "Агент этого сеанса нельзя открыть в CLI (только Claude Code и Codex)"
            ))
        };
        let conversation = record.acp_session_id.clone().ok_or_else(|| {
            CoreError::Provision(plyfold_i18n::tr!(
                "このセッションはまだ会話が始まっていません",
                "This session has no conversation yet",
                "此会话尚未开始对话",
                "Esta sesión aún no tiene conversación",
                "Esta sessão ainda não tem conversa",
                "Cette session n'a pas encore de conversation",
                "이 세션에는 아직 대화가 없습니다",
                "В этом сеансе ещё нет разговора"
            ))
        })?;
        let cfg = inner.config.read().unwrap().clone();
        let cwd = PathBuf::from(record.worktree_path.clone().or(record.repo_path.clone()).unwrap_or_else(|| inner.state_dir.display().to_string()));
        let (state_dir, secrets, profile, dir) = (inner.state_dir.clone(), inner.secrets.clone(), record.profile.clone(), cwd.clone());
        let resolved = tokio::task::spawn_blocking(move || cfg.resolve(&profile, &state_dir, &dir, secrets.as_ref()))
            .await
            .map_err(|e| CoreError::Provision(e.to_string()))??;
        let forked = busy(record.status);
        let (program, args) = cli_command(&resolved.agent, &conversation, forked).ok_or_else(unsupported)?;
        Ok(AgentCli { program, args, cwd, env_set: resolved.spawn.env_set, env_remove: resolved.spawn.env_remove, forked })
    }
}

#[cfg(test)]
mod tests {
    use super::cli_command;

    #[test]
    fn a_busy_conversation_opens_as_a_copy() {
        assert_eq!(cli_command("claude", "abc", false), Some(("claude".into(), vec!["--resume".into(), "abc".into()])));
        assert_eq!(cli_command("claude", "abc", true).unwrap().1, ["--resume", "abc", "--fork-session"]);
        assert_eq!(cli_command("codex", "abc", false).unwrap().1, ["resume", "abc"]);
        assert_eq!(cli_command("codex", "abc", true).unwrap().1, ["fork", "abc"]);
        assert_eq!(cli_command("opencode", "abc", false), None);
    }
}
