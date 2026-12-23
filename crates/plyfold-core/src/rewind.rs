//! Rewinding a session to one of its messages. ACP cannot take turns out of an agent's history, so a rewind is a new
//! session that carries on from that point: its first prompt carries a summary of the conversation before the message,
//! and with `files` its new worktree holds the folder as it was before that turn. The source session is left as it is

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use plyfold_store::{NewSession, SessionRecord, SessionStatus};
use serde::Deserialize;

use crate::launch::Resume;
use crate::{CoreError, Engine, EngineEvent, workspace_in_use};

/// Marks the context block in a rewound session's first prompt, so the transcript and the handover leave it out
pub const REWIND_CONTEXT_TAG: &str = "plyfold-rewind-context";
/// The longest summary carried (the oldest turns are dropped first)
const REWIND_CONTEXT_MAX: usize = 60_000;
/// The longest message or answer kept in the summary
const REWIND_PART_MAX: usize = 4_000;

/// One exchange before the message rewound to: what the person sent and the agent's last answer to it
#[derive(Debug, Clone, Default, Deserialize)]
pub struct RewindTurn {
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub agent: String,
}

impl Engine {
    /// A new session that continues `id`'s conversation from one of its messages. `turns` are the exchanges before
    /// that message. With `files`, the new session gets a worktree reset to `tree` (the folder before that turn; the
    /// folder as it is now when None, since no turn changed it since). Without, a worktree session's new worktree holds
    /// the folder as it is now, and a session working in a folder directly shares it
    pub async fn rewind_session(&self, id: &str, turns: &[RewindTurn], tree: Option<&str>, files: bool) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let src = inner.store.get_session(id)?;
        if src.side_of.is_some() || src.review {
            return Err(CoreError::NoConversation(id.into()));
        }
        if src.status == SessionStatus::Starting || inner.live(id).is_ok_and(|l| l.in_turn.load(Ordering::SeqCst)) {
            return Err(CoreError::Busy(id.into()));
        }
        if files && (src.chat || src.worktree_path.is_none()) {
            return Err(CoreError::RewindNeedsWorktree);
        }
        let context = rewind_context(turns);
        let t = src.title.clone();
        let title = plyfold_i18n::tr!(
            "「{t}」の巻き戻し",
            "Rewind of {t}",
            "「{t}」的回退",
            "Rebobinado de {t}",
            "Retorno de {t}",
            "Retour de {t}",
            "{t}의 되감기",
            "Откат {t}"
        );

        if src.chat {
            let rec = self.start_chat_session(&src.profile, &title, false, None, |_| {}).await?;
            inner.store.set_rewind(&rec.id, id, &context)?;
            return Ok(inner.store.get_session(&rec.id)?);
        }

        let repo = src.repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        let Some(source_dir) = src.worktree_path.clone() else {
            // Working in a folder directly: the new session works there too, once no agent does
            if workspace_in_use(inner, &repo) {
                return Err(CoreError::RewindSharedWorkspace(id.into()));
            }
            let rec = self.new_rewound_record(&src, &title, id, &context)?;
            inner.store.set_workspace(&rec.id, Some(&repo), None, src.branch.as_deref(), src.base_ref.as_deref())?;
            inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
            self.launch(&rec.id, &src.profile, Path::new(&repo), Resume::New).await?;
            return Ok(inner.store.get_session(&rec.id)?);
        };

        // The folder to restore, read before anything is created (the source's folder as it is now when no tree)
        let wanted = match tree.filter(|_| files) {
            Some(tree) => tree.to_string(),
            None => {
                let dir = PathBuf::from(&source_dir);
                tokio::task::spawn_blocking(move || plyfold_worktree::turns::tree(&dir)).await.map_err(std::io::Error::other)??
            }
        };
        let rec = self.new_rewound_record(&src, &title, id, &context)?;
        let base = plyfold_worktree::head(Path::new(&source_dir)).or(src.base_ref.clone());
        // Like a fork into a new worktree, made in place (a worktree add is quick)
        let made =
            inner.worktrees.create(Path::new(&repo), &rec.id, base.as_deref()).and_then(|wt| match plyfold_worktree::turns::restore(&wt.path, &wanted) {
                Ok(()) => Ok(wt),
                Err(e) => {
                    let _ = inner.worktrees.remove(&wt, true);
                    Err(e)
                }
            });
        let wt = match made {
            Ok(wt) => wt,
            Err(e) => {
                inner.workspace_failed(&rec.id, &e);
                inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
                return Err(e.into());
            }
        };
        inner.store.set_workspace(
            &rec.id,
            Some(&wt.repo.display().to_string()),
            Some(&wt.path.display().to_string()),
            Some(&wt.branch),
            src.base_ref.as_deref().or(Some(&wt.base)),
        )?;
        inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
        self.launch(&rec.id, &src.profile, &wt.path, Resume::New).await?;
        if files {
            inner.notice(
                &rec.id,
                plyfold_i18n::tr!(
                    "ファイルをこのメッセージの前の状態に戻しました",
                    "Files are back to how they were before this message",
                    "文件已恢复到这条消息之前的状态",
                    "Los archivos volvieron a como estaban antes de este mensaje",
                    "Os arquivos voltaram ao estado anterior a esta mensagem",
                    "Les fichiers sont revenus à leur état d'avant ce message",
                    "파일을 이 메시지 이전 상태로 되돌렸습니다",
                    "Файлы возвращены к состоянию до этого сообщения"
                ),
            );
        }
        Ok(inner.store.get_session(&rec.id)?)
    }

    fn new_rewound_record(&self, src: &SessionRecord, title: &str, from: &str, context: &str) -> Result<SessionRecord, CoreError> {
        let rec = self.inner.store.create_session(NewSession {
            title: title.to_string(),
            profile: src.profile.clone(),
            agent: src.agent.clone(),
            model: src.model.clone(),
            effort: src.effort.clone(),
            ..Default::default()
        })?;
        self.inner.store.set_rewind(&rec.id, from, context)?;
        Ok(rec)
    }
}

/// Whether a prompt's text block is the context a rewound session's first prompt carries (not the person's words)
pub(crate) fn is_rewind_context(text: &str) -> bool {
    text.strip_prefix('<').is_some_and(|rest| rest.starts_with(REWIND_CONTEXT_TAG))
}

/// What a rewound session's first prompt carries before the person's message: the conversation so far, oldest first,
/// cut from the oldest end to REWIND_CONTEXT_MAX. Wrapped in REWIND_CONTEXT_TAG
pub(crate) fn rewind_context(turns: &[RewindTurn]) -> String {
    let cut = |s: &str| {
        let s = s.trim();
        if s.chars().count() > REWIND_PART_MAX { format!("{}…", s.chars().take(REWIND_PART_MAX).collect::<String>()) } else { s.to_string() }
    };
    let mut parts: Vec<String> = Vec::new();
    let mut size = 0;
    for turn in turns.iter().rev() {
        let (user, agent) = (cut(&turn.user), cut(&turn.agent));
        if user.is_empty() && agent.is_empty() {
            continue;
        }
        let part = format!("User:\n{}\n\nAssistant:\n{}", if user.is_empty() { "—" } else { &user }, if agent.is_empty() { "—" } else { &agent });
        if size + part.len() > REWIND_CONTEXT_MAX && !parts.is_empty() {
            break;
        }
        size += part.len();
        parts.push(part);
    }
    let dropped = parts.len() < turns.iter().filter(|t| !t.user.trim().is_empty() || !t.agent.trim().is_empty()).count();
    parts.reverse();
    let mut history = if parts.is_empty() { "—".to_string() } else { parts.join("\n\n---\n\n") };
    if dropped {
        history.insert_str(0, "(Earlier exchanges were left out.)\n\n");
    }
    let intro = plyfold_i18n::tr!(
        "この会話は、前の会話をあるメッセージの時点まで巻き戻して始めたものです。その時点までのやり取りを下にまとめます。ここまでの文脈として読み、これには返事をせず、この後に続くメッセージに答えてください。",
        "This conversation was rewound from an earlier one to one of its messages. The exchanges up to that point follow. Read them as the context so far; do not reply to them, answer the message that comes after.",
        "此对话是从之前的对话回退到某条消息后开始的。以下是到那时为止的交流。请把它们当作目前的上下文阅读，不要回复它们，请回答之后的消息。",
        "Esta conversación se rebobinó desde una anterior hasta uno de sus mensajes. A continuación están los intercambios hasta ese punto. Léelos como el contexto hasta ahora; no respondas a ellos, responde al mensaje que sigue.",
        "Esta conversa voltou de uma anterior até uma de suas mensagens. A seguir estão as trocas até esse ponto. Leia-as como o contexto até aqui; não responda a elas, responda à mensagem que vem depois.",
        "Cette conversation a été rembobinée depuis une conversation précédente jusqu'à l'un de ses messages. Les échanges jusqu'à ce point suivent. Lisez-les comme le contexte actuel ; n'y répondez pas, répondez au message qui suit.",
        "이 대화는 이전 대화를 특정 메시지 시점으로 되감아 시작한 것입니다. 그 시점까지의 대화가 아래에 있습니다. 지금까지의 맥락으로 읽고, 여기에 답하지 말고 이어지는 메시지에 답하세요.",
        "Этот разговор начат с отката предыдущего разговора к одному из его сообщений. Ниже — обмен сообщениями до этого момента. Прочитайте его как текущий контекст; не отвечайте на него, ответьте на следующее сообщение."
    );
    format!("<{REWIND_CONTEXT_TAG}>\n{intro}\n\n{history}\n</{REWIND_CONTEXT_TAG}>")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn turn(user: &str, agent: &str) -> RewindTurn {
        RewindTurn { user: user.into(), agent: agent.into() }
    }

    #[test]
    fn the_context_keeps_the_exchanges_in_order_inside_its_tag() {
        let c = rewind_context(&[turn("first", "one"), turn("  ", "  "), turn("second", "")]);
        assert!(c.starts_with(&format!("<{REWIND_CONTEXT_TAG}>")) && c.ends_with(&format!("</{REWIND_CONTEXT_TAG}>")));
        let (a, b) = (c.find("first").unwrap(), c.find("second").unwrap());
        assert!(a < b);
        assert!(c.contains("Assistant:\n—"));
        assert!(!c.contains("left out"));
        assert!(rewind_context(&[]).contains("\n—\n"));
        assert!(is_rewind_context(&c) && !is_rewind_context("first"));
    }

    #[test]
    fn a_long_context_drops_the_oldest_exchanges_first() {
        let long = "x".repeat(REWIND_PART_MAX * 2);
        let turns: Vec<_> = (0..40).map(|i| turn(&format!("message {i} {long}"), &long)).collect();
        let c = rewind_context(&turns);
        assert!(c.len() < REWIND_CONTEXT_MAX + 4_000);
        assert!(c.contains("message 39") && !c.contains("message 0 "));
        assert!(c.contains("left out"));
    }
}
