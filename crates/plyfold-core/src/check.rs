//! Connection test: launch the agent with a profile, send one short prompt,
//! and check the response speed and which model answered. Nothing is recorded in the session log.

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use plyfold_acp::{AcpClient, AgentMessage};
use plyfold_profile::{Config, SecretStore};
use serde::Serialize;

use crate::info::{Category, SessionInfo};

const PROMPT: &str = "Reply with exactly one word: OK";
const TIMEOUT: Duration = Duration::from_secs(90);

#[derive(Debug, Clone, Serialize, Default)]
pub struct CheckResult {
    pub ok: bool,
    /// From sending until the first character arrives
    pub first_text_ms: Option<u64>,
    /// From launch until the response finishes
    pub total_ms: u64,
    /// Reply text (truncated if long)
    pub reply: String,
    /// Model name returned by the API (only if the agent reports it)
    pub reported_model: Option<String>,
    /// Model selected in the config
    pub configured_model: Option<String>,
    pub error: Option<String>,
    /// Finish time (UNIX seconds)
    pub at: i64,
}

pub async fn check_profile(config: &Config, profile: &str, state_dir: &Path, secrets: &dyn SecretStore) -> CheckResult {
    let started = Instant::now();
    let mut out = CheckResult { at: now(), ..Default::default() };
    let result = tokio::time::timeout(TIMEOUT, run(config, profile, state_dir, secrets, &mut out)).await;
    match result {
        Ok(Ok(())) => out.ok = true,
        Ok(Err(e)) => out.error = Some(e),
        Err(_) => {
            out.error = Some(plyfold_i18n::tr!(
                "{} 秒たっても応答が終わりません",
                "The response did not finish within {} seconds",
                "{} 秒后响应仍未结束",
                "La respuesta no terminó en {} segundos",
                "A resposta não terminou em {} segundos",
                "La réponse ne s'est pas terminée en {} secondes",
                "응답이 {0}초 이내에 완료되지 않았습니다",
                "Ответ не был получен в течение {0} секунд",
                TIMEOUT.as_secs()
            ))
        }
    }
    out.total_ms = started.elapsed().as_millis() as u64;
    out.at = now();
    out
}

async fn run(config: &Config, profile: &str, state_dir: &Path, secrets: &dyn SecretStore, out: &mut CheckResult) -> Result<(), String> {
    let cwd = state_dir.join("check");
    std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
    let resolved = config.resolve(profile, state_dir, &cwd, secrets).map_err(|e| e.to_string())?;
    let (client, mut rx) = AcpClient::connect(&resolved.spawn, None).await.map_err(|e| e.to_string())?;
    let client = Arc::new(client);

    let result = async {
        let (mcp, _) = plyfold_profile::prepare_mcp(&resolved.mcp, client.supports_mcp_http(), client.supports_mcp_sse());
        let r = client.new_session(&cwd, mcp).await.map_err(|e| e.to_string())?;
        let sid = r.session_id.0.to_string();
        let info = Arc::new(Mutex::new(SessionInfo::default()));
        info.lock().unwrap().apply_session_response(&serde_json::to_value(&r).unwrap_or_default());

        let text = Arc::new(Mutex::new(String::new()));
        let first = Arc::new(Mutex::new(None::<Instant>));
        let reader = {
            let (client, info, text, first) = (client.clone(), info.clone(), text.clone(), first.clone());
            tokio::spawn(async move {
                while let Some(msg) = rx.recv().await {
                    match msg {
                        AgentMessage::Update { raw, .. } => {
                            let u = &raw["update"];
                            info.lock().unwrap().apply_update(u);
                            if u["sessionUpdate"].as_str() == Some("agent_message_chunk")
                                && let Some(t) = u["content"]["text"].as_str()
                            {
                                first.lock().unwrap().get_or_insert_with(Instant::now);
                                text.lock().unwrap().push_str(t);
                            }
                        }
                        // Nothing is permitted during the test
                        AgentMessage::PermissionRequest { request_id, .. } => {
                            let _ = client.respond_permission(request_id, None).await;
                        }
                        AgentMessage::OtherRequest { request_id, .. } => {
                            let _ = client.respond_unsupported(request_id).await;
                        }
                        AgentMessage::OtherNotification { .. } => {}
                        AgentMessage::Closed => break,
                    }
                }
            })
        };

        let sent = Instant::now();
        let turn = client.prompt(&sid, PROMPT).await.map_err(|e| e.to_string())?;
        // Wait briefly for notifications that arrive after the response
        tokio::time::sleep(Duration::from_millis(150)).await;
        reader.abort();

        let info = info.lock().unwrap();
        out.configured_model = info.option(Category::Model).and_then(|o| o.current.clone());
        out.reported_model = info.reported_model.clone().or_else(|| turn.raw["_meta"]["model"].as_str().map(str::to_string));
        out.first_text_ms = first.lock().unwrap().map(|t| t.saturating_duration_since(sent).as_millis() as u64);
        let reply = text.lock().unwrap().trim().to_string();
        out.reply = reply.chars().take(200).collect();
        if reply.is_empty() {
            return Err(plyfold_i18n::tr!(
                "応答の文が届きませんでした",
                "No reply text arrived",
                "未收到回复文本",
                "No llegó ningún texto de respuesta",
                "Nenhum texto de resposta chegou",
                "Aucun texte de réponse n'est arrivé",
                "답변 메시지가 도착하지 않았습니다",
                "Никакого ответа не получено"
            ));
        }
        Ok(())
    }
    .await;
    client.shutdown().await;
    result
}

/// What a profile's agent offers now (models, efforts, modes, slash commands), read by opening a session and
/// closing it again without sending anything. The window keeps these per profile to show before a session starts;
/// this refreshes them when the CLI or the provider has added a model since
pub async fn profile_options(config: &Config, profile: &str, state_dir: &Path, secrets: &dyn SecretStore) -> Result<SessionInfo, String> {
    match tokio::time::timeout(TIMEOUT, read_options(config, profile, state_dir, secrets)).await {
        Ok(result) => result,
        Err(_) => Err(plyfold_i18n::tr!(
            "{} 秒たってもエージェントが応答しません",
            "The agent did not answer within {} seconds",
            "{} 秒后智能体仍未响应",
            "El agente no respondió en {} segundos",
            "O agente não respondeu em {} segundos",
            "L'agent n'a pas répondu en {} secondes",
            "에이전트가 {0}초 이내에 응답하지 않았습니다",
            "Агент не ответил в течение {0} секунд",
            TIMEOUT.as_secs()
        )),
    }
}

async fn read_options(config: &Config, profile: &str, state_dir: &Path, secrets: &dyn SecretStore) -> Result<SessionInfo, String> {
    let cwd = state_dir.join("check");
    std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
    let resolved = config.resolve(profile, state_dir, &cwd, secrets).map_err(|e| e.to_string())?;
    let (client, mut rx) = AcpClient::connect(&resolved.spawn, None).await.map_err(|e| e.to_string())?;
    let result = async {
        let (mcp, _) = plyfold_profile::prepare_mcp(&resolved.mcp, client.supports_mcp_http(), client.supports_mcp_sse());
        let r = client.new_session(&cwd, mcp).await.map_err(|e| e.to_string())?;
        let mut info = SessionInfo::default();
        info.apply_session_response(&serde_json::to_value(&r).unwrap_or_default());
        // Slash commands and later option changes come as updates just after the session opens
        let settle = tokio::time::sleep(Duration::from_millis(1500));
        tokio::pin!(settle);
        loop {
            tokio::select! {
                _ = &mut settle => break,
                msg = rx.recv() => match msg {
                    Some(AgentMessage::Update { raw, .. }) => {
                        info.apply_update(&raw["update"]);
                    }
                    Some(AgentMessage::PermissionRequest { request_id, .. }) => {
                        let _ = client.respond_permission(request_id, None).await;
                    }
                    Some(AgentMessage::OtherRequest { request_id, .. }) => {
                        let _ = client.respond_unsupported(request_id).await;
                    }
                    Some(AgentMessage::OtherNotification { .. }) => {}
                    Some(AgentMessage::Closed) | None => break,
                },
            }
        }
        Ok(info)
    }
    .await;
    client.shutdown().await;
    result
}

fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}
