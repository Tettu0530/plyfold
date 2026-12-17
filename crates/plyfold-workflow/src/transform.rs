//! Plugin transforms: a small function a plugin ships to turn JSON it cannot read with pointers (a provider's usage
//! that needs arithmetic, a test report) into the shape Plyfold expects. It runs in its own QuickJS runtime with no
//! `plyfold` object, no timers, files, network or keys, under a short CPU limit and a small heap.
//!
//! The file declares `function transform(input) { ... }` and returns a JSON value.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use rquickjs::{CatchResultExt, Context, Runtime};
use serde_json::Value;

#[derive(Debug, Clone)]
pub struct TransformLimits {
    /// How long the function may compute
    pub cpu: Duration,
    pub memory: usize,
    /// Largest input, as JSON
    pub input: usize,
    /// Largest output, as JSON
    pub output: usize,
}

impl Default for TransformLimits {
    fn default() -> Self {
        Self { cpu: Duration::from_secs(2), memory: 32 * 1024 * 1024, input: 2 * 1024 * 1024, output: 512 * 1024 }
    }
}

/// The longest transform source accepted
pub const MAX_TRANSFORM: usize = 64 * 1024;

/// Run `source`'s `transform(input)` and return what it gives back. Blocking: call it from `spawn_blocking`
pub fn transform(source: &str, input: &Value, limits: &TransformLimits) -> Result<Value, String> {
    if source.len() > MAX_TRANSFORM {
        return Err(format!("the transform is longer than {} KB", MAX_TRANSFORM / 1024));
    }
    let input = input.to_string();
    if input.len() > limits.input {
        return Err(format!("the input is larger than {} KB", limits.input / 1024));
    }
    let runtime = Runtime::new().map_err(|e| e.to_string())?;
    runtime.set_memory_limit(limits.memory);
    runtime.set_max_stack_size(512 * 1024);
    let started = Instant::now();
    let cpu = limits.cpu;
    let over = Arc::new(AtomicBool::new(false));
    {
        let over = over.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || {
            let past = started.elapsed() > cpu;
            if past {
                over.store(true, Ordering::SeqCst);
            }
            past
        })));
    }
    let context = Context::full(&runtime).map_err(|e| e.to_string())?;
    let result: Result<String, String> = context.with(|ctx| {
        ctx.globals().set("__plyfold_input", input).catch(&ctx).map_err(|e| e.to_string())?;
        ctx.eval::<(), _>(source).catch(&ctx).map_err(|e| e.to_string())?;
        let out: Option<String> = ctx
            .eval(
                r#"(() => {
                  if (typeof transform !== "function") throw new Error("the file declares no function transform(input)");
                  const out = transform(JSON.parse(__plyfold_input));
                  return out === undefined ? "null" : JSON.stringify(out);
                })()"#,
            )
            .catch(&ctx)
            .map_err(|e| e.to_string())?;
        Ok(out.unwrap_or_else(|| "null".into()))
    });
    let json = match result {
        Ok(json) => json,
        Err(_) if over.load(Ordering::SeqCst) => return Err(format!("the transform computed for more than {} ms", cpu.as_millis())),
        Err(e) => return Err(e),
    };
    if json.len() > limits.output {
        return Err(format!("the transform returned more than {} KB", limits.output / 1024));
    }
    serde_json::from_str(&json).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn run(source: &str, input: Value) -> Result<Value, String> {
        transform(source, &input, &TransformLimits { cpu: Duration::from_millis(300), ..Default::default() })
    }

    #[test]
    fn returns_the_shape_it_builds() {
        let out = run(
            "function transform(input) { const used = input.spent / input.limit * 100; return { windows: [{ minutes: 300, used_percent: used }] }; }",
            json!({ "spent": 3, "limit": 12 }),
        )
        .unwrap();
        assert_eq!(out, json!({ "windows": [{ "minutes": 300, "used_percent": 25 }] }));
    }

    #[test]
    fn has_nothing_but_the_language() {
        for probe in ["plyfold", "fetch", "require", "setTimeout", "process", "Deno", "os", "std"] {
            let out = run(&format!("function transform() {{ return typeof globalThis[{probe:?}]; }}"), json!(null)).unwrap();
            assert_eq!(out, json!("undefined"), "{probe}");
        }
    }

    #[test]
    fn stops_a_loop_and_reports_errors() {
        assert!(run("function transform() { for (;;) {} }", json!(null)).unwrap_err().contains("computed for more than"));
        assert!(run("function transform() { throw new Error('bad report'); }", json!(null)).unwrap_err().contains("bad report"));
        assert!(run("const x = 1;", json!(null)).unwrap_err().contains("declares no function"));
        assert!(run("function transform( {", json!(null)).is_err());
        assert_eq!(run("function transform() {}", json!(null)).unwrap(), Value::Null);
    }

    #[test]
    fn caps_input_and_output() {
        let small = TransformLimits { output: 100, ..Default::default() };
        assert!(transform("function transform() { return 'x'.repeat(1000); }", &json!(null), &small).unwrap_err().contains("more than"));
        let tiny_in = TransformLimits { input: 10, ..Default::default() };
        assert!(transform("function transform(i) { return i; }", &json!("a long input string"), &tiny_in).unwrap_err().contains("input"));
    }
}
