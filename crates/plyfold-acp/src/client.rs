//! Typed ACP client (v1)

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use agent_client_protocol_schema::ProtocolVersion;
use agent_client_protocol_schema::v1::{
    CancelNotification, ClientCapabilities, ContentBlock, FileSystemCapabilities, ForkSessionRequest, ForkSessionResponse, Implementation, InitializeRequest,
    InitializeResponse, ListSessionsRequest, ListSessionsResponse, LoadSessionRequest, McpServer, NewSessionRequest, NewSessionResponse, PromptRequest,
    PromptResponse, RequestPermissionOutcome, RequestPermissionRequest, RequestPermissionResponse, SelectedPermissionOutcome, SessionId, SessionInfo,
    SessionNotification, SessionUpdate, SetSessionModeRequest, TextContent,
};
use agent_client_protocol_schema::v1::{ElicitationCapabilities, ElicitationFormCapabilities, SubagentCapabilities};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::mpsc;

use crate::transport::{AcpError, Connection, FrameSink, Incoming, SpawnSpec};

pub const INIT_TIMEOUT: Duration = Duration::from_secs(180); // allow for npx's first-run download
pub const SESSION_TIMEOUT: Duration = Duration::from_secs(120);
/// Signing in may wait for the person to finish in a browser
pub const AUTH_TIMEOUT: Duration = Duration::from_secs(300);
/// The auth method that reuses the login a CLI already has
const SAVED_LOGIN: &str = "oauth-personal";
/// The auth method that uses `GEMINI_API_KEY` from the agent's environment, and that variable
const KEY_LOGIN: &str = "gemini-api-key";
const GEMINI_KEY: &str = "GEMINI_API_KEY";
const STEERING_METHOD: &str = "_session/steering";
const STEERING_TIMEOUT: Duration = Duration::from_secs(30);
/// Claude Code's Ctrl+B. The adapter has no release with it yet (agentclientprotocol/claude-agent-acp#1529)
const BACKGROUND_METHOD: &str = "_session/async_task/background";

/// Optional client capabilities negotiated during `initialize`.
#[derive(Debug, Clone, Copy, Default)]
pub struct ClientFeatures {
    pub forms: bool,
    pub background_tasks: bool,
    pub subagents: bool,
}

/// Notifications and requests from the agent, in a form that is easy to handle
#[derive(Debug, Clone)]
pub enum AgentMessage {
    /// A raw session/update, with a typed value for valid subagent updates.
    Update { session_id: String, typed: Option<Box<SessionUpdate>>, raw: Value },
    /// session/request_permission. Answer it with `respond_permission`
    PermissionRequest { request_id: Value, request: Box<RequestPermissionRequest> },
    /// Any other request (fs/*, terminal/*, ...). The agent waits until it gets an answer, so the
    /// receiver must always reply, e.g. with `respond_unsupported`
    OtherRequest { request_id: Value, method: String, params: Value },
    /// Any other notification (auth/status_update, ...)
    OtherNotification { method: String, params: Value },
    /// The process exited
    Closed,
}

#[derive(Debug, Clone)]
pub struct TurnResult {
    pub response: PromptResponse,
    /// The raw response JSON (for fields the types do not cover yet, such as `usage`)
    pub raw: Value,
    pub barrier: u64,
}

impl TurnResult {
    /// A turn cancelled before its prompt was sent: what the agent would have answered to a cancel
    pub fn cancelled() -> Self {
        let raw = json!({ "stopReason": "cancelled" });
        let response = PromptResponse::deserialize(&raw).expect("a cancelled prompt response");
        Self { response, raw, barrier: 0 }
    }
}

pub struct AcpClient {
    conn: Arc<Connection>,
    pub init: InitializeResponse,
    /// The agent was started with a Gemini API key in its environment (a profile that uses a key)
    has_gemini_key: bool,
}

impl AcpClient {
    /// Spawns the agent and completes initialize
    pub async fn connect(spec: &SpawnSpec, sink: Option<FrameSink>) -> Result<(Self, mpsc::UnboundedReceiver<AgentMessage>), AcpError> {
        Self::connect_with_features(spec, sink, ClientFeatures::default()).await
    }

    pub async fn connect_with_features(
        spec: &SpawnSpec,
        sink: Option<FrameSink>,
        features: ClientFeatures,
    ) -> Result<(Self, mpsc::UnboundedReceiver<AgentMessage>), AcpError> {
        let (conn, raw_rx) = Connection::spawn(spec, sink).await?;
        let (tx, rx) = mpsc::unbounded_channel();
        tokio::spawn(translate(raw_rx, tx));

        let mut capabilities = ClientCapabilities::new()
            // The agent reads and writes files in the worktree itself
            .fs(FileSystemCapabilities::new().read_text_file(false).write_text_file(false))
            .terminal(false)
            .elicitation(features.forms.then(|| ElicitationCapabilities::new().form(ElicitationFormCapabilities::new())))
            .subagents(features.subagents.then(SubagentCapabilities::new));
        if features.background_tasks {
            // Claude ACP v1's opt-in stream for background work, including Monitor lifecycle events.
            capabilities.meta = Some(serde_json::Map::from_iter([("jetbrains".into(), json!({ "air": { "version": 1, "capabilities": ["asyncTasks"] } }))]));
        }
        let req = InitializeRequest::new(ProtocolVersion::V1)
            .client_capabilities(capabilities)
            .client_info(Implementation::new("plyfold", env!("CARGO_PKG_VERSION")).title("Plyfold"));
        let init = match conn.request::<_, InitializeResponse>("initialize", &req, Some(INIT_TIMEOUT)).await {
            Ok(r) => r,
            Err(e) => {
                conn.kill().await;
                return Err(e);
            }
        };
        let has_gemini_key = spec.env_set.iter().any(|(k, v)| k == GEMINI_KEY && !v.is_empty());
        Ok((Self { conn, init, has_gemini_key }, rx))
    }

    pub fn connection(&self) -> &Arc<Connection> {
        &self.conn
    }

    pub fn supports_load_session(&self) -> bool {
        self.init.agent_capabilities.load_session
    }

    /// Whether the agent advertises `sessionCapabilities.fork` (`session/fork` is still marked unstable in the schema)
    pub fn supports_fork(&self) -> bool {
        self.init.agent_capabilities.session_capabilities.fork.is_some()
    }

    /// Whether the agent advertises `sessionCapabilities.list` (`session/list`)
    pub fn supports_list(&self) -> bool {
        self.init.agent_capabilities.session_capabilities.list.is_some()
    }

    /// Whether prompts may contain image blocks (if not, images are passed as file links)
    pub fn supports_images(&self) -> bool {
        self.init.agent_capabilities.prompt_capabilities.image
    }

    pub fn supports_steering(&self) -> bool {
        if self.init.meta.as_ref().and_then(|meta| meta.get("steering")).and_then(|steering| steering["supported"].as_bool()) != Some(true) {
            return false;
        }
        // These adapters advertised steering before they could leave an idle prompt with the client.
        let Some(info) = &self.init.agent_info else { return true };
        let minimum = match info.name.as_str() {
            "@agentclientprotocol/claude-agent-acp" | "claude-agent-acp" => (0, 64),
            "@agentclientprotocol/codex-acp" | "codex-acp" => (2, 4),
            _ => return true,
        };
        let mut version = info.version.split('.');
        version.next().and_then(|major| Some((major.parse::<u32>().ok()?, version.next()?.parse::<u32>().ok()?))).is_some_and(|version| version >= minimum)
    }

    /// The agent accepts HTTP MCP servers (`mcpCapabilities.http`)
    pub fn supports_mcp_http(&self) -> bool {
        self.init.agent_capabilities.mcp_capabilities.http
    }

    /// The agent accepts SSE MCP servers (`mcpCapabilities.sse`)
    pub fn supports_mcp_sse(&self) -> bool {
        self.init.agent_capabilities.mcp_capabilities.sse
    }

    pub async fn authenticate(&self, method_id: &str) -> Result<(), AcpError> {
        self.conn.request_raw("authenticate", serde_json::json!({ "methodId": method_id }), Some(AUTH_TIMEOUT)).await.map(|_| ())
    }

    /// When a request was refused for want of authentication, sign in the way the agent's setup allows and say the
    /// request may be sent again: with the key when the profile has one (`gemini-api-key`), otherwise with the saved
    /// Google login (`oauth-personal`: Gemini CLI, Antigravity), which opens a browser only when there is none. Other
    /// methods need a choice, so for those the original error stands
    async fn recover_auth(&self, error: AcpError) -> Result<(), AcpError> {
        let listed = |id: &str| self.init.auth_methods.iter().any(|m| m.id().0.as_ref() == id);
        let method = if self.has_gemini_key && listed(KEY_LOGIN) {
            KEY_LOGIN
        } else if listed(SAVED_LOGIN) {
            SAVED_LOGIN
        } else {
            return Err(error);
        };
        if error.rpc_code() != Some(AcpError::AUTH_REQUIRED) {
            return Err(error);
        }
        self.authenticate(method).await.map_err(|_| error)
    }

    pub async fn new_session(&self, cwd: &Path, mcp_servers: Vec<McpServer>) -> Result<NewSessionResponse, AcpError> {
        self.new_session_with(cwd, mcp_servers, None).await
    }

    /// session/new with `meta` as the request's `_meta` (options for the agent's own extensions)
    pub async fn new_session_with(&self, cwd: &Path, mcp_servers: Vec<McpServer>, meta: Option<&Value>) -> Result<NewSessionResponse, AcpError> {
        let mut req = NewSessionRequest::new(cwd);
        if !mcp_servers.is_empty() {
            req = req.mcp_servers(mcp_servers);
        }
        let req = with_meta(serde_json::to_value(&req).expect("serialize"), meta);
        match self.conn.request("session/new", &req, Some(SESSION_TIMEOUT)).await {
            Err(e) => {
                self.recover_auth(e).await?;
                self.conn.request("session/new", &req, Some(SESSION_TIMEOUT)).await
            }
            ok => ok,
        }
    }

    /// Forks an existing session into a new one with the same conversation context.
    /// Returns (response JSON, barrier). The agent does not resend the history.
    /// `mcp_servers` replaces the forked session's list, the same way session/new does.
    /// `meta`: the request's `_meta`, as in new_session_with
    pub async fn fork_session(&self, session_id: &str, cwd: &Path, mcp_servers: Vec<McpServer>, meta: Option<&Value>) -> Result<(Value, u64), AcpError> {
        let mut req = ForkSessionRequest::new(session_id.to_string(), cwd);
        if !mcp_servers.is_empty() {
            req = req.mcp_servers(mcp_servers);
        }
        let params = with_meta(serde_json::to_value(&req).expect("serialize"), meta);
        let (v, barrier) = self.conn.request_with_barrier("session/fork", params, Some(SESSION_TIMEOUT)).await?;
        let _ = ForkSessionResponse::deserialize(&v).map_err(|source| AcpError::Decode { method: "session/fork".into(), source })?;
        Ok((v, barrier))
    }

    /// Sessions the agent already has for this directory. Follows `nextCursor` until it stops or repeats.
    /// The caller checks `supports_list` first; a missing method comes back as an RPC error.
    pub async fn list_sessions(&self, cwd: &Path) -> Result<Vec<SessionInfo>, AcpError> {
        let mut cursor: Option<String> = None;
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for _ in 0..32 {
            let mut req = ListSessionsRequest::new().cwd(cwd.to_path_buf());
            if let Some(c) = cursor.clone() {
                req = req.cursor(c);
            }
            let page: ListSessionsResponse = self.conn.request("session/list", &req, Some(SESSION_TIMEOUT)).await?;
            out.extend(page.sessions);
            match page.next_cursor {
                Some(next) if !next.is_empty() && seen.insert(next.clone()) => cursor = Some(next),
                _ => break,
            }
        }
        Ok(out)
    }

    /// Reopens an existing session. The history is replayed as session/update notifications.
    /// Returns (response JSON, barrier). The response may contain configOptions and modes
    /// `meta`: the request's `_meta`, as in new_session_with
    pub async fn load_session(&self, session_id: &str, cwd: &Path, mcp_servers: Vec<McpServer>, meta: Option<&Value>) -> Result<(Value, u64), AcpError> {
        let mut req = LoadSessionRequest::new(SessionId::new(session_id), cwd);
        if !mcp_servers.is_empty() {
            req = req.mcp_servers(mcp_servers);
        }
        let req = with_meta(serde_json::to_value(req).expect("serialize"), meta);
        match self.conn.request_with_barrier("session/load", req.clone(), Some(SESSION_TIMEOUT)).await {
            Err(e) => {
                self.recover_auth(e).await?;
                self.conn.request_with_barrier("session/load", req, Some(SESSION_TIMEOUT)).await
            }
            ok => ok,
        }
    }

    /// Changes a config option (model, effort, mode, ...). Returns the updated configOptions as raw JSON
    pub async fn set_config_option(&self, session_id: &str, config_id: &str, value: &str) -> Result<Value, AcpError> {
        let v = self
            .conn
            .request_raw(
                "session/set_config_option",
                serde_json::json!({ "sessionId": session_id, "configId": config_id, "value": value }),
                Some(SESSION_TIMEOUT),
            )
            .await?;
        Ok(v["configOptions"].clone())
    }

    pub async fn set_mode(&self, session_id: &str, mode_id: &str) -> Result<(), AcpError> {
        self.conn
            .request_raw(
                "session/set_mode",
                serde_json::to_value(SetSessionModeRequest::new(SessionId::new(session_id), mode_id.to_string())).expect("serialize"),
                Some(SESSION_TIMEOUT),
            )
            .await
            .map(|_| ())
    }

    /// Runs one turn and returns only when it ends (to interrupt, call `cancel` from another task).
    /// `barrier` is the count of notifications (AgentMessage) belonging to this turn. Process received
    /// AgentMessages up to that count before handling the end of the turn, so the last message is not lost
    pub async fn prompt(&self, session_id: &str, text: &str) -> Result<TurnResult, AcpError> {
        self.prompt_blocks(session_id, vec![ContentBlock::Text(TextContent::new(text))]).await
    }

    /// Sends image and file-link blocks in addition to text
    pub async fn prompt_blocks(&self, session_id: &str, blocks: Vec<ContentBlock>) -> Result<TurnResult, AcpError> {
        let req = PromptRequest::new(SessionId::new(session_id), blocks);
        let params = serde_json::to_value(req).expect("serialize");
        let (v, barrier) = self.conn.request_with_barrier("session/prompt", params, None).await?;
        let response = PromptResponse::deserialize(&v).map_err(|source| AcpError::Decode { method: "session/prompt".into(), source })?;
        Ok(TurnResult { response, raw: v, barrier })
    }

    /// A missing barrier means the agent left the input with the client.
    pub async fn steer(&self, session_id: &str, blocks: &[ContentBlock]) -> Result<Option<u64>, AcpError> {
        #[derive(serde::Deserialize)]
        #[serde(tag = "outcome", rename_all = "camelCase")]
        enum Outcome {
            Injected,
            PromptRequired,
        }

        let params = json!({
            "sessionId": session_id,
            "prompt": blocks,
            "_meta": { "steering": { "idleBehavior": "promptRequired" } },
        });
        let (value, barrier) = match self.conn.request_with_barrier(STEERING_METHOD, params, Some(STEERING_TIMEOUT)).await {
            Err(e) if e.rpc_code() == Some(AcpError::METHOD_NOT_FOUND) => return Ok(None),
            result => result?,
        };
        let outcome = serde_json::from_value(value).map_err(|source| AcpError::Decode { method: STEERING_METHOD.into(), source })?;
        Ok(match outcome {
            Outcome::Injected => Some(barrier),
            Outcome::PromptRequired => None,
        })
    }

    /// Let a running command go on in the background. False when no such command runs, None when the agent cannot do it
    pub async fn background(&self, session_id: &str, tool_call_id: &str) -> Result<Option<bool>, AcpError> {
        let params = json!({ "sessionId": session_id, "toolCallId": tool_call_id });
        match self.conn.request_with_barrier(BACKGROUND_METHOD, params, Some(STEERING_TIMEOUT)).await {
            Err(e) if e.rpc_code() == Some(AcpError::METHOD_NOT_FOUND) => Ok(None),
            result => Ok(Some(result?.0["backgrounded"].as_bool().unwrap_or(false))),
        }
    }

    pub async fn cancel(&self, session_id: &str) -> Result<(), AcpError> {
        self.conn.notify("session/cancel", &CancelNotification::new(SessionId::new(session_id))).await
    }

    /// A None option_id is treated as a cancel
    pub async fn respond_permission(&self, request_id: Value, option_id: Option<&str>) -> Result<(), AcpError> {
        let outcome = match option_id {
            Some(id) => RequestPermissionOutcome::Selected(SelectedPermissionOutcome::new(id.to_string())),
            None => RequestPermissionOutcome::Cancelled,
        };
        let v = serde_json::to_value(RequestPermissionResponse::new(outcome)).expect("serialize");
        self.conn.respond(request_id, v).await
    }

    pub async fn respond_unsupported(&self, request_id: Value) -> Result<(), AcpError> {
        self.conn.respond_error(request_id, AcpError::METHOD_NOT_FOUND, "not supported by plyfold").await
    }

    pub async fn shutdown(&self) {
        self.conn.kill().await;
    }
}

async fn translate(mut raw: mpsc::UnboundedReceiver<Incoming>, tx: mpsc::UnboundedSender<AgentMessage>) {
    while let Some(msg) = raw.recv().await {
        let out = match msg {
            Incoming::Notification { method, params } if method == "session/update" => {
                let session_id = params["sessionId"].as_str().unwrap_or_default().to_string();
                let typed = if params["update"]["sessionUpdate"] == "subagent_update" {
                    SessionNotification::deserialize(&params).ok().map(|n| Box::new(n.update))
                } else {
                    None
                };
                AgentMessage::Update { session_id, typed, raw: params }
            }
            Incoming::Notification { method, params } => AgentMessage::OtherNotification { method, params },
            Incoming::Request { id, method, params } if method == "session/request_permission" => match RequestPermissionRequest::deserialize(&params) {
                Ok(request) => AgentMessage::PermissionRequest { request_id: id, request: Box::new(request) },
                Err(_) => AgentMessage::OtherRequest { request_id: id, method, params },
            },
            Incoming::Request { id, method, params } => AgentMessage::OtherRequest { request_id: id, method, params },
            Incoming::Closed => AgentMessage::Closed,
        };
        let closed = matches!(out, AgentMessage::Closed);
        if tx.send(out).is_err() || closed {
            break;
        }
    }
}

/// A request with `meta` merged into its `_meta`
fn with_meta(mut req: Value, meta: Option<&Value>) -> Value {
    if let (Some(Value::Object(extra)), Some(obj)) = (meta, req.as_object_mut()) {
        let target = obj.entry("_meta").or_insert_with(|| Value::Object(Default::default()));
        if let Value::Object(target) = target {
            target.extend(extra.clone());
        }
    }
    req
}
