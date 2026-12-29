//! The agent process and newline-delimited JSON-RPC (ACP's stdio transport)

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, Command};
use tokio::sync::{mpsc, oneshot};

use crate::redact::Redactor;

/// Launch an agent CLI without opening a console window on Windows, including PATH launchers such as `npx.cmd`.
pub fn agent_command(program: &str) -> Command {
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let program = which::which(program).map(|path| path.into_os_string()).unwrap_or_else(|_| program.into());
        let mut command = Command::new(program);
        command.creation_flags(CREATE_NO_WINDOW);
        command
    }
    #[cfg(not(windows))]
    {
        Command::new(program)
    }
}

/// How to launch the agent
#[derive(Debug, Clone, Default)]
pub struct SpawnSpec {
    pub command: String,
    pub args: Vec<String>,
    pub cwd: PathBuf,
    pub env_set: Vec<(String, String)>,
    pub env_remove: Vec<String>,
    /// Values that must never appear in logs (keys, etc.)
    pub secrets: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Direction {
    In,
    Out,
}

/// Destination for sent and received messages (e.g. the event log). Values arrive already redacted
pub type FrameSink = Arc<dyn Fn(Direction, &str) + Send + Sync>;

#[derive(Debug, thiserror::Error)]
pub enum AcpError {
    #[error("{}", plyfold_i18n::tr!("RPC エラー {}: {}", "RPC error {}: {}", "RPC 错误 {}：{}", "Error RPC {}: {}", "Erro RPC {}: {}", "Erreur RPC {} : {}", "RPC 오류 {0}: {1}", "Ошибка RPC: {0}: {1}", .code, .message))]
    Rpc { code: i64, message: String, data: Option<Value> },
    #[error("{}", plyfold_i18n::tr!("{} が {} 秒でタイムアウトしました", "{} timed out after {} seconds", "{} 在 {} 秒后超时", "{} agotó el tiempo de espera tras {} segundos", "{} expirou após {} segundos", "{} a expiré après {} secondes", "{0}은 {1}초 후에 시간 초과되었습니다", "{0} зашло в течение {1} секунд", .method, .secs))]
    Timeout { method: String, secs: u64 },
    #[error("{}", plyfold_i18n::tr!("エージェントとの接続が切れました: {}", "Lost the connection to the agent: {}", "与智能体的连接已断开：{}", "Se perdió la conexión con el agente: {}", "A conexão com o agente foi perdida: {}", "Connexion avec l'agent perdue : {}", "에이전트와의 연결이 끊겼습니다: {0}", "Перерыв в связи с агентом: {0}", .0))]
    Closed(String),
    #[error("{}", plyfold_i18n::tr!("エージェントを起動できません（{}）: {}", "Cannot start the agent ({}): {}", "无法启动智能体（{}）：{}", "No se puede iniciar el agente ({}): {}", "Não é possível iniciar o agente ({}): {}", "Impossible de démarrer l'agent ({}) : {}", "에이전트({})를 시작할 수 없습니다: {}", "Не удалось запустить агента ({}): {}", .command, .source))]
    Spawn { command: String, source: std::io::Error },
    #[error("{}", plyfold_i18n::tr!("応答の形式が想定と違います（{}）: {}", "Unexpected response format ({}): {}", "响应格式与预期不符（{}）：{}", "Formato de respuesta inesperado ({}): {}", "Formato de resposta inesperado ({}): {}", "Format de réponse inattendu ({}) : {}", "예상치 못한 응답 형식({0}): {1}", "Неожиданный формат ответа ({0}): {1}", .method, .source))]
    Decode { method: String, source: serde_json::Error },
    #[error("{}", plyfold_i18n::tr!("書き込みに失敗しました: {}", "Write failed: {}", "写入失败：{}", "Error de escritura: {}", "Falha na gravação: {}", "Échec de l'écriture : {}", "실패했습니다: {0}", "Ошибка при записи: {0}", .0))]
    Io(#[from] std::io::Error),
}

impl AcpError {
    pub const METHOD_NOT_FOUND: i64 = -32601;
    pub const AUTH_REQUIRED: i64 = -32000;

    pub fn rpc_code(&self) -> Option<i64> {
        match self {
            Self::Rpc { code, .. } => Some(*code),
            _ => None,
        }
    }
}

/// Something received from the agent
#[derive(Debug, Clone)]
pub enum Incoming {
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    Notification {
        method: String,
        params: Value,
    },
    /// The process's stdout closed (it exited)
    Closed,
}

/// A response, plus the number of requests and notifications received from the agent up to that point (the barrier)
type Pending = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<(Value, u64), AcpError>>>>>;

const STDERR_TAIL: usize = 200;

pub struct Connection {
    stdin: tokio::sync::Mutex<ChildStdin>,
    next_id: AtomicU64,
    pending: Pending,
    child: tokio::sync::Mutex<Child>,
    redactor: Arc<Redactor>,
    sink: Option<FrameSink>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
}

impl Connection {
    pub async fn spawn(spec: &SpawnSpec, sink: Option<FrameSink>) -> Result<(Arc<Self>, mpsc::UnboundedReceiver<Incoming>), AcpError> {
        let redactor = Arc::new(Redactor::new(spec.secrets.clone()));

        // An agent npx has already installed runs directly, so npx does not sit beside it for the whole session
        #[cfg(unix)]
        let direct = crate::npx::cache_dir(&spec.env_set).and_then(|cache| crate::npx::direct(&spec.command, &spec.args, &cache));
        #[cfg(not(unix))]
        let direct: Option<crate::npx::Direct> = None;
        let (program, args) = match &direct {
            Some(d) => ("node", d.args.as_slice()),
            None => (spec.command.as_str(), spec.args.as_slice()),
        };
        let mut cmd = agent_command(program);
        cmd.args(args).current_dir(&spec.cwd).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
        // Its own process group, so that closing ends what it started too (npx runs node, which runs the agent's
        // server and MCP servers); ending only the first process would leave the rest running and holding locks
        #[cfg(unix)]
        cmd.process_group(0);
        for var in &spec.env_remove {
            cmd.env_remove(var);
        }
        for (k, v) in &spec.env_set {
            cmd.env(k, v);
        }
        // npx puts the package's own bin directory first on PATH; keep that for what the agent starts
        if let Some(d) = &direct {
            let path = spec
                .env_set
                .iter()
                .find(|(k, _)| k == "PATH")
                .map(|(_, v)| std::ffi::OsString::from(v))
                .or_else(|| std::env::var_os("PATH"))
                .unwrap_or_default();
            let mut dirs = vec![d.bin_dir.clone()];
            dirs.extend(std::env::split_paths(&path));
            if let Ok(joined) = std::env::join_paths(dirs) {
                cmd.env("PATH", joined);
            }
        }
        let mut child = cmd.spawn().map_err(|source| AcpError::Spawn { command: spec.command.clone(), source })?;

        let stdin = child.stdin.take().expect("stdin is piped");
        let stdout = child.stdout.take().expect("stdout is piped");
        let stderr = child.stderr.take().expect("stderr is piped");

        let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
        {
            let tail = stderr_tail.clone();
            let redactor = redactor.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stderr);
                let mut buf = Vec::new();
                loop {
                    let line = match read_line_capped(&mut reader, &mut buf, MAX_STDERR_LINE).await {
                        Ok(LineRead::Line) => String::from_utf8_lossy(&buf).into_owned(),
                        // Only the part kept is shown
                        Ok(LineRead::TooLong) => format!("{}…", String::from_utf8_lossy(&buf)),
                        Ok(LineRead::End) | Err(_) => break,
                    };
                    let redacted = redactor.redact(&line).into_owned();
                    let mut t = tail.lock().unwrap();
                    if t.len() == STDERR_TAIL {
                        t.pop_front();
                    }
                    t.push_back(redacted);
                }
            });
        }

        let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
        let delivered = Arc::new(AtomicU64::new(0));
        let (tx, rx) = mpsc::unbounded_channel();
        {
            let pending = pending.clone();
            let delivered = delivered.clone();
            let redactor = redactor.clone();
            let sink = sink.clone();
            let tail = stderr_tail.clone();
            tokio::spawn(async move {
                let mut reader = BufReader::new(stdout);
                let mut buf = Vec::new();
                loop {
                    match read_line_capped(&mut reader, &mut buf, MAX_FRAME).await {
                        Ok(LineRead::Line) => {}
                        Ok(LineRead::End) | Err(_) => break,
                        // A message this large is not one Plyfold can hold: the connection ends rather than the app
                        Ok(LineRead::TooLong) => {
                            tracing::warn!("the agent sent a line over {} MiB; closing the connection", MAX_FRAME >> 20);
                            tail.lock().unwrap().push_back(plyfold_i18n::tr!(
                                "（エージェントが {} MiB を超える 1 行を送ったので、接続を閉じました）",
                                "(the agent sent a line over {} MiB, so the connection was closed)",
                                "（智能体发送了超过 {} MiB 的一行，因此已关闭连接）",
                                "(el agente envió una línea de más de {} MiB, por lo que se cerró la conexión)",
                                "(o agente enviou uma linha com mais de {} MiB, portanto a conexão foi encerrada)",
                                "(l'agent a envoyé une ligne de plus de {} MiB, la connexion a donc été fermée)",
                                "(에이전트가 {0} MiB 크기의 데이터를 전송했기 때문에 연결이 종료되었습니다.)",
                                "Агент отправил файл размером {0} МБ, поэтому соединение было закрыто.",
                                MAX_FRAME >> 20
                            ));
                            break;
                        }
                    }
                    {
                        let line = String::from_utf8_lossy(&buf);
                        if !line.trim().is_empty() {
                            if let Some(sink) = &sink {
                                sink(Direction::In, &redactor.redact(&line));
                            }
                            match serde_json::from_str::<Value>(&line) {
                                Ok(msg) => dispatch(msg, &pending, &tx, &delivered),
                                Err(_) => tracing::warn!("received a non-JSON line: {}", redactor.redact(&line)),
                            }
                        }
                    }
                    if buf.capacity() > 256 * 1024 {
                        buf.clear();
                        buf.shrink_to(64 * 1024);
                    }
                }
                for (_, waiter) in pending.lock().unwrap().drain() {
                    let _ = waiter.send(Err(AcpError::Closed(plyfold_i18n::tr!(
                        "プロセスが終了しました",
                        "the process exited",
                        "进程已退出",
                        "el proceso finalizó",
                        "o processo foi encerrado",
                        "le processus s'est terminé",
                        "프로세스가 종료되었습니다",
                        "Процесс завершился"
                    ))));
                }
                let _ = tx.send(Incoming::Closed);
            });
        }

        let conn = Arc::new(Self {
            stdin: tokio::sync::Mutex::new(stdin),
            next_id: AtomicU64::new(0),
            pending,
            child: tokio::sync::Mutex::new(child),
            redactor,
            sink,
            stderr_tail,
        });
        Ok((conn, rx))
    }

    async fn send(&self, msg: Value) -> Result<(), AcpError> {
        let mut stdin = self.stdin.lock().await;
        write_outgoing_frame(&mut *stdin, &msg, &self.redactor, self.sink.as_ref()).await
    }

    pub async fn request_raw(&self, method: &str, params: Value, timeout: Option<Duration>) -> Result<Value, AcpError> {
        self.request_with_barrier(method, params, timeout).await.map(|(v, _)| v)
    }

    /// Returns a "barrier" along with the response: the number of requests and notifications handed out as
    /// `Incoming` by the time the response arrived. If the receiver processes that many, nothing sent before the response is lost
    pub async fn request_with_barrier(&self, method: &str, params: Value, timeout: Option<Duration>) -> Result<(Value, u64), AcpError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        if let Err(e) = self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})).await {
            self.pending.lock().unwrap().remove(&id);
            return Err(e);
        }
        let wait = async {
            rx.await.unwrap_or_else(|_| {
                Err(AcpError::Closed(plyfold_i18n::tr!(
                    "応答を受け取れませんでした",
                    "no response was received",
                    "未收到响应",
                    "no se recibió respuesta",
                    "nenhuma resposta foi recebida",
                    "aucune réponse reçue",
                    "응답이 전혀 받지 못했습니다",
                    "Никакого ответа не было получено"
                )))
            })
        };
        match timeout {
            None => wait.await,
            Some(d) => match tokio::time::timeout(d, wait).await {
                Ok(r) => r,
                Err(_) => {
                    self.pending.lock().unwrap().remove(&id);
                    Err(AcpError::Timeout { method: method.into(), secs: d.as_secs() })
                }
            },
        }
    }

    pub async fn request<P: Serialize, R: DeserializeOwned>(&self, method: &str, params: &P, timeout: Option<Duration>) -> Result<R, AcpError> {
        let params = serde_json::to_value(params).map_err(|source| AcpError::Decode { method: method.into(), source })?;
        let v = self.request_raw(method, params, timeout).await?;
        serde_json::from_value(v).map_err(|source| AcpError::Decode { method: method.into(), source })
    }

    pub async fn notify<P: Serialize>(&self, method: &str, params: &P) -> Result<(), AcpError> {
        let params = serde_json::to_value(params).map_err(|source| AcpError::Decode { method: method.into(), source })?;
        self.send(json!({"jsonrpc": "2.0", "method": method, "params": params})).await
    }

    pub async fn respond(&self, id: Value, result: Value) -> Result<(), AcpError> {
        self.send(json!({"jsonrpc": "2.0", "id": id, "result": result})).await
    }

    pub async fn respond_error(&self, id: Value, code: i64, message: &str) -> Result<(), AcpError> {
        self.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})).await
    }

    /// The last few hundred lines of stderr (redacted). Used to show why a launch failed
    pub fn stderr_tail(&self) -> Vec<String> {
        self.stderr_tail.lock().unwrap().iter().cloned().collect()
    }

    pub async fn kill(&self) {
        let mut child = self.child.lock().await;
        // On Windows the agent runs under cmd.exe (npx.cmd) and node; ending only the first would leave the rest
        // running, so end the whole process tree
        #[cfg(windows)]
        if let Some(pid) = child.id() {
            use std::os::windows::process::CommandExt as _;
            let _ = std::process::Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).creation_flags(0x0800_0000).status();
        }
        #[cfg(unix)]
        let group = child.id();
        #[cfg(unix)]
        if let Some(pid) = group {
            // Ask the whole group to end first, so agents can release their locks
            signal_group("TERM", pid);
            if tokio::time::timeout(Duration::from_secs(2), child.wait()).await.is_ok() {
                // The leader is gone; make sure nothing it started stays behind
                signal_group("KILL", pid);
                return;
            }
        }
        let _ = child.start_kill();
        let _ = tokio::time::timeout(Duration::from_secs(3), child.wait()).await;
        #[cfg(unix)]
        if let Some(pid) = group {
            signal_group("KILL", pid);
        }
    }
}

impl Drop for Connection {
    /// Dropped without kill (the app quitting, a failed start): end the agent's group all the same
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Ok(child) = self.child.try_lock()
            && let Some(pid) = child.id()
        {
            signal_group("KILL", pid);
        }
    }
}

/// Send a signal to the process group the agent leads (see Connection::spawn)
#[cfg(unix)]
fn signal_group(signal: &str, pgid: u32) {
    let _ = std::process::Command::new("kill")
        .args([&format!("-{signal}"), "--", &format!("-{pgid}")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn dispatch(msg: Value, pending: &Pending, tx: &mpsc::UnboundedSender<Incoming>, delivered: &AtomicU64) {
    let Value::Object(mut obj) = msg else { return };
    let method = match obj.remove("method") {
        Some(Value::String(s)) => Some(s),
        _ => None,
    };
    let id = obj.remove("id");
    match (method, id) {
        (Some(method), Some(id)) => {
            let params = obj.remove("params").unwrap_or(Value::Null);
            delivered.fetch_add(1, Ordering::SeqCst);
            let _ = tx.send(Incoming::Request { id, method, params });
        }
        (Some(method), None) => {
            let params = obj.remove("params").unwrap_or(Value::Null);
            delivered.fetch_add(1, Ordering::SeqCst);
            let _ = tx.send(Incoming::Notification { method, params });
        }
        (None, Some(id)) => {
            let Some(id) = id.as_u64() else { return };
            let Some(waiter) = pending.lock().unwrap().remove(&id) else { return };
            let result = match obj.remove("error") {
                Some(Value::Object(mut err)) => Err(AcpError::Rpc {
                    code: err.get("code").and_then(Value::as_i64).unwrap_or(0),
                    message: match err.remove("message") {
                        Some(Value::String(s)) => s,
                        _ => String::new(),
                    },
                    data: err.remove("data"),
                }),
                Some(_) => Err(AcpError::Rpc { code: 0, message: String::new(), data: None }),
                None => Ok((obj.remove("result").unwrap_or(Value::Null), delivered.load(Ordering::SeqCst))),
            };
            let _ = waiter.send(result);
        }
        (None, None) => {}
    }
}

/// The longest message read from an agent (one JSON line). Large enough for images and long outputs; past it the
/// connection is closed instead of growing memory without end
const MAX_FRAME: usize = 64 << 20;
/// The longest stderr line kept (the rest of it is dropped)
const MAX_STDERR_LINE: usize = 64 << 10;

enum LineRead {
    Line,
    /// `buf` holds the first `max` bytes; the rest of the line is skipped
    TooLong,
    End,
}

/// Read one line (without its newline) into `buf`, keeping at most `max` bytes of it
async fn read_line_capped<R: AsyncBufRead + Unpin>(r: &mut R, buf: &mut Vec<u8>, max: usize) -> std::io::Result<LineRead> {
    buf.clear();
    let mut over = false;
    loop {
        let avail = r.fill_buf().await?;
        if avail.is_empty() {
            return Ok(if over {
                LineRead::TooLong
            } else if buf.is_empty() {
                LineRead::End
            } else {
                LineRead::Line
            });
        }
        let (chunk, done) = match avail.iter().position(|&b| b == b'\n') {
            Some(i) => (&avail[..i], Some(i + 1)),
            None => (avail, None),
        };
        if !over {
            let room = max.saturating_sub(buf.len());
            buf.extend_from_slice(&chunk[..chunk.len().min(room)]);
            over = chunk.len() > room;
        }
        let used = done.unwrap_or(avail.len());
        r.consume(used);
        if done.is_some() {
            if buf.last() == Some(&b'\r') {
                buf.pop();
            }
            return Ok(if over { LineRead::TooLong } else { LineRead::Line });
        }
    }
}

async fn write_outgoing_frame<W: AsyncWrite + Unpin>(writer: &mut W, msg: &Value, redactor: &Redactor, sink: Option<&FrameSink>) -> Result<(), AcpError> {
    let mut line = msg.to_string();
    if let Some(sink) = sink {
        let logged = redact_outgoing_frame(msg, &line, redactor);
        sink(Direction::Out, &logged);
    }
    line.push('\n');
    writer.write_all(line.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

fn redact_outgoing_frame<'a>(msg: &Value, raw_line: &'a str, redactor: &Redactor) -> std::borrow::Cow<'a, str> {
    let has_mcp_credentials = msg.get("params").and_then(|p| p.get("mcpServers")).and_then(Value::as_array).is_some_and(|servers| {
        servers.iter().any(|s| {
            s.get("headers").and_then(Value::as_array).is_some_and(|a| !a.is_empty()) || s.get("env").and_then(Value::as_array).is_some_and(|a| !a.is_empty())
        })
    });
    if !has_mcp_credentials {
        return redactor.redact(raw_line);
    }
    let mut sanitized = msg.clone();
    if let Some(servers) = sanitized.pointer_mut("/params/mcpServers").and_then(Value::as_array_mut) {
        for server in servers {
            for field in ["headers", "env"] {
                if let Some(entries) = server.get_mut(field).and_then(Value::as_array_mut) {
                    for entry in entries {
                        if let Some(obj) = entry.as_object_mut()
                            && obj.contains_key("value")
                        {
                            obj.insert("value".into(), Value::String("***".into()));
                        }
                    }
                }
            }
        }
    }
    std::borrow::Cow::Owned(redactor.redact(&sanitized.to_string()).into_owned())
}

#[cfg(test)]
mod capped_tests {
    use super::*;

    #[tokio::test]
    async fn lines_are_read_up_to_the_cap() {
        let data = b"one\r\ntwo\nthree-is-long\nfour".to_vec();
        let mut r = BufReader::with_capacity(4, &data[..]);
        let mut buf = Vec::new();
        let mut got = Vec::new();
        loop {
            match read_line_capped(&mut r, &mut buf, 8).await.unwrap() {
                LineRead::Line => got.push(String::from_utf8(buf.clone()).unwrap()),
                LineRead::TooLong => got.push(format!("{}…", String::from_utf8(buf.clone()).unwrap())),
                LineRead::End => break,
            }
        }
        assert_eq!(got, ["one", "two", "three-is…", "four"]);
    }

    #[test]
    fn outgoing_mcp_headers_and_env_values_are_structurally_redacted_even_when_short() {
        let msg = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "session/new",
            "params": {
                "cwd": "/tmp",
                "mcpServers": [
                    {
                        "type": "http",
                        "name": "api",
                        "url": "https://mcp.example.com",
                        "headers": [
                            {"name": "Authorization", "value": "Bearer short"},
                            {"name": "X-Key", "value": "abc"}
                        ]
                    },
                    {
                        "name": "db",
                        "command": "/usr/bin/env",
                        "args": [],
                        "env": [
                            {"name": "DB_PASS", "value": "pw"}
                        ]
                    }
                ]
            }
        });
        let raw = msg.to_string();
        let redactor = Redactor::new(vec![]);
        let redacted = redact_outgoing_frame(&msg, &raw, &redactor);
        assert!(!redacted.contains("Bearer short"));
        assert!(!redacted.contains("\"abc\""));
        assert!(!redacted.contains("\"pw\""));
        assert!(redacted.contains("\"Authorization\""));
        assert!(redacted.contains("\"DB_PASS\""));
        assert!(redacted.contains("\"***\""));
    }

    #[tokio::test]
    async fn wire_delivers_raw_mcp_credentials_while_sink_is_redacted() {
        let msg = json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "session/new",
            "params": {
                "cwd": "/tmp",
                "mcpServers": [
                    {
                        "type": "http",
                        "name": "gh",
                        "url": "https://api.githubcopilot.com/mcp/",
                        "headers": [
                            {"name": "Authorization", "value": "Bearer ghp_real_token_12345"},
                            {"name": "X-Short", "value": "ab12"}
                        ]
                    },
                    {
                        "name": "db",
                        "command": "/usr/bin/env",
                        "args": [],
                        "env": [
                            {"name": "DB_PASS", "value": "pw_real_secret_99"}
                        ]
                    }
                ]
            }
        });
        let redactor = Redactor::new(vec!["ghp_real_token_12345".into(), "pw_real_secret_99".into()]);
        let logged = Arc::new(Mutex::new(Vec::<(Direction, String)>::new()));
        let logged_ref = logged.clone();
        let sink: FrameSink = Arc::new(move |dir, line| {
            logged_ref.lock().unwrap().push((dir, line.to_string()));
        });

        let mut wire = Vec::new();
        write_outgoing_frame(&mut wire, &msg, &redactor, Some(&sink)).await.unwrap();

        // Wire output sent to the agent must contain the real credentials verbatim
        let wire_str = String::from_utf8(wire).unwrap();
        assert!(wire_str.ends_with('\n'));
        let wire_json: Value = serde_json::from_str(wire_str.trim_end()).unwrap();
        assert_eq!(wire_json["params"]["mcpServers"][0]["headers"][0]["value"], "Bearer ghp_real_token_12345");
        assert_eq!(wire_json["params"]["mcpServers"][0]["headers"][1]["value"], "ab12");
        assert_eq!(wire_json["params"]["mcpServers"][1]["env"][0]["value"], "pw_real_secret_99");

        // Logged sink frame must have all header and env values structurally masked
        let entries = logged.lock().unwrap();
        assert_eq!(entries.len(), 1);
        assert!(matches!(entries[0].0, Direction::Out));
        let sink_line = &entries[0].1;
        assert!(!sink_line.contains("ghp_real_token_12345"), "{sink_line}");
        assert!(!sink_line.contains("ab12"), "{sink_line}");
        assert!(!sink_line.contains("pw_real_secret_99"), "{sink_line}");
        let sink_json: Value = serde_json::from_str(sink_line).unwrap();
        assert_eq!(sink_json["params"]["mcpServers"][0]["headers"][0]["value"], "***");
        assert_eq!(sink_json["params"]["mcpServers"][0]["headers"][1]["value"], "***");
        assert_eq!(sink_json["params"]["mcpServers"][1]["env"][0]["value"], "***");
    }
}
