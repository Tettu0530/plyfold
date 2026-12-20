//! The runtime behind Superweave: a JavaScript program, written by an agent, that starts Plyfold sessions, waits for
//! them and combines what they report. The program runs in QuickJS with no file system, network, timers or processes;
//! its only way out is the `plyfold` object, whose calls go to a [`Host`] (the engine, or a fake one in tests).
//!
//! ```js
//! plyfold.phase("Tests");
//! const results = await Promise.all(files.map((f) => plyfold.agent({ prompt: `Add tests for ${f}` })));
//! return { done: results.filter((r) => r.status === "done").length };
//! ```

use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rquickjs::prelude::Async;
use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Function, Promise};
use serde_json::Value;

mod hook;
mod transform;
pub use hook::{HookHost, HookLimits, MAX_HOOK, NETWORK, PERMISSIONS, network_host, permission_of, run_hook};
pub use transform::{MAX_TRANSFORM, TransformLimits, transform};

/// What the program can ask for. Implemented by the engine; tests use a fake
pub trait Host: Send + Sync + 'static {
    /// Start a session with `request` (the object passed to `plyfold.agent`) and resolve when its turn ends
    fn agent(&self, request: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
    /// A follow-up to a session the workflow started, resolving when that turn ends
    fn reply(&self, session: String, prompt: String) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
    /// Put a question to the person (the object passed to `plyfold.ask`) and resolve with their answer
    fn ask(&self, question: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
    /// `plyfold.state`: `{ op: "get", key? }` or `{ op: "set", key, value }` on the values the workflow shares
    fn state(&self, request: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
    /// `plyfold.run`: `{ command, session? }`, one of the commands the workflow declared
    fn run(&self, request: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
    /// `plyfold.phase` and `plyfold.log`
    fn progress(&self, progress: Progress);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Progress {
    Phase(String),
    Log(String),
}

#[derive(Debug, Clone)]
pub struct Limits {
    /// How long the whole program may run
    pub run_time: Duration,
    /// The runtime's heap
    pub memory: usize,
    /// How long the program may compute without waiting on a session
    pub cpu_slice: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Self { run_time: Duration::from_secs(4 * 60 * 60), memory: 64 * 1024 * 1024, cpu_slice: Duration::from_secs(5) }
    }
}

/// Stops a running program from outside (the Stop button). Sessions it started are the host's to stop
#[derive(Clone, Default)]
pub struct StopHandle(Arc<(AtomicBool, tokio::sync::Notify)>);

impl StopHandle {
    pub fn stop(&self) {
        self.0.0.store(true, Ordering::SeqCst);
        self.0.1.notify_waiters();
    }
    pub fn stopped(&self) -> bool {
        self.0.0.load(Ordering::SeqCst)
    }
    /// Resolves once `stop` is called
    pub async fn wait(&self) {
        let notified = self.0.1.notified();
        tokio::pin!(notified);
        // Registered before the check, so a stop between the two still wakes it
        notified.as_mut().enable();
        if self.stopped() {
            return;
        }
        notified.await;
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    /// What the program returned (null for nothing)
    Done(Value),
    /// It threw, did not compile, or ran past a limit
    Failed(String),
    Stopped,
}

/// The longest source accepted
pub const MAX_SCRIPT: usize = 100_000;
/// plyfold.phase and plyfold.log calls passed to the host in one run
const MAX_PROGRESS: usize = 10_000;

const PRELUDE: &str = r#"
const plyfold = Object.freeze({
  agent: async (request) => {
    const answer = JSON.parse(await __plyfold_agent(JSON.stringify(request ?? {})));
    if (answer && typeof answer.__error === "string") throw new Error(answer.__error);
    return answer;
  },
  reply: async (session, prompt) => {
    const answer = JSON.parse(await __plyfold_reply(String(session), String(prompt)));
    if (answer && typeof answer.__error === "string") throw new Error(answer.__error);
    return answer;
  },
  ask: async (question) => {
    const request = typeof question === "string" ? { question } : (question ?? {});
    const answer = JSON.parse(await __plyfold_ask(JSON.stringify(request)));
    if (answer && typeof answer.__error === "string") throw new Error(answer.__error);
    return answer;
  },
  state: Object.freeze({
    get: async (key) => {
      const answer = JSON.parse(await __plyfold_state(JSON.stringify(key === undefined ? { op: "get" } : { op: "get", key: String(key) })));
      if (answer && typeof answer.__error === "string") throw new Error(answer.__error);
      return answer;
    },
    set: async (key, value) => {
      const answer = JSON.parse(await __plyfold_state(JSON.stringify({ op: "set", key: String(key), value: value === undefined ? null : value })));
      if (answer && typeof answer.__error === "string") throw new Error(answer.__error);
      return answer;
    },
  }),
  run: async (command, options) => {
    const request = { command: String(command) };
    if (options && options.session !== undefined) request.session = String(options.session);
    const answer = JSON.parse(await __plyfold_run(JSON.stringify(request)));
    if (answer && typeof answer.__error === "string") throw new Error(answer.__error);
    return answer;
  },
  phase: (text) => { __plyfold_progress("phase", String(text)); },
  log: (...parts) => { __plyfold_progress("log", parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")); },
});
globalThis.plyfold = plyfold;
"#;

/// Run `script` (the body of an async function that receives `inputs`) to the end
pub async fn run(script: &str, inputs: Value, host: Arc<dyn Host>, limits: Limits, stop: StopHandle) -> Outcome {
    if script.len() > MAX_SCRIPT {
        return Outcome::Failed(format!("The script is longer than {MAX_SCRIPT} bytes."));
    }
    // Stopping ends the program even while it waits on sessions (the interrupt handler only runs while it computes)
    let outcome = tokio::select! {
        outcome = tokio::time::timeout(limits.run_time, execute(script, inputs, host, &limits, stop.clone())) => outcome,
        () = stop.wait() => return Outcome::Stopped,
    };
    match outcome {
        _ if stop.stopped() => Outcome::Stopped,
        Ok(outcome) => outcome,
        Err(_) => Outcome::Failed(format!("The workflow ran longer than {} minutes.", limits.run_time.as_secs() / 60)),
    }
}

/// An interrupt check that ends a program once it computes for longer than `cpu` without waiting. QuickJS calls it
/// now and then while code runs, never while the program awaits a host call, so calls close together are one slice
/// of computing and a slice past the limit is a busy loop. The flag tells afterwards that this check ended it
pub(crate) fn cpu_slice_check(cpu: Duration) -> (impl FnMut() -> bool + Send + 'static, Arc<AtomicBool>) {
    let interrupted = Arc::new(AtomicBool::new(false));
    let flag = interrupted.clone();
    let (mut slice_start, mut last_call) = (Instant::now(), Instant::now());
    let check = move || {
        let now = Instant::now();
        if now.duration_since(last_call) > Duration::from_millis(50) {
            slice_start = now;
        }
        last_call = now;
        let over = now.duration_since(slice_start) > cpu;
        if over {
            flag.store(true, Ordering::SeqCst);
        }
        over
    };
    (check, interrupted)
}

async fn execute(script: &str, inputs: Value, host: Arc<dyn Host>, limits: &Limits, stop: StopHandle) -> Outcome {
    let runtime = match AsyncRuntime::new() {
        Ok(rt) => rt,
        Err(e) => return Outcome::Failed(e.to_string()),
    };
    runtime.set_memory_limit(limits.memory).await;
    runtime.set_max_stack_size(1024 * 1024).await;
    let cpu = limits.cpu_slice;
    let (mut over_cpu, interrupted) = cpu_slice_check(cpu);
    {
        let stop = stop.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || over_cpu() || stop.stopped()))).await;
    }
    let context = match AsyncContext::full(&runtime).await {
        Ok(c) => c,
        Err(e) => return Outcome::Failed(e.to_string()),
    };

    let source =
        format!("(async () => {{ const inputs = JSON.parse(__plyfold_inputs);\n{script}\n}})().then((r) => JSON.stringify(r === undefined ? null : r))");
    let inputs = inputs.to_string();
    let result: Result<String, String> = context
        .async_with(async move |ctx| -> Result<String, String> {
            let globals = ctx.globals();
            let install = || -> rquickjs::Result<()> {
                globals.set("__plyfold_inputs", inputs.clone())?;
                let agent_host = host.clone();
                globals.set(
                "__plyfold_agent",
                Function::new(ctx.clone(), Async(move |request: String| {
                    let host = agent_host.clone();
                    async move { Ok::<String, rquickjs::Error>(answer(serde_json::from_str(&request).map_err(|e| e.to_string()), |r| host.agent(r)).await) }
                }))?,
            )?;
                let reply_host = host.clone();
                globals.set(
                    "__plyfold_reply",
                    Function::new(
                        ctx.clone(),
                        Async(move |session: String, prompt: String| {
                            let host = reply_host.clone();
                            async move { Ok::<String, rquickjs::Error>(answer(Ok(Value::Null), |_| host.reply(session, prompt)).await) }
                        }),
                    )?,
                )?;
                let ask_host = host.clone();
                globals.set(
                    "__plyfold_ask",
                    Function::new(
                        ctx.clone(),
                        Async(move |question: String| {
                            let host = ask_host.clone();
                            async move {
                                Ok::<String, rquickjs::Error>(answer(serde_json::from_str(&question).map_err(|e| e.to_string()), |q| host.ask(q)).await)
                            }
                        }),
                    )?,
                )?;
                let state_host = host.clone();
                globals.set(
                    "__plyfold_state",
                    Function::new(
                        ctx.clone(),
                        Async(move |request: String| {
                            let host = state_host.clone();
                            async move {
                                Ok::<String, rquickjs::Error>(answer(serde_json::from_str(&request).map_err(|e| e.to_string()), |r| host.state(r)).await)
                            }
                        }),
                    )?,
                )?;
                let run_host = host.clone();
                globals.set(
                    "__plyfold_run",
                    Function::new(
                        ctx.clone(),
                        Async(move |request: String| {
                            let host = run_host.clone();
                            async move {
                                Ok::<String, rquickjs::Error>(answer(serde_json::from_str(&request).map_err(|e| e.to_string()), |r| host.run(r)).await)
                            }
                        }),
                    )?,
                )?;
                let progress_host = host.clone();
                // Past the cap, progress is dropped here, so a loop of plyfold.log calls is plain computing again and
                // meets the CPU limit
                let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
                globals.set(
                    "__plyfold_progress",
                    Function::new(ctx.clone(), move |kind: String, text: String| {
                        if calls.fetch_add(1, Ordering::Relaxed) >= MAX_PROGRESS {
                            return;
                        }
                        let text: String = text.chars().take(2000).collect();
                        progress_host.progress(if kind == "phase" { Progress::Phase(text) } else { Progress::Log(text) });
                    })?,
                )?;
                ctx.eval::<(), _>(PRELUDE)?;
                Ok(())
            };
            install().catch(&ctx).map_err(|e| e.to_string())?;
            let promise: Promise = ctx.eval(source.as_str()).catch(&ctx).map_err(|e| e.to_string())?;
            promise.into_future::<String>().await.catch(&ctx).map_err(|e| e.to_string())
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
    // Jobs left behind (sessions nobody awaited) are dropped with the runtime
    if stop.stopped() {
        return Outcome::Stopped;
    }
    match result {
        Ok(json) => Outcome::Done(serde_json::from_str(&json).unwrap_or(Value::Null)),
        Err(_) if interrupted.load(Ordering::SeqCst) => {
            Outcome::Failed(format!("The script computed for more than {} seconds without waiting on a session.", cpu.as_secs()))
        }
        Err(e) => Outcome::Failed(e),
    }
}

/// A host call's result as JSON for the prelude: the value, or `{ "__error": message }` for it to throw
async fn answer<F, Fut>(request: Result<Value, String>, call: F) -> String
where
    F: FnOnce(Value) -> Fut,
    Fut: Future<Output = Result<Value, String>>,
{
    let result = match request {
        Ok(request) => call(request).await,
        Err(e) => Err(format!("Invalid arguments: {e}")),
    };
    match result {
        Ok(value) => value.to_string(),
        Err(error) => serde_json::json!({ "__error": error }).to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::Mutex;
    use std::sync::atomic::AtomicUsize;

    #[derive(Default)]
    struct State {
        started: AtomicUsize,
        running: AtomicUsize,
        most: AtomicUsize,
        progress: Mutex<Vec<Progress>>,
        state: Mutex<serde_json::Map<String, Value>>,
    }

    #[derive(Default, Clone)]
    struct Fake(Arc<State>);

    impl Host for Fake {
        fn agent(&self, request: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
            let me = self.0.clone();
            let n = me.started.fetch_add(1, Ordering::SeqCst);
            let prompt = request["prompt"].as_str().unwrap_or("").to_string();
            Box::pin(async move {
                let now = me.running.fetch_add(1, Ordering::SeqCst) + 1;
                me.most.fetch_max(now, Ordering::SeqCst);
                tokio::time::sleep(Duration::from_millis(20)).await;
                me.running.fetch_sub(1, Ordering::SeqCst);
                if prompt == "fail" {
                    return Err("the session failed".into());
                }
                Ok(json!({ "session": format!("s{n}"), "status": "done", "text": format!("did {prompt}") }))
            })
        }
        fn reply(&self, session: String, prompt: String) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
            Box::pin(async move { Ok(json!({ "session": session, "status": "done", "text": prompt })) })
        }
        fn ask(&self, question: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
            // Answers with the first choice, or says what it was asked
            Box::pin(async move {
                match question["options"].get(0) {
                    Some(first) => Ok(first.clone()),
                    None if question["question"] == "refuse" => Err("no answer".into()),
                    None => Ok(json!(format!("asked {}", question["question"].as_str().unwrap_or("")))),
                }
            })
        }
        fn state(&self, request: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
            let me = self.0.clone();
            Box::pin(async move {
                let mut state = me.state.lock().unwrap();
                match (request["op"].as_str(), request["key"].as_str()) {
                    (Some("set"), Some(key)) => {
                        state.insert(key.to_string(), request["value"].clone());
                        Ok(Value::Null)
                    }
                    (Some("get"), Some(key)) => Ok(state.get(key).cloned().unwrap_or(Value::Null)),
                    (Some("get"), None) => Ok(Value::Object(state.clone())),
                    _ => Err("bad state call".into()),
                }
            })
        }
        fn run(&self, request: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
            Box::pin(async move {
                match request["command"].as_str() {
                    Some("npm test") => Ok(json!({ "command": "npm test", "status": "passed", "session": request["session"] })),
                    _ => Err("not declared".into()),
                }
            })
        }
        fn progress(&self, progress: Progress) {
            self.0.progress.lock().unwrap().push(progress);
        }
    }

    fn host() -> (Arc<State>, Arc<dyn Host>) {
        let fake = Fake::default();
        (fake.0.clone(), Arc::new(fake))
    }

    #[tokio::test]
    async fn runs_sessions_in_parallel_and_returns_the_result() {
        let (fake, host) = host();
        let script = r#"
            plyfold.phase("Fan out");
            const results = await Promise.all(inputs.items.map((i) => plyfold.agent({ prompt: i })));
            plyfold.log("finished", results.length);
            return { texts: results.map((r) => r.text) };
        "#;
        let outcome = run(script, json!({ "items": ["a", "b", "c"] }), host, Limits::default(), StopHandle::default()).await;
        assert_eq!(outcome, Outcome::Done(json!({ "texts": ["did a", "did b", "did c"] })));
        assert_eq!(fake.started.load(Ordering::SeqCst), 3);
        assert_eq!(fake.most.load(Ordering::SeqCst), 3);
        assert_eq!(*fake.progress.lock().unwrap(), vec![Progress::Phase("Fan out".into()), Progress::Log("finished 3".into())]);
    }

    #[tokio::test]
    async fn ask_passes_the_question_and_returns_the_answer() {
        let (_, host) = host();
        let script = r#"
            const plain = await plyfold.ask("Go on?");
            const picked = await plyfold.ask({ question: "Which?", options: ["a", "b"] });
            let failed = null;
            try { await plyfold.ask("refuse"); } catch (e) { failed = e.message; }
            return { plain, picked, failed };
        "#;
        let outcome = run(script, json!({}), host, Limits::default(), StopHandle::default()).await;
        assert_eq!(outcome, Outcome::Done(json!({ "plain": "asked Go on?", "picked": "a", "failed": "no answer" })));
    }

    #[tokio::test]
    async fn state_is_shared_through_the_host() {
        let (_, host) = host();
        let script = r#"
            await plyfold.state.set("claimed", ["a.rs"]);
            await plyfold.state.set("count", 2);
            return { one: await plyfold.state.get("claimed"), missing: await plyfold.state.get("nope"), all: await plyfold.state.get() };
        "#;
        let outcome = run(script, json!({}), host, Limits::default(), StopHandle::default()).await;
        assert_eq!(outcome, Outcome::Done(json!({ "one": ["a.rs"], "missing": null, "all": { "claimed": ["a.rs"], "count": 2 } })));
    }

    #[tokio::test]
    async fn run_passes_the_command_and_throws_when_refused() {
        let (_, host) = host();
        let script = r#"
            const ok = await plyfold.run("npm test", { session: "s1" });
            let bad = "";
            try { await plyfold.run("rm -rf /"); } catch (e) { bad = String(e); }
            return { ok, bad };
        "#;
        let outcome = run(script, json!({}), host, Limits::default(), StopHandle::default()).await;
        assert_eq!(outcome, Outcome::Done(json!({ "ok": { "command": "npm test", "status": "passed", "session": "s1" }, "bad": "Error: not declared" })));
    }

    #[tokio::test]
    async fn a_failed_session_throws_and_can_be_caught() {
        let (_, host) = host();
        let caught = run(
            r#"try { await plyfold.agent({ prompt: "fail" }); } catch (e) { return String(e.message); }"#,
            Value::Null,
            host.clone(),
            Limits::default(),
            StopHandle::default(),
        )
        .await;
        assert_eq!(caught, Outcome::Done(json!("the session failed")));
        let thrown = run(r#"await plyfold.agent({ prompt: "fail" });"#, Value::Null, host, Limits::default(), StopHandle::default()).await;
        assert!(matches!(&thrown, Outcome::Failed(e) if e.contains("the session failed")));
    }

    #[tokio::test]
    async fn a_busy_loop_is_stopped() {
        let (_, host) = host();
        let limits = Limits { cpu_slice: Duration::from_millis(300), ..Limits::default() };
        let outcome = run("while (true) {}", Value::Null, host, limits, StopHandle::default()).await;
        assert!(matches!(&outcome, Outcome::Failed(e) if e.contains("without waiting")), "{outcome:?}");
    }

    #[tokio::test]
    async fn the_script_has_no_way_out_but_plyfold() {
        let (_, host) = host();
        let outcome = run(
            r#"return [typeof require, typeof process, typeof fetch, typeof setTimeout, typeof std, typeof os];"#,
            Value::Null,
            host,
            Limits::default(),
            StopHandle::default(),
        )
        .await;
        assert_eq!(outcome, Outcome::Done(json!(["undefined", "undefined", "undefined", "undefined", "undefined", "undefined"])));
    }

    #[tokio::test]
    async fn a_loop_of_log_calls_meets_the_cpu_limit() {
        let (_, host) = host();
        let limits = Limits { cpu_slice: Duration::from_millis(300), ..Limits::default() };
        let outcome = tokio::time::timeout(Duration::from_secs(20), run(r#"while (true) plyfold.log("x");"#, Value::Null, host, limits, StopHandle::default()))
            .await
            .expect("the loop was not stopped");
        assert!(matches!(&outcome, Outcome::Failed(_)), "{outcome:?}");
    }

    #[tokio::test]
    async fn stop_ends_a_waiting_program() {
        let (_, host) = host();
        let stop = StopHandle::default();
        let later = stop.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(5)).await;
            later.stop();
        });
        let outcome =
            run(r#"for (let i = 0; i < 1000; i++) await plyfold.agent({ prompt: "x" }); return "all";"#, Value::Null, host, Limits::default(), stop).await;
        assert_eq!(outcome, Outcome::Stopped);
    }

    #[tokio::test]
    async fn a_syntax_error_fails() {
        let (_, host) = host();
        let outcome = run("return (;", Value::Null, host, Limits::default(), StopHandle::default()).await;
        assert!(matches!(outcome, Outcome::Failed(_)));
    }
}
