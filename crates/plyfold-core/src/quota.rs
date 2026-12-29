//! How much of a subscription's rate limit windows (the 5-hour and weekly ones) is used, read from the agent CLI itself.
//!
//! Each CLI uses its own sign-in. A CLI may renew that sign-in while it answers, and being stopped halfway, or two of them
//! renewing at once, can leave the person signed out. So one CLI of a kind runs at a time, and it is left to end by itself.

use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use plyfold_acp::agent_command;
use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex, MutexGuard};

const TIMEOUT: Duration = Duration::from_secs(25);
/// How long a CLI gets to end by itself once its input is closed (it takes about a second)
const ENDING: Duration = Duration::from_secs(30);

/// Held while a CLI runs, until it has ended
static CLAUDE: Mutex<()> = Mutex::const_new(());
static CODEX: Mutex<()> = Mutex::const_new(());

/// One window of a plan's limit
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct QuotaWindow {
    /// Window length in minutes (300: five hours, 10080: a week), when the CLI says
    pub minutes: Option<u64>,
    pub used_percent: f64,
    /// When it resets, epoch milliseconds
    pub resets_at: Option<i64>,
    /// The limit's own name when there is more than one (a model family), else None
    pub name: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuotaStatus {
    Ready,
    /// Not signed in on this machine
    SignedOut,
    /// A key, or a sign-in with no subscription windows
    Unsupported,
    /// The CLI is missing, too old, or did not answer
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct QuotaReport {
    pub status: QuotaStatus,
    pub plan: Option<String>,
    pub windows: Vec<QuotaWindow>,
    /// Why a plugin's usage could not be read
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl QuotaReport {
    pub fn only(status: QuotaStatus) -> Self {
        Self { status, plan: None, windows: Vec::new(), error: None }
    }
}

/// Windows from an `account/rateLimits/read` result
pub fn codex_windows(result: &Value) -> Vec<QuotaWindow> {
    let by_id = result["rateLimitsByLimitId"].as_object().filter(|m| !m.is_empty());
    let buckets: Vec<(Option<String>, &Value)> = match by_id {
        Some(map) => map.iter().map(|(id, v)| ((id != "codex").then(|| v["limitName"].as_str().unwrap_or(id).to_string()), v)).collect(),
        None => vec![(None, &result["rateLimits"])],
    };
    let mut out = Vec::new();
    for (name, limits) in buckets {
        for slot in ["primary", "secondary"] {
            let w = &limits[slot];
            let Some(used) = w["usedPercent"].as_f64() else { continue };
            out.push(QuotaWindow {
                minutes: w["windowDurationMins"].as_u64().filter(|m| *m > 0),
                used_percent: used.clamp(0.0, 100.0),
                resets_at: w["resetsAt"].as_i64().filter(|s| *s > 0).map(|s| s * 1000),
                name: name.clone(),
            });
        }
    }
    out
}

type Lines = tokio::io::Lines<BufReader<ChildStdout>>;

async fn reply(lines: &mut Lines, matches: impl Fn(&Value) -> bool) -> Option<Value> {
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
        if matches(&v) {
            return Some(v);
        }
    }
    None
}

/// A CLI that answers questions over its input and output
struct Conversation {
    child: Child,
    stdin: ChildStdin,
    lines: Lines,
}

impl Conversation {
    fn start(mut cmd: Command) -> Option<Self> {
        let mut child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().ok()?;
        let (stdin, stdout) = (child.stdin.take()?, child.stdout.take()?);
        Some(Self { child, stdin, lines: BufReader::new(stdout).lines() })
    }

    /// Close its input and let it end by itself, in the background. The next one starts after that
    fn finish(self, running: MutexGuard<'static, ()>) {
        let Self { mut child, stdin, mut lines } = self;
        drop(stdin);
        tokio::spawn(async move {
            let ended = tokio::time::timeout(ENDING, async {
                // Read on, so that it never waits for room to write
                while let Ok(Some(_)) = lines.next_line().await {}
                child.wait().await
            });
            if ended.await.is_err() {
                let _ = child.kill().await;
            }
            drop(running);
        });
    }
}

async fn put(stdin: &mut ChildStdin, v: Value) -> bool {
    let mut line = v.to_string();
    line.push('\n');
    stdin.write_all(line.as_bytes()).await.is_ok() && stdin.flush().await.is_ok()
}

/// Ask `codex app-server` for the account's limits. `home` is the CODEX_HOME to use (None: the usual one)
pub async fn read_codex(command: &str, home: Option<&Path>) -> QuotaReport {
    let running = CODEX.lock().await;
    let mut cmd = agent_command(command);
    cmd.arg("app-server");
    if let Some(home) = home {
        cmd.env("CODEX_HOME", home);
    }
    let Some(mut codex) = Conversation::start(cmd) else { return QuotaReport::only(QuotaStatus::Unavailable) };
    let report = tokio::time::timeout(TIMEOUT, ask_codex(&mut codex)).await;
    codex.finish(running);
    report.unwrap_or_else(|_| QuotaReport::only(QuotaStatus::Unavailable))
}

async fn ask_codex(Conversation { stdin, lines, .. }: &mut Conversation) -> QuotaReport {
    let unavailable = || QuotaReport::only(QuotaStatus::Unavailable);
    let hello = json!({"id": 1, "method": "initialize", "params": {
        "clientInfo": {"name": "plyfold_usage", "title": "Plyfold", "version": env!("CARGO_PKG_VERSION")}, "capabilities": {"experimentalApi": true}}});
    if !put(stdin, hello).await || reply(lines, |v| v["id"] == 1 && v["result"].is_object()).await.is_none() {
        return unavailable();
    }
    let _ = put(stdin, json!({"method": "initialized"})).await;
    let _ = put(stdin, json!({"id": 2, "method": "account/read", "params": {}})).await;
    let Some(account) = reply(lines, |v| v["id"] == 2).await else { return unavailable() };
    if account["result"].get("account").is_none() {
        return unavailable();
    }
    let current = &account["result"]["account"];
    if current.is_null() {
        return QuotaReport::only(QuotaStatus::SignedOut);
    }
    let plan = current["planType"].as_str().map(str::to_string);
    if current["type"].as_str() != Some("chatgpt") {
        return QuotaReport { status: QuotaStatus::Unsupported, plan, windows: Vec::new(), error: None };
    }
    let _ = put(stdin, json!({"id": 3, "method": "account/rateLimits/read"})).await;
    let Some(limits) = reply(lines, |v| v["id"] == 3).await else {
        return QuotaReport { status: QuotaStatus::Unavailable, plan, windows: Vec::new(), error: None };
    };
    let windows = codex_windows(&limits["result"]);
    let status = if !limits["result"].is_object() {
        QuotaStatus::Unavailable
    } else if windows.is_empty() {
        QuotaStatus::Unsupported
    } else {
        QuotaStatus::Ready
    };
    QuotaReport { status, plan, windows, error: None }
}

fn reset_millis(value: &Value) -> Option<i64> {
    let timestamp = value.as_str()?.parse::<jiff::Timestamp>().ok()?.as_millisecond();
    (timestamp > 0).then_some(timestamp)
}

fn claude_report(usage: &Value) -> QuotaReport {
    match usage["rate_limits_available"].as_bool() {
        Some(true) => {}
        Some(false) => return QuotaReport::only(QuotaStatus::Unsupported),
        None => return QuotaReport::only(QuotaStatus::Unavailable),
    }
    let windows = [("five_hour", 300, None), ("seven_day", 10080, None), ("seven_day_opus", 10080, Some("Opus")), ("seven_day_sonnet", 10080, Some("Sonnet"))]
        .into_iter()
        .filter_map(|(id, minutes, name)| {
            let w = &usage["rate_limits"][id];
            Some(QuotaWindow {
                minutes: Some(minutes),
                used_percent: w["utilization"].as_f64()?.clamp(0.0, 100.0),
                resets_at: reset_millis(&w["resets_at"]),
                name: name.map(str::to_owned),
            })
        })
        .collect::<Vec<_>>();
    let status = if windows.is_empty() { QuotaStatus::Unavailable } else { QuotaStatus::Ready };
    QuotaReport { status, plan: usage["subscription_type"].as_str().filter(|s| !s.is_empty()).map(str::to_owned), windows, error: None }
}

async fn claude_request(stdin: &mut ChildStdin, lines: &mut Lines, id: &str, request: Value) -> Option<Value> {
    if !put(stdin, json!({"type": "control_request", "request_id": id, "request": request})).await {
        return None;
    }
    let mut message = reply(lines, |v| v["type"] == "control_response" && v["response"]["request_id"] == id).await?;
    (message["response"]["subtype"] == "success").then(|| message["response"]["response"].take())
}

/// Use Claude Code's experimental control protocol without sending a prompt or persisting a session.
pub async fn read_claude(command: &str, home: Option<&Path>) -> QuotaReport {
    let running = CLAUDE.lock().await;
    let mut cmd = agent_command(command);
    cmd.args(["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--no-session-persistence", "--setting-sources", "user"]);
    if let Some(home) = home {
        cmd.env("CLAUDE_CONFIG_DIR", home);
        for key in ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"] {
            cmd.env_remove(key);
        }
    }
    let Some(mut claude) = Conversation::start(cmd) else { return QuotaReport::only(QuotaStatus::Unavailable) };
    let report = tokio::time::timeout(TIMEOUT, ask_claude(&mut claude)).await;
    claude.finish(running);
    report.ok().flatten().unwrap_or_else(|| QuotaReport::only(QuotaStatus::Unavailable))
}

async fn ask_claude(Conversation { stdin, lines, .. }: &mut Conversation) -> Option<QuotaReport> {
    claude_request(stdin, lines, "init", json!({"subtype": "initialize"})).await?;
    let usage = claude_request(stdin, lines, "usage", json!({"subtype": "get_usage", "skip_behaviors": true})).await?;
    Some(claude_report(&usage))
}

fn antigravity_report(output: &Value) -> Option<QuotaReport> {
    if output["status"] != "SUCCESS" || output["command"]["name"] != "usage" {
        return None;
    }
    let mut windows = Vec::new();
    for group in output["command"]["data"]["groups"].as_array()? {
        let group_name = group["name"].as_str()?;
        for bucket in group["buckets"].as_array()? {
            let Some(fraction) = bucket["remaining_fraction"].as_f64() else { continue };
            let minutes = match bucket["window"].as_str() {
                Some("5h") => Some(300),
                Some("weekly") => Some(10080),
                _ => None,
            };
            let name = if minutes.is_none() {
                bucket["name"].as_str().map_or_else(|| group_name.to_owned(), |name| format!("{group_name} {name}"))
            } else {
                group_name.to_owned()
            };
            windows.push(QuotaWindow {
                minutes,
                used_percent: (1.0 - fraction.clamp(0.0, 1.0)) * 100.0,
                resets_at: reset_millis(&bucket["reset_time"]),
                name: Some(name),
            });
        }
    }
    let status = if windows.is_empty() { QuotaStatus::Unsupported } else { QuotaStatus::Ready };
    Some(QuotaReport { status, plan: None, windows, error: None })
}

/// Read the quota report from the standalone Antigravity CLI's `/usage` command.
pub async fn read_antigravity(command: &str) -> QuotaReport {
    let mut cmd = agent_command(command);
    cmd.args(["-p", "/usage", "--output-format", "json"]).env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
    json_output(cmd).await.as_ref().and_then(antigravity_report).unwrap_or_else(|| QuotaReport::only(QuotaStatus::Unavailable))
}

fn opencode_report(output: &Value) -> Option<QuotaReport> {
    let data = output.get("data")?;
    if data.is_null() {
        return Some(QuotaReport::only(QuotaStatus::SignedOut));
    }
    let Some(go) = data.as_object()?.get("go").filter(|go| !go.is_null()) else {
        return Some(QuotaReport::only(QuotaStatus::Unsupported));
    };
    let windows = [("rolling", 300), ("weekly", 10080), ("monthly", 43200)]
        .into_iter()
        .map(|(key, minutes)| {
            let meter = &go[key];
            Some(QuotaWindow {
                minutes: Some(minutes),
                used_percent: meter["percent"].as_f64()?.clamp(0.0, 100.0),
                resets_at: meter["resetsAt"].as_i64().filter(|at| *at > 0),
                name: None,
            })
        })
        .collect::<Option<Vec<_>>>()?;
    Some(QuotaReport { status: QuotaStatus::Ready, plan: Some("OpenCode Go".into()), windows, error: None })
}

/// Query the Go allowance through the OpenCode CLI's local API using its Console sign-in.
pub async fn read_opencode(command: &str, home: Option<&Path>) -> QuotaReport {
    let mut cmd = agent_command(command);
    cmd.args(["--standalone", "api", "get", "/api/experimental/usage/limits"]).current_dir(std::env::temp_dir()).env("OPENCODE_DISABLE_AUTOUPDATE", "true");
    if let Some(home) = home {
        cmd.env("XDG_CONFIG_HOME", home);
    }
    json_output(cmd).await.as_ref().and_then(opencode_report).unwrap_or_else(|| QuotaReport::only(QuotaStatus::Unavailable))
}

async fn json_output(mut cmd: Command) -> Option<Value> {
    cmd.stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true);
    let output = tokio::time::timeout(TIMEOUT, cmd.output()).await.ok()?.ok()?;
    if !output.status.success() {
        return None;
    }
    serde_json::from_slice(&output.stdout).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_five_hour_and_weekly_windows() {
        let limits = json!({"limitId": "codex", "limitName": null,
            "primary": {"usedPercent": 2, "windowDurationMins": 300, "resetsAt": 1796186728},
            "secondary": {"usedPercent": 19, "windowDurationMins": 10080, "resetsAt": 1796697763}});
        let w = codex_windows(&json!({"rateLimits": limits, "rateLimitsByLimitId": {"codex": limits}}));
        assert_eq!(w.len(), 2);
        assert_eq!((w[0].minutes, w[0].used_percent, w[0].resets_at), (Some(300), 2.0, Some(1_796_186_728_000)));
        assert_eq!(w[1].minutes, Some(10080));
        assert!(w.iter().all(|w| w.name.is_none()));
    }

    #[test]
    fn other_limits_carry_their_own_name_and_odd_values_are_dropped() {
        let result = json!({"rateLimitsByLimitId": {"codex": {"primary": {"usedPercent": 1}},
            "spark": {"limitName": "Spark", "primary": {"usedPercent": 250, "resetsAt": 0}, "secondary": null}}});
        let w = codex_windows(&result);
        assert_eq!(w.len(), 2);
        let spark = w.iter().find(|w| w.name.as_deref() == Some("Spark")).unwrap();
        assert_eq!((spark.used_percent, spark.resets_at), (100.0, None));
    }

    #[test]
    fn claude_reads_subscription_and_model_windows() {
        let report = claude_report(&json!({
            "subscription_type": "max",
            "rate_limits_available": true,
            "rate_limits": {
                "five_hour": {"utilization": 38, "resets_at": "2026-12-02T04:30:00.084161+00:00"},
                "seven_day": {"utilization": 4, "resets_at": null},
                "seven_day_opus": null,
                "seven_day_sonnet": {"utilization": 2, "resets_at": "unavailable"}
            }
        }));
        assert_eq!(report.status, QuotaStatus::Ready);
        assert_eq!(report.plan.as_deref(), Some("max"));
        assert_eq!(report.windows.len(), 3);
        let first = &report.windows[0];
        assert_eq!((first.minutes, first.used_percent, first.resets_at), (Some(300), 38.0, Some(1_796_185_800_084)));
        assert_eq!(report.windows[2].name.as_deref(), Some("Sonnet"));
        assert_eq!(report.windows[2].resets_at, None);
        assert_eq!(claude_report(&json!({"rate_limits_available": false})).status, QuotaStatus::Unsupported);
        assert_eq!(claude_report(&Value::Null).status, QuotaStatus::Unavailable);
    }

    #[test]
    fn antigravity_converts_remaining_fraction_by_group() {
        let report = antigravity_report(&json!({
            "status": "SUCCESS",
            "command": {
                "name": "usage",
                "data": {"groups": [
                    {"name": "Gemini Models", "buckets": [
                        {"window": "weekly", "remaining_fraction": 0.75, "reset_time": "2026-12-09T00:35:10Z"},
                        {"window": "5h", "remaining_fraction": 0, "reset_time": "2026-12-02T05:35:10Z"}
                    ]},
                    {"name": "Claude and GPT models", "buckets": [
                        {"window": "weekly", "remaining_fraction": 1, "reset_time": "1970-01-01T00:00:00Z"}
                    ]}
                ]}
            }
        }))
        .unwrap();
        assert_eq!(report.status, QuotaStatus::Ready);
        assert_eq!(report.windows.len(), 3);
        let first = &report.windows[0];
        assert_eq!((first.minutes, first.used_percent, first.name.as_deref()), (Some(10080), 25.0, Some("Gemini Models")));
        assert_eq!(report.windows[1].used_percent, 100.0);
        assert_eq!(report.windows[2].resets_at, None);
        assert!(antigravity_report(&json!({"status": "SUCCESS", "response": "text only"})).is_none());
    }

    #[test]
    fn opencode_reads_go_windows_with_millisecond_resets() {
        let report = opencode_report(&json!({"data": {
            "go": {
                "rolling": {"percent": 25, "limited": false, "resetsAt": 1_796_185_800_084_i64},
                "weekly": {"percent": 100, "limited": true, "resetsAt": 1_796_697_763_000_i64},
                "monthly": {"percent": 50, "limited": false, "resetsAt": 1_798_185_800_000_i64}
            },
            "budgets": []
        }}))
        .unwrap();
        assert_eq!(report.status, QuotaStatus::Ready);
        assert_eq!(report.plan.as_deref(), Some("OpenCode Go"));
        assert_eq!(report.windows.iter().map(|w| w.minutes).collect::<Vec<_>>(), [Some(300), Some(10080), Some(43200)]);
        assert_eq!((report.windows[0].used_percent, report.windows[0].resets_at), (25.0, Some(1_796_185_800_084)));
        assert_eq!(opencode_report(&json!({"data": null})).unwrap().status, QuotaStatus::SignedOut);
        assert_eq!(opencode_report(&json!({"data": {"budgets": []}})).unwrap().status, QuotaStatus::Unsupported);
        assert!(opencode_report(&json!({"data": {"go": {}}})).is_none());
    }

    /// A CLI that is slow to end is not stopped, and the next one waits for it
    #[cfg(unix)]
    #[tokio::test]
    async fn a_cli_ends_by_itself_before_the_next_starts() {
        static RUNNING: Mutex<()> = Mutex::const_new(());
        let log = std::env::temp_dir().join(format!("plyfold-quota-{}", std::process::id()));
        let _ = std::fs::remove_file(&log);
        for _ in 0..2 {
            let running = RUNNING.lock().await;
            let mut cmd = Command::new("sh");
            cmd.args(["-c", "echo start >> \"$0\"; echo '{}'; cat > /dev/null; sleep 0.3; echo end >> \"$0\""]).arg(&log);
            let mut cli = Conversation::start(cmd).unwrap();
            assert!(reply(&mut cli.lines, |_| true).await.is_some());
            cli.finish(running);
        }
        drop(RUNNING.lock().await);
        assert_eq!(std::fs::read_to_string(&log).unwrap(), "start\nend\nstart\nend\n");
        let _ = std::fs::remove_file(&log);
    }

    /// Against the installed Codex (needs `codex` on PATH and a sign-in): `cargo test -p plyfold-core live_codex -- --ignored`
    #[tokio::test]
    #[ignore]
    async fn live_codex_limits() {
        let report = read_codex("codex", None).await;
        assert_eq!(report.status, QuotaStatus::Ready, "{report:?}");
    }

    #[tokio::test]
    #[ignore = "requires a Claude Code subscription sign-in"]
    async fn live_claude_limits() {
        let report = read_claude("claude", None).await;
        assert_eq!(report.status, QuotaStatus::Ready, "{report:?}");
    }

    #[tokio::test]
    #[ignore = "requires an Antigravity CLI sign-in"]
    async fn live_antigravity_limits() {
        let report = read_antigravity("agy").await;
        assert_eq!(report.status, QuotaStatus::Ready, "{report:?}");
    }
}
