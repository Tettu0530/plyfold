//! Handing a session's work over to another profile in the same workspace

use std::path::Path;
use std::sync::atomic::Ordering;
use std::time::Duration;

use plyfold_store::{NewSession, SessionRecord, SessionStatus};
use plyfold_worktree::Diff;
use serde_json::Value;
use tokio::sync::broadcast;

use crate::launch::Resume;
use crate::review::{cut_patch, file_list};
use crate::rewind::is_rewind_context;
use crate::{CoreError, Engine, EngineEvent, workspace_in_use, workspace_in_use_except};

/// How long the old agent may take to write its handover note
const HANDOVER_WAIT: Duration = Duration::from_secs(180);
/// The longest note kept from the old agent
const HANDOVER_SUMMARY_MAX: usize = 20_000;
/// How many of the user's latest instructions are passed on
const HANDOVER_INSTRUCTIONS: usize = 10;
/// The longest diff passed on (the new agent reads the files for the rest)
const HANDOVER_DIFF_MAX: usize = 120_000;
/// Words from the note request in each language, to keep it out of the instructions passed on
const HANDOVER_MARKS: [&str; 8] = [
    "引き継ぎのメモを書いてください",
    "write a handover note",
    "写一份交接说明",
    "escribe una nota de traspaso",
    "escreva uma nota de passagem",
    "rédigez une note de passation",
    "인계 메모를 작성해 주세요",
    "напишите заметку для передачи",
];

impl Engine {
    /// Hand the session's work over to another profile (another agent, or another key) in the same workspace.
    /// The session's agent is asked for a summary first when it can answer (skipped after HANDOVER_WAIT); then it is
    /// stopped, and a new session starts there and is sent the instructions so far, the summary and the diff, and asked
    /// to carry on. The old session keeps its record
    pub async fn hand_over(&self, id: &str, profile: &str) -> Result<SessionRecord, CoreError> {
        let r = self.hand_over_inner(id, profile).await;
        // The UI does not wait on this (the note can take minutes), so a failure is told on the session
        if let Err(e) = &r {
            self.inner.notice(
                id,
                plyfold_i18n::tr!(
                    "{profile} に引き継げませんでした: {e}",
                    "Could not hand over to {profile}: {e}",
                    "无法交给 {profile}：{e}",
                    "No se pudo transferir a {profile}: {e}",
                    "Não foi possível transferir para {profile}: {e}",
                    "Impossible de transférer à {profile} : {e}",
                    "{profile}에 인계할 수 없습니다: {e}",
                    "Не удалось передать работу профилю {profile}: {e}"
                ),
            );
        }
        r
    }

    async fn hand_over_inner(&self, id: &str, profile: &str) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let src = inner.store.get_session(id)?;
        if src.side_of.is_some() || src.chat {
            return Err(CoreError::NoWorkspace(id.into()));
        }
        if src.status == SessionStatus::Starting || inner.live(id).is_ok_and(|l| l.in_turn.load(Ordering::SeqCst)) {
            return Err(CoreError::Busy(id.into()));
        }
        let agent = inner.known_agent(profile)?;
        let repo = src.repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        let cwd = src.worktree_path.clone().unwrap_or_else(|| repo.clone());
        if workspace_in_use_except(inner, &cwd, Some(id)) {
            return Err(CoreError::SharedWorkspace(id.into()));
        }

        let summary = self.ask_summary(&src).await;
        if workspace_in_use_except(inner, &cwd, Some(id)) {
            return Err(CoreError::SharedWorkspace(id.into()));
        }
        for side in inner.store.list_sessions()?.into_iter().filter(|s| s.side_of.as_deref() == Some(id)) {
            if side.chat && side.review {
                self.close_session(&side.id).await?;
            } else {
                self.close_side_chat(&side.id).await?;
            }
        }
        self.close_session(id).await?;
        if workspace_in_use(inner, &cwd) {
            return Err(CoreError::SharedWorkspace(id.into()));
        }

        let rec = inner.store.create_session(NewSession {
            title: src.title.clone(),
            profile: profile.to_string(),
            agent,
            repo_path: Some(repo.clone()),
            worktree_path: src.worktree_path.clone(),
            branch: src.branch.clone(),
            base_ref: src.base_ref.clone(),
            base_branch: src.base_branch.clone(),
            ..Default::default()
        })?;
        if let Some(group) = &src.run_group {
            inner.store.set_run_group(&rec.id, Some(group))?;
        }
        inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
        self.launch(&rec.id, profile, Path::new(&cwd), Resume::New).await?;
        let diff = self.diff(&rec.id).unwrap_or_default();
        let from = src.profile.clone();
        inner.notice_ok(
            &rec.id,
            plyfold_i18n::tr!(
                "{from} から引き継ぎました",
                "Taken over from {from}",
                "已从 {from} 接手",
                "Recibido de {from}",
                "Assumido de {from}",
                "Repris de {from}",
                "{from}에서 가져온 내용입니다",
                "Принято из {from}"
            ),
        );
        inner.notice_ok(
            id,
            plyfold_i18n::tr!(
                "{profile} に引き継ぎました",
                "Handed over to {profile}",
                "已交给 {profile}",
                "Transferido a {profile}",
                "Transferido para {profile}",
                "Transféré à {profile}",
                "{profile}에 인계했습니다",
                "Работа передана профилю {profile}"
            ),
        );
        self.prompt(&rec.id, &handover_prompt(&self.instructions_of(id), summary.as_deref(), &diff)).await?;
        Ok(inner.store.get_session(&rec.id)?)
    }

    /// Have the session's agent write a handoff note for itself, to carry on from after its context is reset
    /// (reset_context). It is an ordinary turn of the conversation
    pub async fn write_handoff(&self, id: &str) -> Result<String, CoreError> {
        let src = self.inner.store.get_session(id)?;
        if src.status == SessionStatus::Starting || self.inner.live(id).is_ok_and(|l| l.in_turn.load(Ordering::SeqCst)) {
            return Err(CoreError::Busy(id.into()));
        }
        let ask = plyfold_i18n::tr!(
            "このあとコンテキストをリセットし、新しい会話でこの作業を続けます。ファイルは変えずに、引き継ぎのメモを書いてください: 目的、決まったことと理由、済んだこと、残っていること、関係するファイル、気をつけること。メモの本文だけを返してください。",
            "The context is about to be reset, and this work goes on in a new conversation. Without changing any files, write a handover note: the goal, what was decided and why, what is done, what is left, the files involved, and anything to watch out for. Answer with the note only.",
            "接下来将重置上下文，并在新的对话中继续这项工作。请不要更改任何文件，写一份交接说明：目标、已做的决定及理由、已完成的内容、剩余的内容、相关文件、需要注意的事项。只回复说明正文。",
            "El contexto se va a restablecer y este trabajo continuará en una conversación nueva. Sin modificar ningún archivo, escribe una nota de traspaso: el objetivo, lo que se decidió y por qué, lo hecho, lo que falta, los archivos implicados y cualquier aspecto a tener en cuenta. Responde solo con la nota.",
            "O contexto será redefinido e este trabalho continuará em uma nova conversa. Sem alterar nenhum arquivo, escreva uma nota de passagem: o objetivo, o que foi decidido e por quê, o que foi feito, o que falta, os arquivos envolvidos e qualquer ponto de atenção. Responda apenas com a nota.",
            "Le contexte va être réinitialisé et ce travail se poursuivra dans une nouvelle conversation. Sans modifier aucun fichier, rédigez une note de passation : l'objectif, ce qui a été décidé et pourquoi, ce qui est fait, ce qu'il reste à faire, les fichiers concernés et tout point d'attention. Répondez uniquement avec la note.",
            "곧 컨텍스트를 초기화하고 새 대화에서 이 작업을 이어갑니다. 파일을 변경하지 말고 인계 메모를 작성해 주세요. 목표, 결정한 내용과 이유, 완료한 작업, 남은 작업, 관련 파일, 주의할 점을 적고 메모 본문만 답하세요.",
            "Контекст будет сброшен, и работа продолжится в новом разговоре. Не меняя файлов, напишите заметку для передачи: цель, что решено и почему, что сделано, что осталось, связанные файлы и на что обратить внимание. Ответьте только текстом заметки."
        );
        self.ask_note(&src, &ask).await.ok_or(CoreError::NoHandoff)
    }

    /// The session's agent, asked to sum up its work for whoever continues
    async fn ask_summary(&self, src: &SessionRecord) -> Option<String> {
        let ask = plyfold_i18n::tr!(
            "この作業を別のエージェントに引き継ぎます。ファイルは変えずに、引き継ぎのメモを書いてください: 何を頼まれたか、何をしたか、何が残っているか、気をつけること。",
            "This work is being handed over to another agent. Without changing any files, write a handover note: what was asked, what was done, what is left, and anything to watch out for.",
            "这项工作将交给另一个智能体。请不要更改任何文件，写一份交接说明：被要求做什么、已完成什么、还剩什么、需要注意什么。",
            "Este trabajo se va a transferir a otro agente. Sin modificar ningún archivo, escribe una nota de traspaso: qué se pidió, qué se hizo, qué falta y cualquier aspecto a tener en cuenta.",
            "Este trabalho está sendo transferido para outro agente. Sem alterar nenhum arquivo, escreva uma nota de passagem: o que foi pedido, o que foi feito, o que falta e qualquer ponto de atenção.",
            "Ce travail est transféré à un autre agent. Sans modifier aucun fichier, rédigez une note de passation : ce qui a été demandé, ce qui a été fait, ce qu'il reste à faire et tout point d'attention.",
            "이 작업을 다른 에이전트에게 인계합니다. 파일을 변경하지 말고 인계 메모를 작성해 주세요. 받은 요청, 완료한 작업, 남은 작업, 주의할 점을 적어 주세요.",
            "Работа передаётся другому агенту. Не меняя файлов, напишите заметку для передачи: что было поручено, что сделано, что осталось и на что обратить внимание."
        );
        self.ask_note(src, &ask).await
    }

    /// What the session's agent answers to `ask`. None when it has no conversation, cannot be started, or takes longer
    /// than HANDOVER_WAIT
    async fn ask_note(&self, src: &SessionRecord, ask: &str) -> Option<String> {
        src.acp_session_id.as_ref()?;
        if !self.is_running(&src.id) {
            self.reopen_session(&src.id).await.ok()?;
        }
        let mut rx = self.subscribe();
        self.prompt(&src.id, ask).await.ok()?;
        let mut text = String::new();
        let ended = tokio::time::timeout(HANDOVER_WAIT, async {
            loop {
                match rx.recv().await {
                    Ok(EngineEvent::Update { session_id, update }) if session_id == src.id && update["sessionUpdate"] == "agent_message_chunk" => {
                        if let Some(chunk) = update["content"]["text"].as_str().filter(|_| text.len() < HANDOVER_SUMMARY_MAX) {
                            text.push_str(chunk);
                        }
                    }
                    Ok(EngineEvent::TurnEnded { session_id, limited, error, .. }) if session_id == src.id => {
                        if !limited {
                            return error.is_none();
                        }
                        text.clear();
                    }
                    Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => return false,
                }
            }
        })
        .await
        .unwrap_or(false);
        if !ended {
            let _ = self.cancel(&src.id).await;
            return None;
        }
        let text = text.trim();
        (!text.is_empty()).then(|| text.to_string())
    }

    /// What the user asked the session, oldest first (the last HANDOVER_INSTRUCTIONS, each cut short)
    pub(crate) fn instructions_of(&self, id: &str) -> Vec<String> {
        // Pull recent prompt events directly via the partial usage_kind index instead of paging the entire log
        let limit = HANDOVER_INSTRUCTIONS.saturating_mul(3).max(HANDOVER_INSTRUCTIONS + 4);
        let Ok(batch) = self.inner.store.recent_prompt_events(id, limit) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for e in batch {
            let Ok(v) = serde_json::from_str::<Value>(&e.payload) else { continue };
            let text: String = v["params"]["prompt"]
                .as_array()
                .map(|a| a.iter().filter_map(|b| b["text"].as_str()).filter(|t| !is_rewind_context(t)).collect::<Vec<_>>().join(""))
                .unwrap_or_default();
            let text = text.trim();
            if !text.is_empty() {
                out.push(text.chars().take(2000).collect());
            }
        }
        // The note asked for by hand_over is not one of the user's instructions
        out.retain(|t: &String| !HANDOVER_MARKS.iter().any(|mark| t.contains(mark)));
        let skip = out.len().saturating_sub(HANDOVER_INSTRUCTIONS);
        out.split_off(skip)
    }
}

/// What the new agent is sent: the instructions so far, the old agent's note, and the diff
fn handover_prompt(instructions: &[String], summary: Option<&str>, diff: &Diff) -> String {
    let asked = if instructions.is_empty() {
        "—".to_string()
    } else {
        instructions.iter().map(|i| format!("- {}", i.replace('\n', "\n  "))).collect::<Vec<_>>().join("\n")
    };
    let note = summary.unwrap_or("—");
    let files = if diff.files.is_empty() { "—".to_string() } else { file_list(diff) };
    let (patch, cut) = cut_patch(&diff.patch, HANDOVER_DIFF_MAX);
    let mut text = plyfold_i18n::tr!(
        "別のエージェントがこの作業フォルダーで進めていた作業を引き継いでください。\n\nこれまでに受けた指示（古い順）:\n{asked}\n\n前のエージェントの引き継ぎメモ:\n{note}\n\n変更のあったファイル:\n{files}\n\nベースとの差分:\n~~~~diff\n{patch}\n~~~~",
        "Take over the work another agent was doing in this working folder.\n\nThe instructions it was given (oldest first):\n{asked}\n\nIts handover note:\n{note}\n\nFiles changed:\n{files}\n\nDiff against the base:\n~~~~diff\n{patch}\n~~~~",
        "请接手另一个智能体在此工作文件夹中进行的工作。\n\n它收到的指令（从旧到新）：\n{asked}\n\n它的交接说明：\n{note}\n\n有更改的文件：\n{files}\n\n与基准的差异：\n~~~~diff\n{patch}\n~~~~",
        "Continúa el trabajo que otro agente estaba haciendo en esta carpeta de trabajo.\n\nLas instrucciones que recibió (de la más antigua a la más reciente):\n{asked}\n\nSu nota de traspaso:\n{note}\n\nArchivos modificados:\n{files}\n\nDiff respecto a la base:\n~~~~diff\n{patch}\n~~~~",
        "Assuma o trabalho que outro agente estava fazendo nesta pasta de trabalho.\n\nAs instruções que ele recebeu (da mais antiga para a mais recente):\n{asked}\n\nSua nota de passagem:\n{note}\n\nArquivos alterados:\n{files}\n\nDiff em relação à base:\n~~~~diff\n{patch}\n~~~~",
        "Prenez la suite du travail qu'un autre agent effectuait dans ce dossier de travail.\n\nLes instructions qu'il a reçues (de la plus ancienne à la plus récente) :\n{asked}\n\nSa note de passation :\n{note}\n\nFichiers modifiés :\n{files}\n\nDiff par rapport à la base :\n~~~~diff\n{patch}\n~~~~",
        "이 작업 폴더에서 다른 에이전트가 하던 작업을 이어서 진행하세요.\n\n지금까지 받은 지시(오래된 순):\n{asked}\n\n이전 에이전트의 인계 메모:\n{note}\n\n변경된 파일:\n{files}\n\n기준과의 차이:\n~~~~diff\n{patch}\n~~~~",
        "Продолжите работу другого агента в этой рабочей папке.\n\nПолученные инструкции (от старых к новым):\n{asked}\n\nЗаметка предыдущего агента:\n{note}\n\nИзменённые файлы:\n{files}\n\nРазница с базовой версией:\n~~~~diff\n{patch}\n~~~~"
    );
    if cut {
        text += &plyfold_i18n::tr!(
            "\n\n（差分が長いので途中で切りました。残りはファイルを読んで確かめてください）",
            "\n\n(The diff is long and was cut here; read the files for the rest)",
            "\n\n（差异过长，已在此截断；其余部分请直接读取文件）",
            "\n\n(El diff es largo y se cortó aquí; lee los archivos para ver el resto)",
            "\n\n(O diff é longo e foi cortado aqui; leia os arquivos para ver o restante)",
            "\n\n(Le diff est long et a été tronqué ici ; lisez les fichiers pour la suite)",
            "\n\n(변경 사항이 길어 일부만 표시했습니다. 나머지는 파일에서 확인하세요.)",
            "\n\n(Список изменений обрезан. Остальную часть проверьте по файлам.)"
        );
    }
    text += &plyfold_i18n::tr!(
        "\n\nまずファイルの今の状態を確かめ、残っている作業を続けてください。残りがなければ、そう伝えてください。",
        "\n\nFirst check the files as they are now, then carry on with what is left. If nothing is left, say so.",
        "\n\n请先确认文件的当前状态，然后继续完成剩余的工作。如果没有剩余工作，请直接说明。",
        "\n\nPrimero comprueba el estado actual de los archivos y luego continúa con lo que queda. Si no queda nada, indícalo.",
        "\n\nPrimeiro verifique os arquivos como estão agora e depois continue com o que falta. Se não faltar nada, informe.",
        "\n\nVérifiez d'abord l'état actuel des fichiers, puis poursuivez ce qu'il reste à faire. S'il ne reste rien, dites-le.",
        "\n\n먼저 현재 파일들을 확인합니다. 그 후 남은 파일들로 작업을 계속합니다. 남은 파일이 없다면, 그렇게 말하세요.",
        "\n\nСначала проверим файлы на текущем состоянии. После этого продолжим с тем, что осталось. Если ничего не осталось, то скажем об этом."
    );
    text
}
