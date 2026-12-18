//! Plugin hooks: a plugin's `function handle(event)` run when something happens in Plyfold (a turn ends, a merge is
//! about to happen, a session is created, a comparison ends). It runs in its own QuickJS runtime like a transform, and
//! its only way out is a small `plyfold` object whose calls are gated by the permissions the plugin declares:
//!
//! - `git:read`: `plyfold.git.changedFiles()`, `plyfold.git.diffStat()`
//! - `checks:run`: `plyfold.checks.commands()`, `plyfold.checks.run(command)` (one of the repository's checks)
//! - `session:prompt`: `plyfold.session.prompt(text)`
//! - `notify`: `plyfold.notify(title, body)`
//! - `network:<host>` (schema 4): `plyfold.fetch(url, { method, headers, body })`, to that host only over HTTPS.
//!   Secrets the plugin declares are written as `{{secret:name}}` and filled in by Plyfold; the handler never sees them
//!
//! A call the plugin has not declared the permission for throws. The handler may be async; what it returns is the
//! hook's result (only `before_merge` reads it).

use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rquickjs::prelude::Async;
use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Function, Promise};
use serde_json::Value;

/// The permissions a plugin may declare
pub const PERMISSIONS: [&str; 4] = ["git:read", "checks:run", "session:prompt", "notify"];

/// The prefix of a permission to reach one host: `network:api.linear.app`
pub const NETWORK: &str = "network:";

/// The host in a `network:<host>` permission, when it is a plain public DNS name (no IP address, port, wildcard or
/// local name)
pub fn network_host(permission: &str) -> Option<&str> {
    let host = permission.strip_prefix(NETWORK)?;
    let labels: Vec<&str> = host.split('.').collect();
    let ok = host.len() <= 253
        && labels.len() >= 2
        && labels.iter().all(|l| !l.is_empty() && l.len() <= 63 && !l.starts_with('-') && !l.ends_with('-') && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-'))
        // The last label is a name, so an IPv4 address does not pass
        && labels.last().is_some_and(|l| l.bytes().any(|b| b.is_ascii_lowercase()))
        && !matches!(*labels.last().unwrap(), "local" | "localhost" | "internal" | "lan" | "home" | "arpa");
    ok.then_some(host)
}

/// Each call a handler can make and the permission it needs
const METHODS: [(&str, &str); 7] = [
    ("git.changedFiles", "git:read"),
    ("git.diffStat", "git:read"),
    ("checks.commands", "checks:run"),
    ("checks.run", "checks:run"),
    ("session.prompt", "session:prompt"),
    ("notify", "notify"),
    // Any network:<host>; the engine checks the URL's host against them
    ("fetch", NETWORK),
];

/// The longest hook source accepted
pub const MAX_HOOK: usize = 64 * 1024;

/// What a handler's calls go to. Implemented by the engine; tests use a fake
pub trait HookHost: Send + Sync + 'static {
    /// One of the calls in `METHODS`, already allowed by the plugin's permissions
    fn call(&self, method: String, args: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
}

#[derive(Debug, Clone)]
pub struct HookLimits {
    /// How long the handler may run, waiting included (a check it runs counts)
    pub run_time: Duration,
    pub memory: usize,
    /// How long it may compute without waiting on a call
    pub cpu_slice: Duration,
}

impl Default for HookLimits {
    fn default() -> Self {
        Self { run_time: Duration::from_secs(15 * 60), memory: 32 * 1024 * 1024, cpu_slice: Duration::from_secs(2) }
    }
}

const PRELUDE: &str = r#"
const __plyfold_do = async (method, args) => {
  const answer = JSON.parse(await __plyfold_call(method, JSON.stringify(args ?? null)));
  if (answer && typeof answer.__error === "string") throw new Error(answer.__error);
  return answer;
};
globalThis.plyfold = Object.freeze({
  git: Object.freeze({
    changedFiles: () => __plyfold_do("git.changedFiles"),
    diffStat: () => __plyfold_do("git.diffStat"),
  }),
  checks: Object.freeze({
    commands: () => __plyfold_do("checks.commands"),
    run: (command) => __plyfold_do("checks.run", { command: String(command) }),
  }),
  session: Object.freeze({
    prompt: (text) => __plyfold_do("session.prompt", { text: String(text) }),
  }),
  notify: (title, body) => __plyfold_do("notify", { title: String(title), body: body === undefined ? "" : String(body) }),
  fetch: (url, init) => {
    const o = init ?? {};
    const body = o.body === undefined || o.body === null ? undefined : typeof o.body === "string" ? o.body : JSON.stringify(o.body);
    const json = o.body !== undefined && o.body !== null && typeof o.body !== "string";
    return __plyfold_do("fetch", { url: String(url), method: o.method === undefined ? "GET" : String(o.method), headers: o.headers ?? {}, body, json });
  },
});
"#;

/// The permission `method` needs, or None for a call that does not exist
pub fn permission_of(method: &str) -> Option<&'static str> {
    METHODS.iter().find(|(m, _)| *m == method).map(|(_, p)| *p)
}

/// Run `source`'s `handle(event)` with these permissions and return what it gives back (null for nothing)
pub async fn run_hook(source: &str, event: Value, permissions: &[String], host: Arc<dyn HookHost>, limits: HookLimits) -> Result<Value, String> {
    if source.len() > MAX_HOOK {
        return Err(format!("the hook is longer than {} KB", MAX_HOOK / 1024));
    }
    let run_time = limits.run_time;
    match tokio::time::timeout(run_time, execute(source, event, permissions.to_vec(), host, &limits)).await {
        Ok(result) => result,
        Err(_) => Err(format!("the hook ran longer than {} s", run_time.as_secs())),
    }
}

async fn execute(source: &str, event: Value, permissions: Vec<String>, host: Arc<dyn HookHost>, limits: &HookLimits) -> Result<Value, String> {
    let runtime = AsyncRuntime::new().map_err(|e| e.to_string())?;
    runtime.set_memory_limit(limits.memory).await;
    runtime.set_max_stack_size(512 * 1024).await;
    let slice = Arc::new(Mutex::new((Instant::now(), Instant::now())));
    let cpu = limits.cpu_slice;
    let interrupted = Arc::new(AtomicBool::new(false));
    {
        let (slice, interrupted) = (slice.clone(), interrupted.clone());
        runtime
            .set_interrupt_handler(Some(Box::new(move || {
                let now = Instant::now();
                let mut s = slice.lock().unwrap();
                if now.duration_since(s.1) > Duration::from_millis(50) {
                    s.0 = now;
                }
                s.1 = now;
                let over = now.duration_since(s.0) > cpu;
                if over {
                    interrupted.store(true, Ordering::SeqCst);
                }
                over
            })))
            .await;
    }
    let context = AsyncContext::full(&runtime).await.map_err(|e| e.to_string())?;
    let event = event.to_string();
    let program = format!(
        "{source}\n;(async () => {{ if (typeof handle !== \"function\") throw new Error(\"the file declares no function handle(event)\");\n\
         const out = await handle(JSON.parse(__plyfold_event));\n\
         return JSON.stringify(out === undefined ? null : out); }})()"
    );
    let result: Result<String, String> = context
        .async_with(async move |ctx| -> Result<String, String> {
            let globals = ctx.globals();
            let install = || -> rquickjs::Result<()> {
                globals.set("__plyfold_event", event.clone())?;
                let host = host.clone();
                let permissions = permissions.clone();
                globals.set(
                    "__plyfold_call",
                    Function::new(
                        ctx.clone(),
                        Async(move |method: String, args: String| {
                            let host = host.clone();
                            let allowed = match permission_of(&method) {
                                None => Err(format!("plyfold has no call {method}")),
                                Some(NETWORK) if !permissions.iter().any(|d| d.starts_with(NETWORK)) => {
                                    Err(format!("plyfold.{method} needs a \"network:<host>\" permission, which this plugin does not declare"))
                                }
                                Some(p) if p != NETWORK && !permissions.iter().any(|d| d == p) => {
                                    Err(format!("plyfold.{method} needs the \"{p}\" permission, which this plugin does not declare"))
                                }
                                Some(_) => serde_json::from_str::<Value>(&args).map_err(|e| format!("Invalid arguments: {e}")),
                            };
                            async move {
                                let result = match allowed {
                                    Ok(args) => host.call(method, args).await,
                                    Err(e) => Err(e),
                                };
                                Ok::<String, rquickjs::Error>(match result {
                                    Ok(value) => value.to_string(),
                                    Err(error) => serde_json::json!({ "__error": error }).to_string(),
                                })
                            }
                        }),
                    )?,
                )?;
                ctx.eval::<(), _>(PRELUDE)?;
                Ok(())
            };
            install().catch(&ctx).map_err(|e| e.to_string())?;
            let promise: Promise = ctx.eval(program.as_str()).catch(&ctx).map_err(|e| e.to_string())?;
            promise.into_future::<String>().await.catch(&ctx).map_err(|e| e.to_string())
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
    match result {
        Ok(json) => Ok(serde_json::from_str(&json).unwrap_or(Value::Null)),
        Err(_) if interrupted.load(Ordering::SeqCst) => Err(format!("the hook computed for more than {} ms without waiting", cpu.as_millis())),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[derive(Default)]
    struct Fake(Mutex<Vec<(String, Value)>>);

    impl HookHost for Fake {
        fn call(&self, method: String, args: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
            self.0.lock().unwrap().push((method.clone(), args));
            Box::pin(async move {
                match method.as_str() {
                    "git.changedFiles" => Ok(json!([{ "path": "src/a.rs", "added": 3, "removed": 1 }])),
                    "checks.run" => Ok(json!({ "status": "failed", "exit_code": 1, "output": "lint: 2 problems" })),
                    _ => Ok(Value::Null),
                }
            })
        }
    }

    fn perms(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    async fn run(source: &str, event: Value, list: &[&str]) -> (Result<Value, String>, Vec<(String, Value)>) {
        let fake = Arc::new(Fake::default());
        let limits = HookLimits { cpu_slice: Duration::from_millis(300), ..Default::default() };
        let out = run_hook(source, event, &perms(list), fake.clone(), limits).await;
        let calls = fake.0.lock().unwrap().clone();
        (out, calls)
    }

    #[tokio::test]
    async fn a_handler_calls_what_it_declares() {
        let source = r#"
            async function handle(event) {
              const files = await plyfold.git.changedFiles();
              if (files.length === 0) return;
              const lint = await plyfold.checks.run("npm run lint");
              if (lint.status === "failed") await plyfold.session.prompt("Fix these:\n" + lint.output);
              return { session: event.session.id };
            }"#;
        let (out, calls) = run(source, json!({ "session": { "id": "s1" } }), &["git:read", "checks:run", "session:prompt"]).await;
        assert_eq!(out.unwrap(), json!({ "session": "s1" }));
        let methods: Vec<&str> = calls.iter().map(|(m, _)| m.as_str()).collect();
        assert_eq!(methods, ["git.changedFiles", "checks.run", "session.prompt"]);
        assert_eq!(calls[2].1, json!({ "text": "Fix these:\nlint: 2 problems" }));
    }

    #[tokio::test]
    async fn an_undeclared_call_throws_and_never_reaches_the_host() {
        let (out, calls) = run("async function handle() { await plyfold.session.prompt('hi'); }", json!({}), &["git:read"]).await;
        assert!(out.unwrap_err().contains("\"session:prompt\" permission"));
        assert!(calls.is_empty());
        let (caught, _) = run("async function handle() { try { await plyfold.notify('a'); } catch (e) { return e.message; } }", json!({}), &[]).await;
        assert!(caught.unwrap().as_str().unwrap().contains("\"notify\" permission"));
    }

    #[tokio::test]
    async fn has_nothing_else_and_reports_errors() {
        let (out, _) = run(
            "function handle() { return [typeof require, typeof fetch, typeof setTimeout, typeof process, typeof __plyfold_do === 'function']; }",
            json!({}),
            &[],
        )
        .await;
        assert_eq!(out.unwrap(), json!(["undefined", "undefined", "undefined", "undefined", true]));
        assert!(run("const x = 1;", json!({}), &[]).await.0.unwrap_err().contains("declares no function handle"));
        assert!(run("function handle() { throw new Error('nope'); }", json!({}), &[]).await.0.unwrap_err().contains("nope"));
        assert!(run("function handle() { for (;;) {} }", json!({}), &[]).await.0.unwrap_err().contains("computed for more than"));
        assert_eq!(run("function handle() {}", json!({}), &[]).await.0.unwrap(), Value::Null);
        assert_eq!(permission_of("checks.run"), Some("checks:run"));
        assert_eq!(permission_of("fs.read"), None);
    }

    #[tokio::test]
    async fn fetch_needs_a_network_permission_and_sends_its_body_as_json() {
        let source = "async function handle() { return await plyfold.fetch('https://hooks.example.com/x', { method: 'POST', body: { text: 'hi' } }); }";
        let (out, calls) = run(source, json!({}), &["notify"]).await;
        assert!(out.unwrap_err().contains("network:<host>"));
        assert!(calls.is_empty());
        let (_, calls) = run(source, json!({}), &["network:hooks.example.com"]).await;
        assert_eq!(calls[0].0, "fetch");
        assert_eq!(calls[0].1["body"], json!("{\"text\":\"hi\"}"));
        assert_eq!(calls[0].1["json"], json!(true));
        assert_eq!(calls[0].1["method"], json!("POST"));
    }

    #[test]
    fn a_network_permission_names_one_public_host() {
        assert_eq!(network_host("network:api.linear.app"), Some("api.linear.app"));
        assert_eq!(network_host("network:hooks.slack.com"), Some("hooks.slack.com"));
        for bad in [
            "network:localhost",
            "network:127.0.0.1",
            "network:*.example.com",
            "network:example",
            "network:Example.com",
            "network:a.b:8080",
            "network:nas.local",
            "notify",
            "network:",
        ] {
            assert_eq!(network_host(bad), None, "{bad}");
        }
    }
}
