//! Mock ACP agent for tests and UI development (spends no tokens)
//!
//! Behavior depends on words in the prompt:
//! - `permission` : asks for permission before writing a file. If allowed, writes `mock-output.txt` and returns a diff
//! - `hang`       : does not finish until session/cancel arrives
//! - `silent`     : stays silent for 3 seconds, then answers (for testing stall detection)
//! - `long command then hang`: runs a command that says nothing for 600 ms, then stays silent until cancelled
//! - `command to background`: runs a command until it is sent to the background (with `MOCK_BACKGROUND=1`)
//! - `mock-turns: [..]` on a line : scripts the session's next turns (fail or answer with a given text)
//! - otherwise    : answers `echo: <prompt>`
//!
//! Environment:
//! - `MOCK_HANG=1`   : every prompt hangs, including ones that do not contain the word `hang`
//! - `MOCK_PID_FILE` : write this process id to the given path at start
//!
//! History is kept in `<cwd>/.plyfold-mock/<sessionId>.jsonl` and replayed on session/load.
//! A pointer in the temp dir lets a later process `session/fork` or `session/list` that id (agents persist sessions outside the worktree).
//! Also reports config options (model / effort / mode) and usage (usage_update, per-turn usage).
//! `initialize` advertises HTTP MCP and not SSE, so a test can tell those apart.

use std::collections::{HashMap, HashSet};
use std::io::Write as _;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::sync::oneshot;

#[derive(Default)]
struct State {
    out: Mutex<()>,
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    cancelled: Mutex<HashSet<String>>,
    steering: Mutex<HashMap<String, oneshot::Sender<String>>>,
    /// The command each session could send to the background: its toolCallId
    foreground: Mutex<HashMap<String, (String, oneshot::Sender<()>)>>,
    cwds: Mutex<HashMap<String, PathBuf>>,
    seq: AtomicU64,
    /// sessionId → (configId → value)
    config: Mutex<HashMap<String, HashMap<String, String>>>,
    used: AtomicU64,
    form_supported: std::sync::atomic::AtomicBool,
    background_tasks_supported: std::sync::atomic::AtomicBool,
    subagents_supported: std::sync::atomic::AtomicBool,
    /// MOCK_AUTH=1: session/new and session/load refuse until `authenticate` has been called
    authed: std::sync::atomic::AtomicBool,
}

/// MOCK_LIST_TOOLS=1: while the session opens, as Claude Code does, ask Plyfold's own server which tools it gives this
/// session, and note the answer in the folder
fn list_roles(params: &Value) {
    if std::env::var("MOCK_LIST_TOOLS").as_deref() != Ok("1") {
        return;
    }
    use std::io::{BufRead as _, Write as _};
    let ask = || {
        let server = params["mcpServers"].as_array()?.iter().find(|s| s["name"] == "plyfold-mailbox")?;
        let arg = |i: usize| server["args"][i].as_str();
        let token = std::fs::read_to_string(arg(4)?).ok()? + arg(3)?;
        let mut socket = std::net::TcpStream::connect(format!("127.0.0.1:{}", arg(1)?)).ok()?;
        writeln!(socket, "{}", json!({"op": "role", "session": arg(2)?, "token": token})).ok()?;
        let mut answer = String::new();
        std::io::BufReader::new(socket).read_line(&mut answer).ok()?;
        Some(answer)
    };
    let answer = ask().unwrap_or_else(|| "no answer\n".into());
    let path = PathBuf::from(params["cwd"].as_str().unwrap_or(".")).join("roles.txt");
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = file.write_all(answer.as_bytes());
    }
}

const CONFIG: &[(&str, &str, &[&str])] = &[
    ("model", "model", &["mock-large", "mock-small"]),
    ("effort", "thought_level", &["low", "medium", "high"]),
    ("mode", "mode", &["default", "plan", "auto", "acceptEdits", "bypassPermissions"]),
];

fn config_options(values: &HashMap<String, String>) -> Value {
    Value::Array(
        CONFIG
            .iter()
            .map(|(id, cat, opts)| {
                json!({
                    "id": id, "name": id, "category": cat, "type": "select",
                    "currentValue": values.get(*id).cloned().unwrap_or_else(|| opts[0].to_string()),
                    "options": opts.iter().map(|o| json!({"value": o, "name": o})).collect::<Vec<_>>()
                })
            })
            .collect(),
    )
}

impl State {
    fn send(&self, v: Value) {
        let _g = self.out.lock().unwrap();
        let mut stdout = std::io::stdout().lock();
        let _ = writeln!(stdout, "{v}");
        let _ = stdout.flush();
    }

    fn history_path(&self, sid: &str) -> Option<PathBuf> {
        let cwd = self.cwds.lock().unwrap().get(sid).cloned()?;
        Some(cwd.join(".plyfold-mock").join(format!("{sid}.jsonl")))
    }

    fn update(&self, sid: &str, update: Value) {
        if let Some(p) = self.history_path(sid) {
            let _ = std::fs::create_dir_all(p.parent().unwrap());
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p) {
                let _ = writeln!(f, "{update}");
            }
        }
        self.send(json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": update}}));
    }

    async fn request(&self, method: &str, params: Value) -> Value {
        self.begin_request(method, params).1.await.unwrap_or(Value::Null)
    }

    fn begin_request(&self, method: &str, params: Value) -> (u64, oneshot::Receiver<Value>) {
        let id = 1_000_000 + self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        (id, rx)
    }

    fn is_cancelled(&self, sid: &str) -> bool {
        self.cancelled.lock().unwrap().contains(sid)
    }

    /// Remember where this session's history file lives, including for a process that starts later
    fn bind(&self, sid: &str, cwd: PathBuf) {
        let pointer = std::env::temp_dir().join("plyfold-mock-sessions").join(sid);
        if let Some(parent) = pointer.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&pointer, cwd.display().to_string());
        self.cwds.lock().unwrap().insert(sid.to_string(), cwd);
    }

    fn known(&self, sid: &str) -> bool {
        self.cwds.lock().unwrap().contains_key(sid) || std::env::temp_dir().join("plyfold-mock-sessions").join(sid).is_file()
    }
}

/// The history file in this directory, or the one recorded when the session was created in another directory
fn history_file(sid: &str, cwd: &std::path::Path) -> Option<PathBuf> {
    let local = cwd.join(".plyfold-mock").join(format!("{sid}.jsonl"));
    if local.is_file() {
        return Some(local);
    }
    let pointer = std::env::temp_dir().join("plyfold-mock-sessions").join(sid);
    let dir = std::fs::read_to_string(pointer).ok()?;
    let path = PathBuf::from(dir.trim()).join(".plyfold-mock").join(format!("{sid}.jsonl"));
    path.is_file().then_some(path)
}

fn same_dir(stored: &str, asked: &std::path::Path) -> bool {
    let stored = PathBuf::from(stored);
    if stored == asked {
        return true;
    }
    match (stored.canonicalize(), asked.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// The first thing the user said, used as the title session/list reports
fn title_of(path: &std::path::Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    for line in text.lines() {
        let Ok(v) = serde_json::from_str::<Value>(line) else { continue };
        if v["sessionUpdate"] != "user_message_chunk" {
            continue;
        }
        let title = v["content"]["text"].as_str().unwrap_or("").trim();
        if !title.is_empty() {
            return Some(title.chars().take(80).collect());
        }
    }
    None
}

/// One turn of a session's script (see `scripted_turn`)
enum Scripted {
    /// The turn fails with this JSON-RPC error message (optionally after waiting `wait_ms` silently)
    Fail { message: String, wait_ms: u64 },
    /// The turn answers with this text
    Answer(String),
}

/// "mock-turns: [..]" on a line of the prompt gives the session's next turns, one each, this one first: `{"fail":
/// "message"}` (with optional `"wait_ms": N`) or `{"answer": "text"}`. Kept in the temp dir, so they outlast the
/// agent process (a workflow's session stops between turns); once they run out, turns behave as usual
fn scripted_turn(sid: &str, text: &str) -> Option<Scripted> {
    let file = std::env::temp_dir().join("plyfold-mock-sessions").join(format!("{sid}.turns"));
    if let Some(line) = text.lines().find_map(|l| l.trim().strip_prefix("mock-turns:")) {
        let _ = std::fs::create_dir_all(file.parent()?);
        let _ = std::fs::write(&file, line.trim());
    }
    let mut turns: Vec<Value> = serde_json::from_str(&std::fs::read_to_string(&file).ok()?).ok()?;
    if turns.is_empty() {
        return None;
    }
    let turn = turns.remove(0);
    let _ = std::fs::write(&file, Value::Array(turns).to_string());
    match (turn["fail"].as_str(), turn["answer"].as_str()) {
        (Some(message), _) => Some(Scripted::Fail { message: message.to_string(), wait_ms: turn["wait_ms"].as_u64().unwrap_or(0) }),
        (_, Some(answer)) => Some(Scripted::Answer(answer.to_string())),
        _ => None,
    }
}

fn text_chunk(kind: &str, text: &str) -> Value {
    json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}})
}

async fn prompt(st: Arc<State>, id: Value, params: Value) {
    let sid = params["sessionId"].as_str().unwrap_or_default().to_string();
    st.cancelled.lock().unwrap().remove(&sid);
    let text: String = params["prompt"].as_array().map(|a| a.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("")).unwrap_or_default();
    st.update(&sid, text_chunk("user_message_chunk", &text));
    let scripted = scripted_turn(&sid, &text);
    if let Some(Scripted::Fail { message, wait_ms }) = &scripted {
        if *wait_ms > 0 {
            tokio::time::sleep(Duration::from_millis(*wait_ms)).await;
        }
        st.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32603, "message": message}}));
        return;
    }

    let stop = if let Some(Scripted::Answer(answer)) = &scripted {
        st.update(&sid, text_chunk("agent_message_chunk", answer));
        "end_turn"
    } else if text == "/context" {
        // As Claude Code answers its local /context command: a Markdown table, no tokens used
        st.update(
            &sid,
            text_chunk(
                "agent_message_chunk",
                "## Context Usage\n\n**Tokens:** 12k / 100k (12%)\n\n### Estimated usage by category\n\n| Category | Tokens | Percentage |\n|----------|--------|------------|\n| System prompt | 2.5k | 2.5% |\n| Messages | 9.5k | 9.5% |\n| Free space | 88k | 88% |\n",
            ),
        );
        "end_turn"
    } else if text == "wait for follow-up" {
        let (tx, rx) = oneshot::channel();
        st.steering.lock().unwrap().insert(sid.clone(), tx);
        st.update(&sid, text_chunk("agent_message_chunk", "ready for follow-up"));
        if let Ok(Ok(text)) = tokio::time::timeout(Duration::from_secs(5), rx).await {
            st.update(&sid, text_chunk("agent_message_chunk", &format!("follow-up: {text}")));
        }
        st.steering.lock().unwrap().remove(&sid);
        "end_turn"
    } else if text == "form question with permission" {
        let (form, perm) = tokio::join!(question(&st, &sid, false), permission_flow(&st, &sid, "edit", "write with permission"));
        if form == "cancelled" || perm == "cancelled" { "cancelled" } else { "end_turn" }
    } else if text.starts_with("form question") {
        question(&st, &sid, text.ends_with("withdraw")).await
    } else if text.starts_with("antigravity question") {
        antigravity_question(&st, &sid, text.ends_with("command")).await
    } else if text == "background monitor" && st.background_tasks_supported.load(Ordering::SeqCst) {
        st.update(
            &sid,
            json!({"sessionUpdate": "async_task_spawned", "asyncTaskId": "monitor-1", "taskType": "monitor",
                   "name": "Monitor", "description": "Wait for a build", "showInTranscript": false, "canStop": false}),
        );
        "end_turn"
    } else if text.starts_with("subagent") {
        subagent_flow(&st, &sid, &text).await
    } else if text == "permission parallel reads" {
        let (first, second) = tokio::join!(permission_flow(&st, &sid, "read", "input-path"), permission_flow(&st, &sid, "read", "second input-path"),);
        if first == "cancelled" || second == "cancelled" { "cancelled" } else { "end_turn" }
    } else if text.contains("permission") {
        let kind = if text.contains("fetch") {
            "fetch"
        } else if text.contains("artifact") {
            "artifact"
        } else if text.contains("git-status") || text.contains("run-test") {
            "execute"
        } else if text.contains("ask-delegate") {
            "delegate"
        } else if text.contains("skill") {
            "other"
        } else if text.contains("read") {
            "read"
        } else {
            "edit"
        };
        let outcome = permission_flow(&st, &sid, kind, &text).await;
        // "… then hang": after the answer, stay silent until cancelled
        if text.contains("then hang") {
            loop {
                tokio::time::sleep(Duration::from_millis(50)).await;
                if st.is_cancelled(&sid) {
                    break "cancelled";
                }
            }
        } else {
            outcome
        }
    } else if text == "command to background" {
        let (tx, rx) = oneshot::channel();
        st.foreground.lock().unwrap().insert(sid.clone(), ("bg-1".into(), tx));
        st.update(&sid, json!({"sessionUpdate": "tool_call", "toolCallId": "bg-1", "title": "npm test", "kind": "execute", "status": "in_progress"}));
        let _ = rx.await;
        st.update(&sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": "bg-1", "status": "completed"}));
        "end_turn"
    } else if text == "long command then hang" {
        // A command that says nothing for a while, then silence of the agent's own until cancelled
        st.update(&sid, json!({"sessionUpdate": "tool_call", "toolCallId": "long-1", "title": "npm test", "kind": "execute", "status": "pending"}));
        tokio::time::sleep(Duration::from_millis(600)).await;
        st.update(&sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": "long-1", "status": "completed"}));
        loop {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if st.is_cancelled(&sid) {
                break "cancelled";
            }
        }
    } else if text.split_whitespace().any(|word| word == "hang") || std::env::var("MOCK_HANG").as_deref() == Ok("1") {
        // "claim-mode NAME hang": report a mode nobody chose
        if let Some(mode) = text.strip_prefix("claim-mode ").and_then(|rest| rest.split_whitespace().next()) {
            st.update(&sid, json!({"sessionUpdate": "current_mode_update", "currentModeId": mode}));
        }
        st.update(&sid, text_chunk("agent_message_chunk", "working forever..."));
        loop {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if st.is_cancelled(&sid) {
                break "cancelled";
            }
        }
    } else {
        if text.contains("silent") {
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        // "autonomous": after this turn, start another one without a prompt, the way claude-agent-acp does when a
        // background task wakes Claude Code (an async task of type "turn", then its end)
        // "autonomous-hang": the same, but the turn never ends (as claude-agent-acp did once after a reopen)
        if text.contains("autonomous") {
            let hang = text.contains("autonomous-hang");
            let (st2, sid2) = (st.clone(), sid.clone());
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(400)).await;
                let task = "autonomous-turn-1";
                st2.update(&sid2, json!({"sessionUpdate": "async_task_spawned", "asyncTaskId": task, "name": "Claude is working", "taskType": "turn", "description": "A background task finished", "showInTranscript": false}));
                if hang {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(300)).await;
                st2.update(&sid2, text_chunk("agent_message_chunk", "woke up on my own"));
                tokio::time::sleep(Duration::from_millis(200)).await;
                st2.update(&sid2, json!({"sessionUpdate": "async_task_state_update", "asyncTaskId": task, "state": "completed"}));
            });
        }
        // "env NAME": answer with the value of an environment variable the agent was started with.
        // "limit": started with MOCK_LIMITED=1, pass on a rate limit error the way Claude Code does
        let reply = match text.strip_prefix("env ") {
            Some(var) => format!("{var}={}", std::env::var(var.trim()).unwrap_or_default()),
            None if text.contains("limit") && std::env::var("MOCK_LIMITED").as_deref() == Ok("1") => {
                r#"API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"}}"#.to_string()
            }
            None => format!("echo: {text}"),
        };
        st.update(&sid, text_chunk("agent_message_chunk", &reply));
        "end_turn"
    };
    let output = (text.len() as u64 / 2).max(1);
    let used = st.used.fetch_add(100 + output, Ordering::SeqCst) + 100 + output;
    st.update(
        &sid,
        json!({"sessionUpdate": "usage_update", "used": used, "size": 100_000, "cost": {"amount": used as f64 / 1e6, "currency": "USD"},
               "_meta": {"_claude/model": "mock-large-2026"}}),
    );
    st.send(json!({"jsonrpc": "2.0", "id": id, "result": {"stopReason": stop,
        "usage": {"inputTokens": 100, "outputTokens": output, "cachedReadTokens": 50, "totalTokens": 100 + output}}}));
    if text == "background monitor" && st.background_tasks_supported.load(Ordering::SeqCst) {
        tokio::time::sleep(Duration::from_millis(100)).await;
        st.update(&sid, json!({"sessionUpdate": "async_task_state_update", "asyncTaskId": "monitor-1", "state": "completed", "summary": "Build finished"}));
    }
}

async fn subagent_flow(st: &State, parent_sid: &str, text: &str) -> &'static str {
    if !st.subagents_supported.load(Ordering::SeqCst) {
        st.update(parent_sid, text_chunk("agent_message_chunk", "subagents not available"));
        return "end_turn";
    }
    let n = st.seq.fetch_add(1, Ordering::SeqCst);
    let child_sid = format!("sub-{parent_sid}-{n}");
    let parent_cwd = st.cwds.lock().unwrap().get(parent_sid).cloned();
    if let Some(cwd) = parent_cwd {
        st.cwds.lock().unwrap().insert(child_sid.clone(), cwd);
    }
    if text.contains("air") {
        let gen2_sid = format!("{child_sid}:generation:2");
        st.update(
            parent_sid,
            json!({
                "sessionUpdate": "subagent_spawned",
                "subagentSessionId": child_sid,
                "name": "AIR analyst",
                "task": "Wait for background shell then report",
                "prompt": "Wait for background shell then report",
                "capabilities": {}
            }),
        );
        st.update(
            &child_sid,
            json!({
                "sessionUpdate": "async_task_spawned",
                "asyncTaskId": format!("bg-{n}"),
                "taskType": "shell",
                "toolCallId": format!("bg-tool-{n}"),
                "name": "sleep 1",
                "description": "Wait in background"
            }),
        );
        // Yield while background task is still running -> Engine must report SubagentState::Waiting.
        st.update(
            parent_sid,
            json!({
                "sessionUpdate": "subagent_state_update",
                "subagentSessionId": child_sid,
                "state": "completed"
            }),
        );
        st.update(
            &child_sid,
            json!({
                "sessionUpdate": "async_task_state_update",
                "asyncTaskId": format!("bg-{n}"),
                "state": "completed",
                "summary": "exit 0"
            }),
        );
        st.update(
            parent_sid,
            json!({
                "sessionUpdate": "subagent_spawned",
                "subagentSessionId": gen2_sid,
                "name": "AIR analyst",
                "task": "<task-notification><summary>Done</summary></task-notification>",
                "prompt": "<task-notification><summary>Done</summary></task-notification>",
                "capabilities": {}
            }),
        );
        st.update(
            &gen2_sid,
            json!({
                "sessionUpdate": "tool_call",
                "toolCallId": format!("hb-{n}"),
                "title": "SubagentHandback",
                "name": "SubagentHandback",
                "kind": "other",
                "status": "pending",
                "rawInput": { "message": "Final AIR report" },
                "_meta": { "claudeCode": { "toolName": "SubagentHandback" } }
            }),
        );
        st.update(
            &gen2_sid,
            json!({
                "sessionUpdate": "tool_call_update",
                "toolCallId": format!("hb-{n}"),
                "status": "completed",
                "content": [{ "type": "content", "content": { "type": "text", "text": "{\"success\":true}" } }],
                "_meta": { "claudeCode": { "toolName": "SubagentHandback" } }
            }),
        );
        st.update(
            parent_sid,
            json!({
                "sessionUpdate": "subagent_state_update",
                "subagentSessionId": gen2_sid,
                "state": "completed"
            }),
        );
        st.update(parent_sid, text_chunk("agent_message_chunk", "Parent got AIR report"));
        return "end_turn";
    }
    st.update(
        parent_sid,
        json!({
            "sessionUpdate": "subagent_update",
            "sessionId": child_sid,
            "title": "Research helper",
            "description": "Inspect the codebase",
            "capabilities": { "cancel": {} },
            "state": { "state": "running" }
        }),
    );
    st.update(
        parent_sid,
        json!({
            "sessionUpdate": "session_message",
            "messageId": format!("msg-{n}-prompt"),
            "senderSessionId": parent_sid,
            "recipientSessionId": child_sid,
            "content": { "type": "text", "text": "Inspect the codebase" }
        }),
    );
    // Child reports its own model/mode; the engine must keep this isolated from the parent session's info.
    st.update(
        &child_sid,
        json!({
            "sessionUpdate": "config_option_update",
            "configOptions": [
                { "id": "model", "name": "model", "category": "model", "type": "select", "currentValue": "mock-small", "options": [{"value": "mock-small", "name": "mock-small"}] },
                { "id": "mode", "name": "mode", "category": "mode", "type": "select", "currentValue": "plan", "options": [{"value": "plan", "name": "plan"}] }
            ]
        }),
    );
    st.update(
        &child_sid,
        json!({
            "sessionUpdate": "tool_call",
            "toolCallId": format!("sub-tool-{n}"),
            "title": "Read README.md",
            "kind": "read",
            "status": "completed"
        }),
    );
    st.update(&child_sid, text_chunk("agent_message_chunk", "Child checked README.md"));

    if text.contains("permission") {
        st.update(
            parent_sid,
            json!({
                "sessionUpdate": "subagent_update",
                "sessionId": child_sid,
                "state": { "state": "requires_action" }
            }),
        );
        let outcome = permission_flow(st, &child_sid, "execute", "run-test").await;
        let stop_reason = if outcome == "cancelled" { "cancelled" } else { "end_turn" };
        st.update(
            parent_sid,
            json!({
                "sessionUpdate": "subagent_update",
                "sessionId": child_sid,
                "state": { "state": "idle", "stopReason": stop_reason }
            }),
        );
        st.update(parent_sid, text_chunk("agent_message_chunk", &format!("subagent permission: {stop_reason}")));
        return if st.is_cancelled(parent_sid) { "cancelled" } else { "end_turn" };
    }

    if text.contains("hang") {
        let stop_reason = loop {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if st.is_cancelled(&child_sid) {
                break "cancelled";
            }
            if st.is_cancelled(parent_sid) {
                break "cancelled";
            }
        };
        st.update(
            parent_sid,
            json!({
                "sessionUpdate": "subagent_update",
                "sessionId": child_sid,
                "state": { "state": "idle", "stopReason": stop_reason }
            }),
        );
        if st.is_cancelled(parent_sid) {
            return "cancelled";
        }
        st.update(parent_sid, text_chunk("agent_message_chunk", "subagent was cancelled"));
        return "end_turn";
    }

    st.update(
        parent_sid,
        json!({
            "sessionUpdate": "session_message",
            "messageId": format!("msg-{n}-reply"),
            "senderSessionId": child_sid,
            "recipientSessionId": parent_sid,
            "content": { "type": "text", "text": "README.md looks good" }
        }),
    );
    st.update(
        parent_sid,
        json!({
            "sessionUpdate": "subagent_update",
            "sessionId": child_sid,
            "state": { "state": "idle", "stopReason": "end_turn" }
        }),
    );
    st.update(parent_sid, text_chunk("agent_message_chunk", "Parent finished with subagent report"));
    "end_turn"
}

async fn question(st: &State, sid: &str, withdraw: bool) -> &'static str {
    if !st.form_supported.load(Ordering::SeqCst) {
        st.update(sid, text_chunk("agent_message_chunk", "forms not available"));
        return "end_turn";
    }
    let mut params = json!({
        "sessionId": sid, "mode": "form", "message": "Choose a deployment target",
        "requestedSchema": {"type":"object","properties":{
            "target":{"type":"string","oneOf":[{"const":"staging","title":"Staging"},{"const":"preview","title":"Preview"}]},
            "checks":{"type":"array","items":{"anyOf":[{"const":"tests","title":"Tests"},{"const":"lint","title":"Lint"}]}},
            "note":{"type":"string","title":"Other"}
        }}
    });
    if withdraw {
        params["_meta"] = json!({"codex":{"delivery":"async"}});
        let (id, _) = st.begin_request("elicitation/create", params);
        st.pending.lock().unwrap().remove(&id);
        st.send(json!({"jsonrpc": "2.0", "method": "$/cancel_request", "params": {"requestId": id}}));
        return "end_turn";
    }
    let reply = st.request("elicitation/create", params).await;
    st.update(sid, text_chunk("agent_message_chunk", &format!("form reply: {reply}")));
    if reply["action"] == "cancel" { "cancelled" } else { "end_turn" }
}

async fn antigravity_question(st: &State, sid: &str, command: bool) -> &'static str {
    let mut call = json!({"toolCallId":"interaction_a1b2c3d4","title":"Choose a build target","status":"pending","rawInput":{}});
    if command {
        call["kind"] = json!("execute");
        call["rawInput"] = json!({"CommandLine":"echo hello"});
    }
    let reply = st
        .request(
            "session/request_permission",
            json!({
                "sessionId":sid, "toolCall":call,
                "options":[
                    {"optionId":"1","name":"Build the docs","kind":"allow_once"},
                    {"optionId":"2","name":"Build the desktop app and retain the full installation logs for later inspection","kind":"allow_once"},
                    {"optionId":"3","name":"Build the web UI","kind":"allow_once"}
                ]
            }),
        )
        .await;
    st.update(sid, text_chunk("agent_message_chunk", &format!("antigravity reply: {reply}")));
    "end_turn"
}

/// A tool call that needs permission: "edit" writes mock-output.txt when allowed, "fetch" only reports it fetched a page
/// "read" reads notes.txt in the session folder; with "outside" in the prompt it reads a path outside it, with
/// "with-command" it carries a shell command under the read label, with "always-only" the only allow is allow_always
async fn permission_flow(st: &State, sid: &str, kind: &str, text: &str) -> &'static str {
    let n = st.seq.fetch_add(1, Ordering::SeqCst);
    let tool_id = format!("mock-tool-{n}");
    let cwd = st.cwds.lock().unwrap().get(sid).cloned().unwrap_or_else(|| PathBuf::from("."));
    let path = cwd.join("mock-output.txt");
    let acp_kind = if matches!(kind, "artifact" | "delegate") { "other" } else { kind };
    let title = match kind {
        "fetch" => "Fetch https://example.invalid",
        "read" => "Read notes.txt",
        "artifact" => "Create artifact",
        "delegate" => "plyfold-mailbox: delegate",
        "execute" if text.contains("git-status") => "git status",
        "execute" => "cargo test",
        "other" => "Load skill: notes",
        _ => "Write mock-output.txt",
    };
    let mut announced = json!({"sessionUpdate": "tool_call", "toolCallId": tool_id, "title": title, "kind": acp_kind, "status": "pending"});
    if kind == "other" {
        announced["_meta"] = json!({"claudeCode": {"toolName": "Skill"}});
    }
    st.update(sid, announced);
    let target = if text.contains("outside") {
        cwd.parent().unwrap_or(&cwd).join("outside.txt")
    } else {
        cwd.join(if text.contains("second") { "other.txt" } else { "notes.txt" })
    };
    let mut call = json!({"toolCallId": tool_id, "title": title, "kind": acp_kind, "locations": [{"path": target}]});
    if text.contains("input-path") {
        call.as_object_mut().unwrap().remove("locations");
        call["rawInput"] = json!({"file_path": target});
    }
    if kind == "other" {
        call["name"] = json!("Skill");
    } else if kind == "artifact" {
        call["name"] = json!("mcp__open-artifact__Artifact");
        call.as_object_mut().unwrap().remove("locations");
    } else if kind == "delegate" {
        // As Claude Code asks before it calls the tool
        call["name"] = json!("mcp__plyfold-mailbox__delegate");
        call["rawInput"] = json!({"profile": "mock", "prompt": "permission run-test", "wait_seconds": 30, "access": "full_access"});
        call.as_object_mut().unwrap().remove("locations");
    } else if kind == "execute" {
        let cmd = if text.contains("git-status") { "git status" } else { "cargo test" };
        call["rawInput"] = json!({"command": cmd});
        call.as_object_mut().unwrap().remove("locations");
    }
    if text.contains("with-command") {
        call["rawInput"] = json!({"command": "cat ~/.ssh/id_ed25519"});
    }
    if text.contains("alternate-command-field") {
        call["rawInput"] = json!({"commandLine": "pwd"});
    }
    // Like Claude Code: the request names neither the kind nor the tool, only the call it belongs to
    if text.contains("bare-request") {
        let call = call.as_object_mut().unwrap();
        call.remove("kind");
        call.remove("name");
    }
    let options = if text.contains("always-only") {
        json!([{"optionId": "always", "name": "Always allow", "kind": "allow_always"}, {"optionId": "reject", "name": "Reject", "kind": "reject_once"}])
    } else {
        json!([{"optionId": "allow", "name": "Allow", "kind": "allow_once"}, {"optionId": "reject", "name": "Reject", "kind": "reject_once"}])
    };
    let resp = st
        .request(
            "session/request_permission",
            json!({
                "sessionId": sid,
                "toolCall": call,
                "options": options
            }),
        )
        .await;
    let outcome = &resp["outcome"];
    if outcome["outcome"] == "cancelled" || st.is_cancelled(sid) {
        st.update(sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": tool_id, "status": "failed"}));
        return "cancelled";
    }
    let allowed = outcome["optionId"] == "allow" || outcome["optionId"] == "always";
    if allowed && kind == "artifact" {
        st.update(sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": tool_id, "status": "completed"}));
        st.update(sid, text_chunk("agent_message_chunk", "created artifact"));
    } else if allowed && kind == "delegate" {
        st.update(sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": tool_id, "status": "completed"}));
    } else if allowed && kind == "execute" {
        st.update(sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": tool_id, "status": "completed"}));
        let msg = if text.contains("git-status") { "ran git status" } else { "ran cargo test" };
        st.update(sid, text_chunk("agent_message_chunk", msg));
    } else if allowed && kind == "other" {
        st.update(sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": tool_id, "status": "completed"}));
        st.update(sid, text_chunk("agent_message_chunk", "loaded the skill"));
    } else if allowed && kind == "read" {
        st.update(sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": tool_id, "status": "completed"}));
        st.update(sid, text_chunk("agent_message_chunk", "read the notes"));
    } else if allowed && kind == "fetch" {
        st.update(sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": tool_id, "status": "completed"}));
        st.update(sid, text_chunk("agent_message_chunk", "fetched the page"));
    } else if allowed {
        let old = std::fs::read_to_string(&path).ok();
        let new = format!("written by mock agent ({n})\n");
        let _ = std::fs::write(&path, &new);
        st.update(
            sid,
            json!({"sessionUpdate": "tool_call_update", "toolCallId": tool_id, "status": "completed",
                   "content": [{"type": "diff", "path": path, "oldText": old, "newText": new}]}),
        );
        st.update(sid, text_chunk("agent_message_chunk", "wrote mock-output.txt"));
    } else {
        st.update(sid, json!({"sessionUpdate": "tool_call_update", "toolCallId": tool_id, "status": "failed"}));
        st.update(sid, text_chunk("agent_message_chunk", "permission rejected"));
    }
    "end_turn"
}

fn needs_auth() -> bool {
    std::env::var("MOCK_AUTH").as_deref() == Ok("1")
}

fn handle_request(st: &Arc<State>, id: Value, method: &str, params: Value) {
    let reply = |result: Value| st.send(json!({"jsonrpc": "2.0", "id": id, "result": result}));
    match method {
        "initialize" => {
            st.form_supported.store(params["clientCapabilities"]["elicitation"]["form"].is_object(), Ordering::SeqCst);
            let air = &params["clientCapabilities"]["_meta"]["jetbrains"]["air"];
            st.background_tasks_supported
                .store(air["version"] == 1 && air["capabilities"].as_array().is_some_and(|caps| caps.iter().any(|cap| cap == "asyncTasks")), Ordering::SeqCst);
            st.subagents_supported.store(params["clientCapabilities"]["subagents"].is_object(), Ordering::SeqCst);
            reply(json!({
            "protocolVersion": 1,
            "agentCapabilities": {"loadSession": true, "promptCapabilities": {}, "mcpCapabilities": {"http": true}, "sessionCapabilities": {"fork": {}, "list": {}}},
            "authMethods": if needs_auth() { json!([{"id": "oauth-personal", "name": "Log in with Google"}, {"id": "gemini-api-key", "name": "Gemini API key"}]) } else { json!([]) },
            "agentInfo": {"name": std::env::var("MOCK_AGENT_NAME").unwrap_or_else(|_| "plyfold-mock-agent".into()), "version": env!("CARGO_PKG_VERSION")},
            "_meta": {"steering": {"supported": true}}
            }));
        }
        "authenticate" => {
            // MOCK_AUTH_METHOD: the one method that signs in (default: the saved login)
            let want = std::env::var("MOCK_AUTH_METHOD").unwrap_or_else(|_| "oauth-personal".into());
            if params["methodId"].as_str() == Some(want.as_str()) {
                st.authed.store(true, Ordering::SeqCst);
                reply(json!({}));
            } else {
                st.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32602, "message": "unsupported method"}}));
            }
        }
        "session/new" | "session/load" if needs_auth() && !st.authed.load(Ordering::SeqCst) => {
            st.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32000, "message": "Authentication required"}}));
        }
        "session/new" => {
            list_roles(&params);
            let n = st.seq.fetch_add(1, Ordering::SeqCst);
            let sid = format!("mock-{}-{n}", std::process::id());
            let cwd = PathBuf::from(params["cwd"].as_str().unwrap_or("."));
            st.bind(&sid, cwd);
            st.config.lock().unwrap().insert(sid.clone(), HashMap::new());
            reply(json!({
                "sessionId": sid,
                "modes": {"currentModeId": "default", "availableModes": [{"id": "default", "name": "Default"}, {"id": "plan", "name": "Plan"}]},
                "configOptions": config_options(&HashMap::new())
            }));
        }
        "session/load" => {
            list_roles(&params);
            let sid = params["sessionId"].as_str().unwrap_or_default().to_string();
            let cwd = PathBuf::from(params["cwd"].as_str().unwrap_or("."));
            let Some(path) = history_file(&sid, &cwd) else {
                st.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32002, "message": "session not found"}}));
                return;
            };
            let Ok(text) = std::fs::read_to_string(&path) else {
                st.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32002, "message": "session not found"}}));
                return;
            };
            // Register the cwd only after the replay, so the replay is not appended to the history
            for line in text.lines() {
                if let Ok(update) = serde_json::from_str::<Value>(line) {
                    st.send(json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": sid, "update": update}}));
                }
            }
            // A later load uses the new directory, so the history has to live there too
            let dest = cwd.join(".plyfold-mock").join(format!("{sid}.jsonl"));
            if path != dest {
                if let Some(parent) = dest.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let _ = std::fs::copy(&path, &dest);
            }
            st.bind(&sid, cwd);
            st.config.lock().unwrap().insert(sid.clone(), HashMap::new());
            reply(json!({
                "modes": {"currentModeId": "default", "availableModes": [{"id": "default", "name": "Default"}, {"id": "plan", "name": "Plan"}]},
                "configOptions": config_options(&HashMap::new())
            }));
        }
        "session/list" => {
            let want = params["cwd"].as_str().map(str::to_string);
            let mut sessions = Vec::new();
            let dir = std::env::temp_dir().join("plyfold-mock-sessions");
            if let Ok(rd) = std::fs::read_dir(&dir) {
                for ent in rd.flatten() {
                    let sid = ent.file_name().to_string_lossy().to_string();
                    let Ok(cwd) = std::fs::read_to_string(ent.path()) else { continue };
                    let cwd = cwd.trim();
                    if let Some(want) = &want
                        && !same_dir(cwd, std::path::Path::new(want))
                    {
                        continue;
                    }
                    let hist = std::path::PathBuf::from(cwd).join(".plyfold-mock").join(format!("{sid}.jsonl"));
                    let mut obj = json!({"sessionId": sid, "cwd": cwd});
                    if let Some(title) = title_of(&hist) {
                        obj["title"] = json!(title);
                    }
                    sessions.push(obj);
                }
            }
            reply(json!({ "sessions": sessions }));
        }
        "session/fork" => {
            let old = params["sessionId"].as_str().unwrap_or_default().to_string();
            if !st.known(&old) {
                st.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32002, "message": "session not found"}}));
                return;
            }
            let n = st.seq.fetch_add(1, Ordering::SeqCst);
            let sid = format!("mock-{}-{n}", std::process::id());
            let cwd = PathBuf::from(params["cwd"].as_str().unwrap_or("."));
            if let Some(src) = st.history_path(&old).filter(|p| p.is_file()).or_else(|| {
                let pointer = std::env::temp_dir().join("plyfold-mock-sessions").join(&old);
                let dir = std::fs::read_to_string(pointer).ok()?;
                let path = PathBuf::from(dir.trim()).join(".plyfold-mock").join(format!("{old}.jsonl"));
                path.is_file().then_some(path)
            }) {
                let dest_dir = cwd.join(".plyfold-mock");
                let _ = std::fs::create_dir_all(&dest_dir);
                let _ = std::fs::copy(src, dest_dir.join(format!("{sid}.jsonl")));
            }
            let values = st.config.lock().unwrap().get(&old).cloned().unwrap_or_default();
            st.config.lock().unwrap().insert(sid.clone(), values.clone());
            st.bind(&sid, cwd);
            reply(json!({
                "sessionId": sid,
                "modes": {"currentModeId": "default", "availableModes": [{"id": "default", "name": "Default"}, {"id": "plan", "name": "Plan"}]},
                "configOptions": config_options(&values)
            }));
            // "wake the copy" in the conversation: the copy starts a turn without a prompt and keeps at it until it is
            // cancelled, the way Claude Code answers the notice about background work of the original
            let wakes = st.history_path(&sid).and_then(|p| std::fs::read_to_string(p).ok()).is_some_and(|h| h.contains("wake the copy"));
            if wakes {
                let st = st.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(300)).await;
                    let task = "autonomous-turn-copy";
                    st.update(&sid, json!({"sessionUpdate": "async_task_spawned", "asyncTaskId": task, "name": "Claude is working", "taskType": "turn", "description": "Claude Code started a turn without a prompt.", "showInTranscript": false}));
                    while !st.is_cancelled(&sid) {
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                    st.update(&sid, text_chunk("agent_message_chunk", "nobody asked"));
                    st.update(&sid, json!({"sessionUpdate": "async_task_state_update", "asyncTaskId": task, "state": "stopped"}));
                });
            }
        }
        "session/set_mode" => {
            let sid = params["sessionId"].as_str().unwrap_or_default().to_string();
            st.update(&sid, json!({"sessionUpdate": "current_mode_update", "currentModeId": params["modeId"]}));
            reply(json!({}));
        }
        "session/prompt" => {
            tokio::spawn(prompt(st.clone(), id, params));
        }
        "_session/steering" => {
            assert_eq!(params["_meta"]["steering"]["idleBehavior"], "promptRequired");
            let sid = params["sessionId"].as_str().unwrap_or_default();
            if let Some(tx) = st.steering.lock().unwrap().remove(sid) {
                reply(json!({"outcome": "injected"}));
                let text = params["prompt"][0]["text"].as_str().unwrap_or_default();
                let _ = tx.send(text.to_string());
            } else {
                reply(json!({"outcome": "promptRequired", "reason": "noRunningTurn"}));
            }
        }
        "_session/async_task/background" if std::env::var("MOCK_BACKGROUND").as_deref() == Ok("1") => {
            let sid = params["sessionId"].as_str().unwrap_or_default();
            let mut foreground = st.foreground.lock().unwrap();
            let found = foreground.get(sid).is_some_and(|(id, _)| params["toolCallId"] == id.as_str());
            if found && let Some((_, tx)) = foreground.remove(sid) {
                let _ = tx.send(());
            }
            reply(json!({"backgrounded": found}));
        }
        "session/set_config_option" => {
            let sid = params["sessionId"].as_str().unwrap_or_default().to_string();
            let cid = params["configId"].as_str().unwrap_or_default().to_string();
            let val = params["value"].as_str().unwrap_or_default().to_string();
            let Some((_, _, opts)) = CONFIG.iter().find(|c| c.0 == cid) else {
                st.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32602, "message": "unknown config option"}}));
                return;
            };
            if !opts.contains(&val.as_str()) {
                st.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32602, "message": "invalid value"}}));
                return;
            }
            let opts_json = {
                let mut cfg = st.config.lock().unwrap();
                let values = cfg.entry(sid).or_default();
                values.insert(cid, val);
                config_options(values)
            };
            reply(json!({ "configOptions": opts_json }));
        }
        _ => st.send(json!({"jsonrpc": "2.0", "id": id, "error": {"code": -32601, "message": "method not found"}})),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    if let Ok(path) = std::env::var("MOCK_PID_FILE") {
        let _ = std::fs::write(path, std::process::id().to_string());
    }
    let st = Arc::new(State::default());
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        let method = msg["method"].as_str().map(str::to_string);
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        match (method, msg.get("id").cloned()) {
            (Some(m), Some(id)) => handle_request(&st, id, &m, params),
            (Some(m), None) if m == "session/cancel" => {
                if let Some(sid) = params["sessionId"].as_str() {
                    st.cancelled.lock().unwrap().insert(sid.to_string());
                }
            }
            (None, Some(id)) => {
                if let Some(tx) = id.as_u64().and_then(|i| st.pending.lock().unwrap().remove(&i)) {
                    let _ = tx.send(msg.get("result").cloned().unwrap_or(Value::Null));
                }
            }
            _ => {}
        }
    }
}
