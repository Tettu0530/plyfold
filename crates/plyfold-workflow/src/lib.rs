//! The runtime behind workflows: a JavaScript program, written by an agent, that starts Plyfold sessions, waits for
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

use rquickjs::context::EvalOptions;
use rquickjs::prelude::Async;
use rquickjs::{AsyncContext, AsyncRuntime, CatchResultExt, Function, Promise};
use serde_json::Value;

mod hook;
pub mod schema;
mod transform;
pub use hook::{HookHost, HookLimits, MAX_HOOK, NETWORK, PERMISSIONS, network_host, permission_of, run_hook};
pub use transform::{MAX_TRANSFORM, TransformLimits, transform};

/// What the program can ask for. Implemented by the engine; tests use a fake
pub trait Host: Send + Sync + 'static {
    /// Start a session with `request` (the object passed to `plyfold.agent`) and resolve when its turn ends
    fn agent(&self, request: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
    /// A follow-up to a session the workflow started, resolving when that turn ends. `options` is the third argument
    /// of `plyfold.reply` (`{ schema? }`), an empty object when there is none
    fn reply(&self, session: String, prompt: String, options: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;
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
  reply: async (session, prompt, options) => {
    const answer = JSON.parse(await __plyfold_reply(String(session), String(prompt), JSON.stringify(options ?? {})));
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
    run_with(script, inputs, host, limits, stop, None).await
}

/// `run`, with a flag that starts a new slice of computing when set (the dry run sets it at each stub call, which
/// stands for a wait on a session)
async fn run_with(script: &str, inputs: Value, host: Arc<dyn Host>, limits: Limits, stop: StopHandle, waited: Option<Arc<AtomicBool>>) -> Outcome {
    if script.len() > MAX_SCRIPT {
        return Outcome::Failed(format!("The script is longer than {MAX_SCRIPT} bytes."));
    }
    // Stopping ends the program even while it waits on sessions (the interrupt handler only runs while it computes)
    let outcome = tokio::select! {
        outcome = tokio::time::timeout(limits.run_time, execute(script, inputs, host, &limits, stop.clone(), waited)) => outcome,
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
    cpu_slice_check_with(cpu, None)
}

/// `cpu_slice_check`, where setting `waited` also starts a new slice
fn cpu_slice_check_with(cpu: Duration, waited: Option<Arc<AtomicBool>>) -> (impl FnMut() -> bool + Send + 'static, Arc<AtomicBool>) {
    let interrupted = Arc::new(AtomicBool::new(false));
    let flag = interrupted.clone();
    let (mut slice_start, mut last_call) = (Instant::now(), Instant::now());
    let check = move || {
        let now = Instant::now();
        if now.duration_since(last_call) > Duration::from_millis(50) || waited.as_ref().is_some_and(|w| w.swap(false, Ordering::SeqCst)) {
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

/// The name QuickJS gives the script in errors, turned into a line and column by [`located`]
const SCRIPT_FILE: &str = "workflow.js";

/// The script as a function of `inputs`. Its body starts on the second line, which [`located`] accounts for
fn wrapped(script: &str) -> String {
    format!("(async (inputs) => {{\n{script}\n}})")
}

/// An error from QuickJS as the agent reads it: the message, and where in the script it happened when known
/// ("unexpected token in expression: ';' (line 3, column 9)")
pub fn located(error: &str) -> String {
    let message = error.lines().next().unwrap_or_default().trim();
    let message = message.strip_prefix("Error: ").unwrap_or(message);
    let place = error.match_indices(SCRIPT_FILE).find_map(|(i, _)| {
        let rest = error[i + SCRIPT_FILE.len()..].strip_prefix(':')?;
        let mut parts = rest.splitn(3, |c: char| !c.is_ascii_digit());
        let line: usize = parts.next()?.parse().ok()?;
        let column: usize = parts.next()?.parse().ok()?;
        // The wrapper's first line comes before the script's
        (line > 1).then(|| (line - 1, column))
    });
    match place {
        Some((line, column)) => format!("{message} (line {line}, column {column})"),
        None => message.to_string(),
    }
}

async fn execute(script: &str, inputs: Value, host: Arc<dyn Host>, limits: &Limits, stop: StopHandle, waited: Option<Arc<AtomicBool>>) -> Outcome {
    let runtime = match AsyncRuntime::new() {
        Ok(rt) => rt,
        Err(e) => return Outcome::Failed(e.to_string()),
    };
    runtime.set_memory_limit(limits.memory).await;
    runtime.set_max_stack_size(1024 * 1024).await;
    let cpu = limits.cpu_slice;
    let (mut over_cpu, interrupted) = cpu_slice_check_with(cpu, waited);
    {
        let stop = stop.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || over_cpu() || stop.stopped()))).await;
    }
    let context = match AsyncContext::full(&runtime).await {
        Ok(c) => c,
        Err(e) => return Outcome::Failed(e.to_string()),
    };

    let source = wrapped(script);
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
                        Async(move |session: String, prompt: String, options: String| {
                            let host = reply_host.clone();
                            async move {
                                Ok::<String, rquickjs::Error>(
                                    answer(serde_json::from_str(&options).map_err(|e| e.to_string()), |o| host.reply(session, prompt, o)).await,
                                )
                            }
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
            // Compiled first, under a name errors point to (a syntax error stops it here, before anything runs)
            let mut options = EvalOptions::default();
            options.filename = Some(SCRIPT_FILE.into());
            let program: Function = ctx.eval_with_options(source.as_str(), options).catch(&ctx).map_err(|e| located(&e.to_string()))?;
            let start: Function = ctx
                .eval("(program) => program(JSON.parse(__plyfold_inputs)).then((r) => JSON.stringify(r === undefined ? null : r))")
                .catch(&ctx)
                .map_err(|e| e.to_string())?;
            let promise: Promise = start.call((program,)).catch(&ctx).map_err(|e| located(&e.to_string()))?;
            promise.into_future::<String>().await.catch(&ctx).map_err(|e| located(&e.to_string()))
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

/// Stub calls a dry run answers before it counts as passed (a script may loop on results that never change)
pub const DRY_RUN_CALLS: usize = 500;
/// How long a dry run goes on before it counts as passed. A script computing at that moment gets until its next
/// stub call, or the computing limit, so a busy loop still fails as it would for real
pub const DRY_RUN_TIME: Duration = Duration::from_secs(2);

/// Run `script` against a stub `host` that does no real work and answers at once, to find mistakes before a person
/// is asked to allow it: a syntax error, an error thrown and not caught (a call to something `plyfold` lacks, a call
/// the host refuses, a property read on undefined), or a script that ends without calling `plyfold.agent`. It ends
/// as passed after [`DRY_RUN_CALLS`] stub calls or [`DRY_RUN_TIME`]. The limits on computing between awaits are the
/// real ones
pub async fn dry_run(script: &str, inputs: Value, host: Arc<dyn Host>, limits: Limits) -> Result<(), String> {
    let stop = StopHandle::default();
    let waited = Arc::new(AtomicBool::new(false));
    let dry = Arc::new(DryHost {
        inner: host,
        stop: stop.clone(),
        waited: waited.clone(),
        calls: Default::default(),
        agents: Default::default(),
        until: Instant::now() + DRY_RUN_TIME,
    });
    // Past the time, a script that neither calls a stub nor computes (it awaits something that never settles) ends
    // here; one that computes meets the computing limit first
    let cut = DRY_RUN_TIME + limits.cpu_slice + Duration::from_secs(1);
    let outcome = tokio::select! {
        outcome = run_with(script, inputs, Arc::new(dry.clone()), limits, stop.clone(), Some(waited)) => outcome,
        () = tokio::time::sleep(cut) => {
            stop.stop();
            Outcome::Stopped
        }
    };
    if let Outcome::Failed(error) = outcome {
        // QuickJS does not name what was called; most often it is a misspelt plyfold function
        if error.starts_with("not a function") {
            return Err(format!("{error}; plyfold has agent, reply, ask, state.get, state.set, run, phase and log"));
        }
        return Err(error);
    }
    // A run cut short may not have reached its sessions yet
    if matches!(outcome, Outcome::Done(_)) && dry.agents.load(Ordering::SeqCst) == 0 {
        return Err("The script ended without calling plyfold.agent, so it would start no session.".into());
    }
    Ok(())
}

/// Counts the stub calls of a dry run and ends it once it has gone far enough
struct DryHost {
    inner: Arc<dyn Host>,
    stop: StopHandle,
    waited: Arc<AtomicBool>,
    calls: std::sync::atomic::AtomicUsize,
    agents: std::sync::atomic::AtomicUsize,
    until: Instant,
}

type HostAnswer = Pin<Box<dyn Future<Output = Result<Value, String>> + Send>>;

impl DryHost {
    /// Whether the run has gone far enough; it then stops, and the call never settles
    fn enough(&self, waits: bool) -> bool {
        if waits {
            // Stands for a wait on a session: computing before and after are separate slices
            self.waited.store(true, Ordering::SeqCst);
        }
        if self.calls.fetch_add(1, Ordering::SeqCst) >= DRY_RUN_CALLS || Instant::now() >= self.until {
            self.stop.stop();
            return true;
        }
        false
    }
}

impl Host for Arc<DryHost> {
    fn agent(&self, request: Value) -> HostAnswer {
        if self.enough(true) {
            return Box::pin(std::future::pending());
        }
        self.agents.fetch_add(1, Ordering::SeqCst);
        self.inner.agent(request)
    }
    fn reply(&self, session: String, prompt: String, options: Value) -> HostAnswer {
        if self.enough(true) {
            return Box::pin(std::future::pending());
        }
        self.inner.reply(session, prompt, options)
    }
    fn ask(&self, question: Value) -> HostAnswer {
        if self.enough(true) {
            return Box::pin(std::future::pending());
        }
        self.inner.ask(question)
    }
    fn state(&self, request: Value) -> HostAnswer {
        if self.enough(false) {
            return Box::pin(std::future::pending());
        }
        self.inner.state(request)
    }
    fn run(&self, request: Value) -> HostAnswer {
        if self.enough(true) {
            return Box::pin(std::future::pending());
        }
        self.inner.run(request)
    }
    fn progress(&self, progress: Progress) {
        self.inner.progress(progress);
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
        fn reply(&self, session: String, prompt: String, options: Value) -> Pin<Box<dyn Future<Output = Result<Value, String>> + Send>> {
            Box::pin(async move { Ok(json!({ "session": session, "status": "done", "text": prompt, "options": options })) })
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
    async fn reply_passes_its_options() {
        let (_, host) = host();
        let script = r#"
            const plain = await plyfold.reply("s1", "go on");
            const typed = await plyfold.reply("s1", "count", { schema: { type: "integer" } });
            return [plain.options, typed.options];
        "#;
        let outcome = run(script, json!({}), host, Limits::default(), StopHandle::default()).await;
        assert_eq!(outcome, Outcome::Done(json!([{}, { "schema": { "type": "integer" } }])));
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

    #[test]
    fn errors_point_into_the_script() {
        assert_eq!(located("Error: unexpected token in expression: ';'\n    at workflow.js:3:9\n"), "unexpected token in expression: ';' (line 2, column 9)");
        assert_eq!(located("Error: boom\n    at agent (<input>:7:5)\n"), "boom");
    }

    #[tokio::test]
    async fn a_dry_run_ends_a_script_that_waits_for_ever() {
        let (_, host) = host();
        let limits = Limits { cpu_slice: Duration::from_millis(300), ..Limits::default() };
        let script = r#"await plyfold.agent({ prompt: "x" }); await new Promise(() => {});"#;
        assert_eq!(dry_run(script, Value::Null, host.clone(), limits.clone()).await, Ok(()));
        // A busy loop still meets the computing limit
        let busy = dry_run(r#"await plyfold.agent({ prompt: "x" }); while (true) {}"#, Value::Null, host, limits).await;
        assert!(matches!(&busy, Err(e) if e.contains("without waiting")), "{busy:?}");
    }
}
