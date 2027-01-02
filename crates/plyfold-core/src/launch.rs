//! Starting a session's agent: getting it ready, connecting over ACP, and opening a new, loaded or forked
//! conversation; and stopping it

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Instant;

use plyfold_acp::schema::McpServer;
use plyfold_acp::{AcpClient, AcpError, ClientFeatures, Direction, FrameSink};
use plyfold_store::{EventKind, REPLAY_BEGIN, REPLAY_END, SessionStatus};
use serde_json::Value;

use crate::error::background_session;
use crate::live::{Live, Policy, emit_info};
use crate::options::{delegate_meta, is_claude_adapter, restore_saved_config, side_session_meta};
use crate::pump::{pump, watchdog};
use crate::{CoreError, Engine, Inner, SessionInfo, side_tools};

/// The skill file Antigravity writes into its working folder on start (`git` sees it as a new file)
const ANTIGRAVITY_SKILL: &str = "/skills/system/run-workflow/";

/// How the agent session is opened
pub(crate) enum Resume {
    New,
    /// session/load. Falls back to a new session when the agent has no record.
    /// `adopted` keeps the resent history as the transcript, and a failed load does not start a blank session.
    Load {
        session_id: String,
        adopted: bool,
    },
    /// session/fork. No fallback: a blank session would drop the conversation
    Fork(String),
}

/// Skip resent history while the transcript already has a copy.
struct UnloggedReplay<'a>(&'a AtomicBool);

impl<'a> UnloggedReplay<'a> {
    fn start(flag: &'a AtomicBool) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self(flag)
    }
}

impl Drop for UnloggedReplay<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// A conversation update an agent resends when a session is loaded or forked. The slash-command list is kept:
/// a closed session's history reads its commands from the last one
fn is_resent_update(line: &str) -> bool {
    line.contains("\"session/update\"") && !line.contains("available_commands_update")
}

/// Whether this command-list frame has not been logged on this connection yet. Frames that merely mention the
/// update name in other text are always logged.
fn first_command_list(seen: &Mutex<HashSet<u64>>, line: &str) -> bool {
    use std::hash::{Hash, Hasher};
    let is_list = serde_json::from_str::<Value>(line).is_ok_and(|v| v["params"]["update"]["sessionUpdate"] == "available_commands_update");
    if !is_list {
        return true;
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    line.hash(&mut hasher);
    let mut seen = seen.lock().unwrap();
    // A connection sees a handful of distinct lists (one per subagent at most); the cap only guards a runaway agent
    if seen.len() >= 64 {
        seen.clear();
    }
    seen.insert(hasher.finish())
}

impl Engine {
    pub(crate) async fn launch(&self, id: &str, profile: &str, cwd: &Path, resume: Resume) -> Result<(), CoreError> {
        let inner = self.inner.clone();
        inner.set_status(id, SessionStatus::Starting);
        let result: Result<(), CoreError> = async {
            // Agents read the repository with git as soon as they start
            self.check_repo_async(cwd).await?;
            let provisioner = inner.provisioner.read().unwrap().clone();
            if let Some(p) = provisioner {
                let pending = p.pending(&inner.config.read().unwrap(), profile);
                if let Some(name) = pending {
                    inner.notice(
                        id,
                        plyfold_i18n::tr!(
                            "{name} をダウンロードしています",
                            "Downloading {name}",
                            "正在下载 {name}",
                            "Descargando {name}",
                            "Baixando {name}",
                            "Téléchargement de {name}", "{name} 다운로드", "Скачивание {name}"
                        ),
                    );
                    let _installing = inner.provisioning.lock().await;
                    let still_pending = p.pending(&inner.config.read().unwrap(), profile).is_some();
                    if still_pending {
                        let profile = profile.to_string();
                        let config = tokio::task::spawn_blocking(move || p.install(&profile))
                            .await
                            .map_err(|e| CoreError::Provision(e.to_string()))?
                            .map_err(CoreError::Provision)?;
                        *inner.config.write().unwrap() = config;
                    }
                }
            }
            let cfg = inner.config.read().unwrap().clone();
            let profile_owned = profile.to_string();
            let state_dir = inner.state_dir.clone();
            let cwd_owned = cwd.to_path_buf();
            let secrets = inner.secrets.clone();
            let mut resolved = tokio::task::spawn_blocking(move || cfg.resolve(&profile_owned, &state_dir, &cwd_owned, secrets.as_ref()))
                .await
                .map_err(|e| CoreError::Provision(e.to_string()))??;
            // A port of its own for dev servers, so sessions side by side do not fight over 3000 (most dev servers
            // read PORT; PLYFOLD_PORT is there for scripts that want to know it)
            if let Some(port) = session_port(&inner, id)? {
                resolved.spawn.env_set.push(("PORT".into(), port.to_string()));
                resolved.spawn.env_set.push(("PLYFOLD_PORT".into(), port.to_string()));
            }
            if resolved.agent == "claude" {
                let limit = inner.command_limit_ms.load(Ordering::SeqCst);
                allow_long_commands(limit, std::env::var_os(COMMAND_LIMIT).is_some(), &mut resolved.spawn.env_set);
            }
            let policy = inner.store.get_session(id).map(|r| Policy::of(&r)).unwrap_or(Policy::Coding);
            if policy == Policy::SideChat {
                side_tools::take_tools_away(&resolved.agent, &mut resolved.spawn.env_set);
                resolved.mcp.clear();
            }
            inner.notice(id, launch_notice(&resolved.spawn.command, &resolved.spawn.args, &resolved.env_summary));

            // Hold a weak reference to avoid an Inner → Live → connection → sink → Inner cycle.
            // `profile` is fixed for the lifetime of this Live connection (switching profiles relaunches).
            let unlogged_replay = Arc::new(AtomicBool::new(false));
            let sink: FrameSink = {
                let unlogged_replay = unlogged_replay.clone();
                let weak = Arc::downgrade(&inner);
                let id = id.to_string();
                let profile = profile.to_string();
                // Agents resend an unchanged slash-command list (50 KB or more) every few turns. One copy is enough
                // in the log, and the history only reads the last
                let seen_lists = Mutex::new(HashSet::<u64>::new());
                Arc::new(move |dir, line: &str| {
                    let Some(inner) = weak.upgrade() else { return };
                    let kind = if dir == Direction::In { EventKind::FrameIn } else { EventKind::FrameOut };
                    if dir == Direction::In && line.contains("available_commands_update") && !first_command_list(&seen_lists, line) {
                        return;
                    }
                    if dir == Direction::In && unlogged_replay.load(Ordering::SeqCst) && is_resent_update(line) {
                        return;
                    }
                    inner.store.enqueue_event_with_profile(&id, &profile, kind, line);
                })
            };
            let (client, rx) = AcpClient::connect_with_features(
                &resolved.spawn,
                Some(sink),
                ClientFeatures {
                    forms: inner.form_support.load(Ordering::SeqCst),
                    background_tasks: inner.background_task_support.load(Ordering::SeqCst),
                    subagents: inner.subagent_support.load(Ordering::SeqCst),
                },
            )
            .await?;
            let info = SessionInfo { supports_steering: client.supports_steering(), ..SessionInfo::default() };
            let live = Arc::new(Live {
                antigravity: resolved.agent == "antigravity-acp"
                    || client.init.agent_info.as_ref().is_some_and(|info| matches!(info.name.as_str(), "antigravity-acp" | "Antigravity ACP Server")),
                client,
                acp_sid: Mutex::new(String::new()),
                subagents: Mutex::new(HashMap::new()),
                permissions: Mutex::new(HashMap::new()),
                agreed_delegates: Mutex::new(Vec::new()),
                chosen_mode: Mutex::new(None),
                forms: Mutex::new(HashMap::new()),
                last_activity: Mutex::new(Instant::now()),
                watchdog_changed: tokio::sync::Notify::new(),
                in_turn: AtomicBool::new(false),
                prompt_stage: Mutex::new(1),
                turn_followups: tokio::sync::Mutex::new(Vec::new()),
                stalled: AtomicBool::new(false),
                closing: AtomicBool::new(false),
                processed: AtomicU64::new(0),
                progress: tokio::sync::Notify::new(),
                info: Mutex::new(info),
                clock: Mutex::new(None),
                last_live_emit: Mutex::new(Instant::now()),
                replaying: AtomicBool::new(false),
                ready: AtomicBool::new(false),
                pending_restore: Mutex::new((None, None)),
                turn_text: Mutex::new(String::new()),
                quiet: Mutex::new(None),
                autonomous_turn: Mutex::new(None),
                unprompted_copy: AtomicBool::new(matches!(resume, Resume::Fork(_))),
                dropped_turn: Mutex::new(None),
                tasks: Mutex::new(HashSet::new()),
                tool_calls: Mutex::new(HashMap::new()),
                running_tools: Mutex::new(HashSet::new()),
                shell_dirs: Mutex::new(Vec::new()),
                policy,
                mailbox_token: Mutex::new(None),
            });
            // Start receiving first so the history resent by session/load is captured
            tokio::spawn(pump(inner.clone(), id.to_string(), live.clone(), rx));
            // Antigravity writes its own skill into the working folder when it starts: keep it out of the diff
            if live.antigravity {
                let dir = cwd.to_path_buf();
                let _ = tokio::task::spawn_blocking(move || plyfold_worktree::exclude(&dir, ANTIGRAVITY_SKILL)).await;
            }

            let artifact = inner.artifact_mcp.read().unwrap().clone().filter(|_| !matches!(live.policy, Policy::DeclineAll | Policy::SideChat));
            if let Some(server) = &artifact {
                // The built-in replaces the earlier manual preset without registering two copies.
                resolved.mcp.retain(|configured| configured.name().trim() != server.name);
            }
            let mailbox = inner.mailbox.read().unwrap().as_ref().and_then(|mailbox| mailbox.server(id, live.policy));
            if let Some((server, token)) = mailbox.as_ref().map(|(server, token)| (server, token.clone())) {
                *live.mailbox_token.lock().unwrap() = Some(token);
                resolved.mcp.retain(|configured| configured.name().trim() != server.name);
            }
            let (mut mcp_servers, skipped) = plyfold_profile::prepare_mcp(&resolved.mcp, live.client.supports_mcp_http(), live.client.supports_mcp_sse());
            if let Some(mut server) = artifact {
                server.args.push(id.to_string());
                mcp_servers.push(McpServer::Stdio(server));
            }
            let mailbox_on = mailbox.is_some();
            if let Some((server, _)) = mailbox {
                mcp_servers.push(McpServer::Stdio(server));
            }
            for message in skipped {
                inner.notice(id, message);
            }

            // A side chat gets no tools and a reviewer none that edit, from the agents that take such a list (Claude Code)
            let record = inner.store.get_session(id).ok();
            // A coding session that may delegate gets Plyfold sessions in place of Claude Code's own subagents
            let claude = resolved.agent == "claude" || live.client.init.agent_info.as_ref().is_some_and(|a| is_claude_adapter(&a.name));
            let delegates = claude
                && mailbox_on
                && inner.subagents_via_plyfold.load(Ordering::SeqCst)
                && record.as_ref().is_some_and(|r| r.side_of.is_none() && !r.chat && r.delegate_of.is_none() && r.repo_path.is_some());
            let side_meta = if live.policy == Policy::SideChat {
                Some(side_tools::side_chat_meta())
            } else if record.as_ref().is_some_and(|r| r.side_of.is_some()) {
                Some(side_session_meta())
            } else if delegates {
                Some(delegate_meta())
            } else {
                None
            };
            let opened: Result<String, CoreError> = async {
                if let Resume::Fork(old) = &resume {
                    if !live.client.supports_fork() {
                        return Err(CoreError::ForkUnsupported);
                    }
                    // Anything the agent sends before the response is a resend, not new output. The transcript already
                    // has the conversation, copied from the source session's log
                    let _ = inner.store.append_event(id, EventKind::Note, REPLAY_BEGIN);
                    live.replaying.store(true, Ordering::SeqCst);
                    let quiet = UnloggedReplay::start(&unlogged_replay);
                    let forked = live.client.fork_session(old, cwd, mcp_servers.clone(), side_meta.as_ref()).await;
                    if let Ok((_, barrier)) = &forked {
                        live.wait_processed(*barrier).await;
                    }
                    drop(quiet);
                    live.replaying.store(false, Ordering::SeqCst);
                    let _ = inner.store.append_event(id, EventKind::Note, REPLAY_END);
                    let resp = match forked {
                        Ok((resp, _)) => resp,
                        Err(AcpError::Rpc { code: AcpError::METHOD_NOT_FOUND, .. }) => return Err(CoreError::ForkUnsupported),
                        Err(e) => return Err(e.into()),
                    };
                    let sid = resp["sessionId"].as_str().unwrap_or_default().to_string();
                    if sid.is_empty() {
                        return Err(CoreError::ForkUnsupported);
                    }
                    live.info.lock().unwrap().apply_session_response(&resp);
                    inner.store.set_acp_session_id(id, &sid)?;
                    if live.info.lock().unwrap().current_mode.is_none()
                        && let Some(mode) = &resolved.default_mode
                    {
                        live.client.set_mode(&sid, mode).await?;
                        live.info.lock().unwrap().current_mode = Some(mode.clone());
                        *live.chosen_mode.lock().unwrap() = Some(mode.clone());
                    }
                    return Ok(sid);
                }
                // Why reopening failed (reported when continuing in a new session)
                let mut fallback = None;
                if let Resume::Load { session_id: old, adopted } = &resume {
                    if live.client.supports_load_session() {
                        // Mark the resent history in the event log so it is not rebuilt as a second copy of the conversation
                        let _ = inner.store.append_event(id, EventKind::Note, REPLAY_BEGIN);
                        live.replaying.store(true, Ordering::SeqCst);
                        // An adopted CLI conversation has no copy of its own yet: keep_resent_history copies it from here
                        let quiet = (!*adopted).then(|| UnloggedReplay::start(&unlogged_replay));
                        let loaded = live.client.load_session(old, cwd, mcp_servers.clone(), side_meta.as_ref()).await;
                        if let Ok((_, barrier)) = &loaded {
                            live.wait_processed(*barrier).await;
                        }
                        drop(quiet);
                        live.replaying.store(false, Ordering::SeqCst);
                        let _ = inner.store.append_event(id, EventKind::Note, REPLAY_END);
                        match loaded {
                            Ok((resp, _)) => {
                                live.info.lock().unwrap().apply_session_response(&resp);
                                inner.store.set_acp_session_id(id, old)?;
                                if *adopted {
                                    // Plyfold has no earlier copy, so lift the resend out of the load request where the transcript skips it
                                    inner.store.keep_resent_history(id, REPLAY_BEGIN, REPLAY_END)?;
                                    let in_worktree = inner.store.get_session(id).ok().is_some_and(|r| r.worktree_path.is_some());
                                    inner.notice(
                                        id,
                                        if in_worktree {
                                            plyfold_i18n::tr!(
                                                "この CLI の既存の会話を、新しい worktree で開きました（未コミットの変更は含まれません）",
                                                "Opened a conversation this CLI already had, in a new worktree (uncommitted changes are not included)",
                                                "已在新 worktree 中打开此 CLI 已有的对话（不含未提交的更改）",
                                                "Se abrió una conversación que este CLI ya tenía, en un nuevo worktree (los cambios sin confirmar no están incluidos)",
                                                "Aberta uma conversa que esta CLI já tinha, em um novo worktree (alterações não confirmadas não estão incluídas)",
                                                "Conversation existante de cette CLI ouverte dans un nouveau worktree (les modifications non validées ne sont pas incluses)", "이 CLI에 이미 존재하는 대화상태를 새 작업 트리에서 열었습니다. (변경사항이 없는 상태는 포함되지 않습니다.)", "Открыта переписка в новой worktree (не включены незавершенные изменения)"
                                            )
                                        } else {
                                            plyfold_i18n::tr!(
                                                "この CLI の既存の会話を、このフォルダーで開きました",
                                                "Opened a conversation this CLI already had, in this folder",
                                                "已在此文件夹中打开此 CLI 已有的对话",
                                                "Se abrió una conversación que este CLI ya tenía, en esta carpeta",
                                                "Aberta uma conversa que esta CLI já tinha, nesta pasta",
                                                "Conversation existante de cette CLI ouverte dans ce dossier", "이 CLI에 이미 존재하는 대화상태를 이 폴더에서 열었습니다", "Открыт диалог, который уже был доступен в этом CLI, в этой папке"
                                            )
                                        },
                                    );
                                }
                                return Ok(old.clone());
                            }
                            // Adopting a missing conversation must not silently start a blank one
                            Err(AcpError::Rpc { code: -32002, .. }) if *adopted => return Err(CoreError::ConversationMissing),
                            Err(e) if *adopted => {
                                return Err(match background_session(&e.to_string()) {
                                    Some(id) => CoreError::ConversationRunning(id),
                                    None => e.into(),
                                });
                            }
                            // The agent has no record of the conversation (e.g. it exited before saving). Continue in a new session
                            Err(AcpError::Rpc { code: -32002, .. }) => {
                                fallback = Some(plyfold_i18n::tr!(
                                    "エージェント側にこの会話の記録が見つからないため、新しいセッションを作成しました（コンテキストは引き継がれません。Plyfold の記録は保持されています）",
                                    "The agent has no record of this conversation, so a new session was created (context is not carried over; Plyfold keeps its own record)",
                                    "智能体端找不到此对话的记录，因此新建了会话（上下文不会延续。Plyfold 的记录仍会保留）",
                                    "El agente no tiene registro de esta conversación, por lo que se creó una nueva sesión (el contexto no se conserva; Plyfold mantiene su propio registro)",
                                    "O agente não tem registro desta conversa, portanto foi criada uma nova sessão (o contexto não é mantido; o Plyfold mantém seu próprio registro)",
                                    "L'agent n'a aucune trace de cette conversation, une nouvelle session a donc été créée (le contexte n'est pas conservé ; Plyfold conserve son propre historique)", "에이전트는 이 대화에 대한 기록이 없으므로, 새로운 세션이 생성되었습니다. (컨텐츠는 이어지지 않으며, Plyfold은 자체 기록을 유지합니다.)", "Агент не имеет записей этого разговора, поэтому была создана новая сессия (контекст не передается; Plyfold сохраняет свои записи)."
                                ));
                            }
                            Err(e) => return Err(e.into()),
                        }
                    } else if *adopted {
                        return Err(CoreError::CannotResume);
                    } else {
                        fallback = Some(plyfold_i18n::tr!(
                            "このエージェントは会話の再読み込みに対応していないため、新しいセッションを作成しました（コンテキストは引き継がれません）",
                            "This agent cannot reopen sessions, so a new session was created (context is not carried over)",
                            "此智能体不支持重新打开会话，因此新建了会话（上下文不会延续）",
                            "Este agente no puede reabrir sesiones, por lo que se creó una nueva sesión (el contexto no se conserva)",
                            "Este agente não pode reabrir sessões, portanto foi criada uma nova sessão (o contexto não é mantido)",
                            "Cet agent ne peut pas rouvrir de sessions, une nouvelle session a donc été créée (le contexte n'est pas conservé)", "이 에이전트는 세션을 다시 열 수 없으므로, 새로운 세션이 생성되었습니다 (컨텐츠는 이어지지 않습니다).", "Этот агент не может снова открывать сессии, поэтому была создана новая сессия (контекст не передается в следующую сессию)."
                        ));
                    }
                }
                let r = live.client.new_session_with(cwd, mcp_servers, side_meta.as_ref()).await?;
                let sid = r.session_id.0.to_string();
                live.info.lock().unwrap().apply_session_response(&serde_json::to_value(&r).unwrap_or_default());
                if let Some(msg) = fallback {
                    inner.notice(id, msg);
                }
                inner.store.set_acp_session_id(id, &sid)?;
                if let Some(mode) = &resolved.default_mode {
                    live.client.set_mode(&sid, mode).await?;
                    live.info.lock().unwrap().current_mode = Some(mode.clone());
                    *live.chosen_mode.lock().unwrap() = Some(mode.clone());
                }
                Ok(sid)
            }
            .await;
            let sid = match opened {
                Ok(sid) => {
                    *live.acp_sid.lock().unwrap() = sid.clone();
                    sid
                }
                Err(e) => {
                    live.closing.store(true, Ordering::SeqCst);
                    release_mailbox(&inner, id, &live);
                    let tail = live.client.connection().stderr_tail();
                    live.client.shutdown().await;
                    if !tail.is_empty() {
                        inner.notice(
                            id,
                            plyfold_i18n::tr!(
                                "stderr の末尾:\n{}",
                                "Last stderr output:\n{}",
                                "stderr 的最后几行：\n{}",
                                "Última salida de stderr:\n{}",
                                "Última saída de stderr:\n{}",
                                "Dernière sortie stderr :\n{}", "마지막 stderr 출력:\n{}", "Последний вывод stderr:\n{}",
                                tail.join("\n")
                            ),
                        );
                    }
                    return Err(e);
                }
            };
            restore_saved_config(&inner, id, &live, &sid).await;
            live.ready.store(true, Ordering::SeqCst);
            inner.live.lock().unwrap().insert(id.to_string(), live.clone());
            emit_info(&inner, id, &live);
            if claude {
                tokio::spawn(ask_for_background(Arc::downgrade(&inner), id.to_string(), live.clone()));
            }
            tokio::spawn(watchdog(inner.clone(), id.to_string(), live));
            Ok(())
        }
        .await;
        match result {
            Ok(()) => {
                inner.set_status(id, SessionStatus::Idle);
                Ok(())
            }
            Err(e) => {
                inner.notice_err(
                    id,
                    plyfold_i18n::tr!(
                        "エージェントを起動できません: {e}",
                        "Cannot start the agent: {e}",
                        "无法启动智能体：{e}",
                        "No se puede iniciar el agente: {e}",
                        "Não é possível iniciar o agente: {e}",
                        "Impossible de démarrer l'agent : {e}",
                        "에이전트를 시작할 수 없습니다: {e}",
                        "Невозможно запустить агента: {e}"
                    ),
                );
                inner.set_status(id, SessionStatus::Error);
                Err(e)
            }
        }
    }
}

/// Claude Code's variable for the longest time the agent may give a command, in the foreground and the background
const COMMAND_LIMIT: &str = "BASH_MAX_TIMEOUT_MS";

/// Raise that limit, unless the profile or the person's environment already sets one
fn allow_long_commands(limit_ms: u64, set_outside: bool, env: &mut Vec<(String, String)>) {
    if limit_ms > 0 && !set_outside && !env.iter().any(|(k, _)| k == COMMAND_LIMIT) {
        env.push((COMMAND_LIMIT.into(), limit_ms.to_string()));
    }
}

/// Whether this agent can send a running command to the background. It does not advertise that, so ask about a call
/// that does not exist: an agent that can answers that nothing was sent
async fn ask_for_background(inner: Weak<Inner>, id: String, live: Arc<Live>) {
    if !matches!(live.client.background(&live.sid(), "plyfold-none").await, Ok(Some(_))) {
        return;
    }
    let Some(inner) = inner.upgrade() else { return };
    live.info.lock().unwrap().supports_background = true;
    emit_info(&inner, &id, &live);
}

/// What a session shows when its agent starts: the command line and the variables set for it (secrets masked)
fn launch_notice(command: &str, args: &[String], env: &[String]) -> String {
    let line = std::iter::once(command).chain(args.iter().map(String::as_str)).collect::<Vec<_>>().join(" ");
    if env.is_empty() {
        return plyfold_i18n::tr!(
            "起動: {line}",
            "Started: {line}",
            "已启动：{line}",
            "Iniciado: {line}",
            "Iniciado: {line}",
            "Démarré : {line}",
            "시작: {line}",
            "Запущено: {line}"
        );
    }
    let env = env.join(", ");
    plyfold_i18n::tr!(
        "起動: {line}（{env}）",
        "Started: {line} ({env})",
        "已启动：{line}（{env}）",
        "Iniciado: {line} ({env})",
        "Iniciado: {line} ({env})",
        "Démarré : {line} ({env})",
        "시작: {line} ({env})",
        "Запущено: {line} ({env})"
    )
}

/// Ports handed to sessions, clear of the usual defaults (3000, 5173, 8000, 8080)
const PORTS: std::ops::RangeInclusive<u16> = 3101..=3999;

/// The session's port: the one it was given, or a new one no other session has and nothing listens on. None for
/// conversations and side chats, which run no dev servers
pub(crate) fn session_port(inner: &Inner, id: &str) -> Result<Option<u16>, CoreError> {
    let rec = inner.store.get_session(id)?;
    if rec.chat || rec.side_of.is_some() {
        return Ok(None);
    }
    if let Some(p) = rec.port {
        return Ok(Some(p));
    }
    let taken: HashSet<u16> = inner.store.list_sessions()?.into_iter().filter_map(|s| s.port).collect();
    let span = (*PORTS.end() - *PORTS.start() + 1) as usize;
    // Start from a spot the id picks, so sessions made together do not all probe the same ports
    let start = id.bytes().fold(0usize, |h, b| h.wrapping_mul(31).wrapping_add(b as usize)) % span;
    let free =
        (0..span).map(|i| *PORTS.start() + ((start + i) % span) as u16).find(|p| !taken.contains(p) && std::net::TcpListener::bind(("127.0.0.1", *p)).is_ok());
    if let Some(p) = free {
        inner.store.set_port(id, p)?;
    }
    Ok(free)
}

/// End a session's agent that has been taken out of the live map
pub(crate) async fn stop_agent(inner: &Inner, id: &str, live: &Live) {
    live.closing.store(true, Ordering::SeqCst);
    live.watchdog_changed.notify_one();
    release_mailbox(inner, id, live);
    live.client.shutdown().await;
}

/// The agent has stopped: its mailbox token is no use any more. Only this agent's token goes, so a newer agent of the
/// same session (reopened meanwhile) keeps its own
pub(crate) fn release_mailbox(inner: &Inner, id: &str, live: &Live) {
    let Some(token) = live.mailbox_token.lock().unwrap().take() else { return };
    if let Some(mailbox) = inner.mailbox.read().unwrap().as_ref() {
        mailbox.forget(id, Some(&token));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_command_limit_set_elsewhere_stays() {
        let day = ("BASH_MAX_TIMEOUT_MS".to_string(), "86400000".to_string());
        let mut env = vec![];
        allow_long_commands(0, false, &mut env);
        allow_long_commands(86_400_000, true, &mut env);
        assert!(env.is_empty());
        allow_long_commands(86_400_000, false, &mut env);
        assert_eq!(env, [day]);
        let mut own = vec![("BASH_MAX_TIMEOUT_MS".to_string(), "1".to_string())];
        allow_long_commands(86_400_000, false, &mut own);
        assert_eq!(own.len(), 1);
        assert_eq!(own[0].1, "1");
    }

    #[test]
    fn the_launch_notice_shows_the_command_and_its_variables() {
        let args = ["-y".to_string(), "agent".to_string()];
        assert_eq!(launch_notice("npx", &args, &[]), "起動: npx -y agent");
        assert_eq!(launch_notice("agent", &[], &["A=1".into(), "B=2".into()]), "起動: agent（A=1, B=2）");
    }
}
