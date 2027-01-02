//! Connection test: launch the agent with a profile, send one short prompt,
//! and check the response speed and which model answered. Nothing is recorded in the session log.

use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};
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
    check_profile_with_timeout(config, profile, state_dir, secrets, TIMEOUT).await
}

async fn check_profile_with_timeout(config: &Config, profile: &str, state_dir: &Path, secrets: &dyn SecretStore, timeout: Duration) -> CheckResult {
    let started = Instant::now();
    let mut out = CheckResult { at: now(), ..Default::default() };
    let agent = OnceLock::new();
    let result = tokio::time::timeout(timeout, run(config, profile, state_dir, secrets, &mut out, &agent)).await;
    if result.is_err() {
        stop(&agent).await;
    }
    match result {
        Ok(Ok(())) => out.ok = true,
        Ok(Err(e)) => out.error = Some(e),
        Err(_) => {
            out.error = Some(plyfold_i18n::tr!(
                "{} 秒以内に応答が完了しませんでした",
                "The response did not finish within {} seconds",
                "{} 秒后响应仍未结束",
                "La respuesta no terminó en {} segundos",
                "A resposta não terminou em {} segundos",
                "La réponse ne s'est pas terminée en {} secondes",
                "응답이 {0}초 이내에 완료되지 않았습니다",
                "Ответ не был получен в течение {0} секунд",
                timeout.as_secs()
            ))
        }
    }
    out.total_ms = started.elapsed().as_millis() as u64;
    out.at = now();
    out
}

/// The agent of a check that ran out of time. Dropping it alone leaves what it started behind on Windows
async fn stop(agent: &OnceLock<Arc<AcpClient>>) {
    if let Some(client) = agent.get() {
        client.shutdown().await;
    }
}

/// `agent` gets the agent once it is connected, for a caller that stops waiting
async fn run(
    config: &Config,
    profile: &str,
    state_dir: &Path,
    secrets: &dyn SecretStore,
    out: &mut CheckResult,
    agent: &OnceLock<Arc<AcpClient>>,
) -> Result<(), String> {
    let cwd = state_dir.join("check");
    std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
    let resolved = config.resolve(profile, state_dir, &cwd, secrets).map_err(|e| e.to_string())?;
    let (client, mut rx) = AcpClient::connect(&resolved.spawn, None).await.map_err(|e| e.to_string())?;
    let client = agent.get_or_init(|| Arc::new(client)).clone();

    let result = async {
        let (mcp, _) = plyfold_profile::prepare_mcp(&resolved.mcp, client.supports_mcp_http(), client.supports_mcp_sse());
        let r = client.new_session(&cwd, mcp).await.map_err(|e| e.to_string())?;
        let sid = r.session_id.0.to_string();
        let info = Arc::new(Mutex::new(SessionInfo::default()));
        info.lock().unwrap().apply_session_response(&serde_json::to_value(&r).unwrap_or_default());

        let text = Arc::new(Mutex::new(String::new()));
        let first = Arc::new(Mutex::new(None::<Instant>));
        let reader = {
            // The reader must not keep the client: a timed-out check drops `run` without `shutdown`,
            // and a strong clone here would leave the agent process running
            let (client, info, text, first) = (Arc::downgrade(&client), info.clone(), text.clone(), first.clone());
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
                            let Some(client) = client.upgrade() else { break };
                            let _ = client.respond_permission(request_id, None).await;
                        }
                        AgentMessage::OtherRequest { request_id, .. } => {
                            let Some(client) = client.upgrade() else { break };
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
                "応答のテキストを受信できませんでした",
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
    let agent = OnceLock::new();
    let read = tokio::time::timeout(TIMEOUT, read_options(config, profile, state_dir, secrets, &agent)).await;
    if read.is_err() {
        stop(&agent).await;
    }
    match read {
        Ok(result) => result,
        Err(_) => Err(plyfold_i18n::tr!(
            "エージェントが {} 秒以内に応答しませんでした",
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

async fn read_options(
    config: &Config,
    profile: &str,
    state_dir: &Path,
    secrets: &dyn SecretStore,
    agent: &OnceLock<Arc<AcpClient>>,
) -> Result<SessionInfo, String> {
    let cwd = state_dir.join("check");
    std::fs::create_dir_all(&cwd).map_err(|e| e.to_string())?;
    let resolved = config.resolve(profile, state_dir, &cwd, secrets).map_err(|e| e.to_string())?;
    let (client, mut rx) = AcpClient::connect(&resolved.spawn, None).await.map_err(|e| e.to_string())?;
    let client = agent.get_or_init(|| Arc::new(client));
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::sync::OnceLock;

    use plyfold_profile::MemoryStore;

    fn mock_agent() -> PathBuf {
        static PATH: OnceLock<PathBuf> = OnceLock::new();
        PATH.get_or_init(|| {
            let ok = Command::new(env!("CARGO")).args(["build", "-q", "-p", "plyfold-acp", "--bin", "plyfold-mock-agent"]).status().unwrap().success();
            assert!(ok, "failed to build the mock agent");
            let target = std::env::var("CARGO_TARGET_DIR").map(PathBuf::from).unwrap_or_else(|_| Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target"));
            let exe = target.join(format!("debug/plyfold-mock-agent{}", std::env::consts::EXE_SUFFIX));
            if cfg!(windows) { exe } else { exe.canonicalize().unwrap() }
        })
        .clone()
    }

    fn process_alive(pid: u32) -> bool {
        #[cfg(unix)]
        {
            Command::new("kill").args(["-0", &pid.to_string()]).stdout(Stdio::null()).stderr(Stdio::null()).status().map(|s| s.success()).unwrap_or(false)
        }
        #[cfg(windows)]
        {
            let Ok(out) = Command::new("tasklist").args(["/FI", &format!("PID eq {pid}"), "/NH"]).output() else { return false };
            String::from_utf8_lossy(&out.stdout).contains(&pid.to_string())
        }
    }

    fn stop_process(pid: u32) {
        #[cfg(unix)]
        {
            let _ = Command::new("kill").args(["-9", &pid.to_string()]).status();
        }
        #[cfg(windows)]
        {
            let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).status();
        }
    }

    /// An unresponsive agent must not outlive a timed-out connection test
    #[tokio::test]
    async fn a_timed_out_check_stops_the_agent() {
        let state = tempfile::tempdir().unwrap();
        let pidfile = state.path().join("agent.pid");
        let toml = format!(
            r#"
[agents.mock]
command = '{mock_path}'
env = {{ MOCK_HANG = "1", MOCK_PID_FILE = '{pidfile}' }}

[profiles.mock]
agent = "mock"
"#,
            mock_path = mock_agent().display(),
            pidfile = pidfile.display()
        );
        let config = Config::from_toml(&toml).unwrap();
        let secrets = MemoryStore::default();
        // On a busy computer the agent may not have started within the first time given
        for seconds in [5, 15, 40] {
            let result = check_profile_with_timeout(&config, "mock", state.path(), &secrets, Duration::from_secs(seconds)).await;
            assert!(!result.ok, "the hung agent should not pass the check");
            assert!(result.error.is_some(), "a timed-out check reports an error");
            if pidfile.exists() {
                break;
            }
        }

        let pid: u32 = std::fs::read_to_string(&pidfile).expect("the mock agent wrote its pid").trim().parse().unwrap();
        let mut gone = false;
        for _ in 0..40 {
            if !process_alive(pid) {
                gone = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if !gone {
            stop_process(pid);
        }
        assert!(gone, "the agent process {pid} was still running after the check timed out");
    }
}
