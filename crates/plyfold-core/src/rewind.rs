//! Rewinding a session to one of its messages, and forking it at one of its agent's replies. ACP cannot take turns out
//! of an agent's history, so both start a new session that carries on from that point: its first prompt carries a
//! summary of the conversation up to there, and its new worktree can hold the folder as it was then (before the
//! message's turn for a rewind, after the reply's turn for a fork). The source session is left as it is

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use plyfold_store::{NewSession, SessionRecord, SessionStatus};
use serde::Deserialize;

use crate::launch::Resume;
use crate::{CoreError, Engine, EngineEvent, workspace_in_use};

/// Marks the context block in a rewound session's first prompt, so the transcript and the handover leave it out
pub const REWIND_CONTEXT_TAG: &str = "plyfold-rewind-context";
/// The context block carrying a handoff note into a session's first prompt after its context was reset
pub(crate) fn handoff_context(note: &str) -> String {
    let intro = plyfold_i18n::tr!(
        "この作業フォルダーで続けている作業です。コンテキストをリセットしたので、それまでの会話の引き継ぎメモを渡します。ファイルの今の状態を確かめながら進めてください。",
        "This is work already under way in this folder. The context was reset, so here is the handoff note from the conversation before it. Check the files as they are now as you go on.",
        "这是在此文件夹中已经进行的工作。上下文已重置，以下是之前对话的交接说明。请在继续时确认文件的当前状态。",
        "Este es un trabajo ya en curso en esta carpeta. El contexto se restableció, así que aquí está la nota de traspaso de la conversación anterior. Comprueba el estado actual de los archivos a medida que avanzas.",
        "Este é um trabalho já em andamento nesta pasta. O contexto foi redefinido, então aqui está a nota de passagem da conversa anterior. Verifique o estado atual dos arquivos ao continuar.",
        "Ce travail est déjà en cours dans ce dossier. Le contexte a été réinitialisé : voici la note de passation de la conversation précédente. Vérifiez l'état actuel des fichiers en poursuivant.",
        "이 폴더에서 이미 진행 중인 작업입니다. 컨텍스트를 초기화했으므로 이전 대화의 인계 메모를 전달합니다. 파일의 현재 상태를 확인하면서 진행하세요.",
        "Это уже начатая работа в этой папке. Контекст был сброшен, поэтому ниже заметка из предыдущего разговора. По ходу работы проверяйте текущее состояние файлов."
    );
    format!("<{REWIND_CONTEXT_TAG}>\n{intro}\n\n{note}\n</{REWIND_CONTEXT_TAG}>")
}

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

/// Where a new session carries on from: before one of the person's messages, or after one of the agent's replies
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Branch {
    Rewind,
    Fork,
}

impl Engine {
    /// A new session that continues `id`'s conversation from one of its messages. `turns` are the exchanges before
    /// that message. With `files`, the new session gets a worktree reset to `tree` (the folder before that turn; the
    /// folder as it is now when None, since no turn changed it since). Without, a worktree session's new worktree holds
    /// the folder as it is now, and a session working in a folder directly shares it
    pub async fn rewind_session(&self, id: &str, turns: &[RewindTurn], tree: Option<&str>, files: bool) -> Result<SessionRecord, CoreError> {
        self.branch_session(id, Branch::Rewind, None, turns, tree, files).await
    }

    /// A new session that continues `id`'s conversation from one of its agent's replies, on `profile` (the session's
    /// own when None). `turns` are the exchanges up to and including that reply. Unless it is a conversation, it gets a
    /// worktree of its own holding `tree` (the folder after that reply's turn; the folder as it is now when None, since
    /// no turn changed it since), also when the source works in a folder directly
    pub async fn fork_session_at(&self, id: &str, turns: &[RewindTurn], tree: Option<&str>, profile: Option<&str>) -> Result<SessionRecord, CoreError> {
        self.branch_session(id, Branch::Fork, profile, turns, tree, true).await
    }

    async fn branch_session(
        &self,
        id: &str,
        kind: Branch,
        profile: Option<&str>,
        turns: &[RewindTurn],
        tree: Option<&str>,
        files: bool,
    ) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let src = inner.store.get_session(id)?;
        if src.side_of.is_some() || src.review {
            return Err(CoreError::NoConversation(id.into()));
        }
        if src.status == SessionStatus::Starting || inner.live(id).is_ok_and(|l| l.in_turn.load(Ordering::SeqCst)) {
            return Err(CoreError::Busy(id.into()));
        }
        if kind == Branch::Rewind && files && (src.chat || src.worktree_path.is_none()) {
            return Err(CoreError::RewindNeedsWorktree);
        }
        // Another profile starts its own agent with its own defaults; the same one keeps the session's model and effort
        let target = match profile.filter(|p| *p != src.profile) {
            Some(p) => Target { profile: p.to_string(), agent: inner.known_agent(p)?, model: None, effort: None },
            None => Target { profile: src.profile.clone(), agent: src.agent.clone(), model: src.model.clone(), effort: src.effort.clone() },
        };
        let context = rewind_context(turns, kind);
        let t = src.title.clone();
        let title = match kind {
            Branch::Rewind => plyfold_i18n::tr!(
                "「{t}」の巻き戻し",
                "Rewind of {t}",
                "「{t}」的回退",
                "Rebobinado de {t}",
                "Retorno de {t}",
                "Retour de {t}",
                "{t}의 되감기",
                "Откат {t}"
            ),
            Branch::Fork => plyfold_i18n::tr!(
                "「{t}」のフォーク",
                "Fork of {t}",
                "「{t}」的分叉",
                "Bifurcación de {t}",
                "Bifurcação de {t}",
                "Bifurcation de {t}",
                "{t}의 분기",
                "Ответвление {t}"
            ),
        };

        if src.chat {
            let rec = self.start_chat_session(&target.profile, &title, false, None, |_| {}).await?;
            self.mark_branch(&rec.id, kind, id, &context)?;
            return Ok(inner.store.get_session(&rec.id)?);
        }

        let repo = src.repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        self.check_repo_async(Path::new(&repo)).await?;
        // A rewind of a session working in a folder directly works there too, once no agent does. A fork always gets a
        // worktree of its own, so it can run beside the source and other forks
        let source_dir = match (src.worktree_path.clone(), kind) {
            (Some(dir), _) => dir,
            (None, Branch::Fork) => repo.clone(),
            (None, Branch::Rewind) => {
                if workspace_in_use(inner, &repo) {
                    return Err(CoreError::RewindSharedWorkspace(id.into()));
                }
                let rec = self.new_branch_record(&target, &title, kind, id, &context)?;
                inner.store.set_workspace(&rec.id, Some(&repo), None, src.branch.as_deref(), src.base_ref.as_deref())?;
                inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
                self.launch(&rec.id, &target.profile, Path::new(&repo), Resume::New).await?;
                return Ok(inner.store.get_session(&rec.id)?);
            }
        };

        // The folder to restore, read before anything is created (the source's folder as it is now when no tree)
        let restored = tree.filter(|_| files);
        let wanted = match restored {
            Some(tree) => tree.to_string(),
            None => {
                let (engine, dir) = (self.clone(), PathBuf::from(&source_dir));
                tokio::task::spawn_blocking(move || {
                    engine.verify_folder(&dir)?;
                    Ok::<_, CoreError>(plyfold_worktree::turns::tree(&dir)?)
                })
                .await
                .map_err(std::io::Error::other)??
            }
        };
        let rec = self.new_branch_record(&target, &title, kind, id, &context)?;
        let base = plyfold_worktree::head(Path::new(&source_dir)).or(src.base_ref.clone());
        // Like a fork into a new worktree, made in place (a worktree add is quick)
        let made = inner.worktrees.create(Path::new(&repo), &rec.id, base.as_deref()).and_then(|wt| match plyfold_worktree::turns::restore(&wt, &wanted) {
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
        self.launch(&rec.id, &target.profile, &wt.path, Resume::New).await?;
        match kind {
            Branch::Rewind if files => inner.notice(
                &rec.id,
                plyfold_i18n::tr!(
                    "ファイルを、このメッセージの送信前の状態に戻しました",
                    "Files are back to how they were before this message",
                    "文件已恢复到这条消息之前的状态",
                    "Los archivos volvieron a como estaban antes de este mensaje",
                    "Os arquivos voltaram ao estado anterior a esta mensagem",
                    "Les fichiers sont revenus à leur état d'avant ce message",
                    "파일을 이 메시지 이전 상태로 되돌렸습니다",
                    "Файлы возвращены к состоянию до этого сообщения"
                ),
            ),
            Branch::Fork if restored.is_some() => inner.notice(
                &rec.id,
                plyfold_i18n::tr!(
                    "ファイルは、この応答のターンが終了した時点の状態です",
                    "Files are as they were when this reply's turn ended",
                    "文件为这条回复所在轮次结束时的状态",
                    "Los archivos están como al terminar el turno de esta respuesta",
                    "Os arquivos estão como ao fim do turno desta resposta",
                    "Les fichiers sont dans l'état de la fin du tour de cette réponse",
                    "파일은 이 답변의 턴이 끝난 시점의 상태입니다",
                    "Файлы в том состоянии, в каком были в конце хода этого ответа"
                ),
            ),
            _ => {}
        }
        Ok(inner.store.get_session(&rec.id)?)
    }

    fn new_branch_record(&self, target: &Target, title: &str, kind: Branch, from: &str, context: &str) -> Result<SessionRecord, CoreError> {
        let rec = self.inner.store.create_session(NewSession {
            title: title.to_string(),
            profile: target.profile.clone(),
            agent: target.agent.clone(),
            model: target.model.clone(),
            effort: target.effort.clone(),
            ..Default::default()
        })?;
        self.mark_branch(&rec.id, kind, from, context)?;
        Ok(rec)
    }

    fn mark_branch(&self, id: &str, kind: Branch, from: &str, context: &str) -> Result<(), CoreError> {
        match kind {
            Branch::Rewind => self.inner.store.set_rewind(id, from, context)?,
            Branch::Fork => self.inner.store.set_fork(id, from, context)?,
        }
        Ok(())
    }
}

/// The profile a rewound or forked session runs on, with what it starts from
struct Target {
    profile: String,
    agent: String,
    model: Option<String>,
    effort: Option<String>,
}

/// Whether a prompt's text block is the context a rewound session's first prompt carries (not the person's words)
pub(crate) fn is_rewind_context(text: &str) -> bool {
    text.strip_prefix('<').is_some_and(|rest| rest.starts_with(REWIND_CONTEXT_TAG))
}

/// What a rewound session's first prompt carries before the person's message: the conversation so far, oldest first,
/// cut from the oldest end to REWIND_CONTEXT_MAX. Wrapped in REWIND_CONTEXT_TAG
pub(crate) fn rewind_context(turns: &[RewindTurn], kind: Branch) -> String {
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
    let intro = match kind {
        Branch::Rewind => plyfold_i18n::tr!(
            "この会話は、前の会話をあるメッセージの時点まで巻き戻して始めたものです。その時点までのやり取りを下にまとめます。ここまでの文脈として読み、これには返事をせず、この後に続くメッセージに答えてください。",
            "This conversation was rewound from an earlier one to one of its messages. The exchanges up to that point follow. Read them as the context so far; do not reply to them, answer the message that comes after.",
            "此对话是从之前的对话回退到某条消息后开始的。以下是到那时为止的交流。请把它们当作目前的上下文阅读，不要回复它们，请回答之后的消息。",
            "Esta conversación se rebobinó desde una anterior hasta uno de sus mensajes. A continuación están los intercambios hasta ese punto. Léelos como el contexto hasta ahora; no respondas a ellos, responde al mensaje que sigue.",
            "Esta conversa voltou de uma anterior até uma de suas mensagens. A seguir estão as trocas até esse ponto. Leia-as como o contexto até aqui; não responda a elas, responda à mensagem que vem depois.",
            "Cette conversation a été rembobinée depuis une conversation précédente jusqu'à l'un de ses messages. Les échanges jusqu'à ce point suivent. Lisez-les comme le contexte actuel ; n'y répondez pas, répondez au message qui suit.",
            "이 대화는 이전 대화를 특정 메시지 시점으로 되감아 시작한 것입니다. 그 시점까지의 대화가 아래에 있습니다. 지금까지의 맥락으로 읽고, 여기에 답하지 말고 이어지는 메시지에 답하세요.",
            "Этот разговор начат с отката предыдущего разговора к одному из его сообщений. Ниже — обмен сообщениями до этого момента. Прочитайте его как текущий контекст; не отвечайте на него, ответьте на следующее сообщение."
        ),
        Branch::Fork => plyfold_i18n::tr!(
            "この会話は、前の会話をエージェントのある返答の時点で分岐して始めたものです。その返答までのやり取りを下にまとめます。ここまでの文脈として読み、これには返事をせず、この後に続くメッセージに答えてください。",
            "This conversation was forked from an earlier one at one of the agent's replies. The exchanges up to and including that reply follow. Read them as the context so far; do not reply to them, answer the message that comes after.",
            "此对话是从之前的对话在智能体的某条回复处分叉后开始的。以下是到那条回复为止的交流。请把它们当作目前的上下文阅读，不要回复它们，请回答之后的消息。",
            "Esta conversación se bifurcó de una anterior en una de las respuestas del agente. A continuación están los intercambios hasta esa respuesta, incluida. Léelos como el contexto hasta ahora; no respondas a ellos, responde al mensaje que sigue.",
            "Esta conversa foi bifurcada de uma anterior em uma das respostas do agente. A seguir estão as trocas até essa resposta, inclusive. Leia-as como o contexto até aqui; não responda a elas, responda à mensagem que vem depois.",
            "Cette conversation a été bifurquée d'une conversation précédente à l'une des réponses de l'agent. Les échanges jusqu'à cette réponse incluse suivent. Lisez-les comme le contexte actuel ; n'y répondez pas, répondez au message qui suit.",
            "이 대화는 이전 대화를 에이전트의 특정 답변 시점에서 분기해 시작한 것입니다. 그 답변까지의 대화가 아래에 있습니다. 지금까지의 맥락으로 읽고, 여기에 답하지 말고 이어지는 메시지에 답하세요.",
            "Этот разговор ответвлён от предыдущего на одном из ответов агента. Ниже — обмен сообщениями до этого ответа включительно. Прочитайте его как текущий контекст; не отвечайте на него, ответьте на следующее сообщение."
        ),
    };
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
        let c = rewind_context(&[turn("first", "one"), turn("  ", "  "), turn("second", "")], Branch::Rewind);
        assert!(c.starts_with(&format!("<{REWIND_CONTEXT_TAG}>")) && c.ends_with(&format!("</{REWIND_CONTEXT_TAG}>")));
        let (a, b) = (c.find("first").unwrap(), c.find("second").unwrap());
        assert!(a < b);
        assert!(c.contains("Assistant:\n—"));
        assert!(!c.contains("left out"));
        assert!(rewind_context(&[], Branch::Rewind).contains("\n—\n"));
        assert!(is_rewind_context(&c) && !is_rewind_context("first"));
    }

    #[test]
    fn a_long_context_drops_the_oldest_exchanges_first() {
        let long = "x".repeat(REWIND_PART_MAX * 2);
        let turns: Vec<_> = (0..40).map(|i| turn(&format!("message {i} {long}"), &long)).collect();
        let c = rewind_context(&turns, Branch::Rewind);
        assert!(c.len() < REWIND_CONTEXT_MAX + 4_000);
        assert!(c.contains("message 39") && !c.contains("message 0 "));
        assert!(c.contains("left out"));
    }

    #[test]
    fn a_fork_context_says_it_carries_on_after_a_reply() {
        let fork = rewind_context(&[turn("first", "one")], Branch::Fork);
        let rewind = rewind_context(&[turn("first", "one")], Branch::Rewind);
        assert_ne!(fork, rewind);
        assert!(is_rewind_context(&fork) && fork.contains("User:\nfirst\n\nAssistant:\none"));
    }
}
