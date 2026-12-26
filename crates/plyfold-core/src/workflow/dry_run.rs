//! The check of a script before the person is asked to allow it

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use plyfold_store::WorkflowGovernance;
use plyfold_workflow::{Host, Limits, Progress};
use serde_json::{Value, json};

use super::calls::{StateCall, agent_call, question_of, read_state, reply_call, resized, run_call, state_call};
use super::host::Answer;

/// Check a script before the person is asked to allow it: compile it and run it against [`DryRunHost`] (see
/// `plyfold_workflow::dry_run`). The error says what went wrong, with the line when known
pub(super) async fn dry_run(script: &str, inputs: Value, host: DryRunHost) -> Result<(), String> {
    let script = script.to_string();
    // QuickJS is not Send: like a real run, the check gets a thread and a runtime of its own
    tokio::task::spawn_blocking(move || {
        let rt = tokio::runtime::Builder::new_current_thread().enable_time().build().map_err(|e| e.to_string())?;
        rt.block_on(plyfold_workflow::dry_run(&script, inputs, Arc::new(host), Limits::default()))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// The stub a dry run calls instead of the engine: it starts nothing and answers at once, with the same checks on
/// each call as the real one and results of the same shape
pub(super) struct DryRunHost {
    known: Arc<dyn Fn(&str) -> bool + Send + Sync>,
    asking_profile: String,
    default_profile: Option<String>,
    governance: WorkflowGovernance,
    made: Mutex<DryRun>,
}

/// What a dry run made so far: its pretend sessions (id, title, profile) and the shared values
#[derive(Default)]
struct DryRun {
    sessions: Vec<(String, String, String)>,
    state: serde_json::Map<String, Value>,
    sizes: HashMap<String, usize>,
}

impl DryRunHost {
    pub(super) fn new(
        known: Arc<dyn Fn(&str) -> bool + Send + Sync>,
        asking_profile: &str,
        default_profile: Option<String>,
        governance: WorkflowGovernance,
    ) -> Self {
        Self { known, asking_profile: asking_profile.to_string(), default_profile, governance, made: Mutex::default() }
    }

    fn started(&self) -> Vec<String> {
        self.made.lock().unwrap().sessions.iter().map(|(id, _, _)| id.clone()).collect()
    }

    /// What `plyfold.agent` and `plyfold.reply` resolve to, as the real `child_value` shapes it
    fn session_value(id: &str, title: &str, profile: &str) -> Value {
        json!({
            "session": id,
            "title": title,
            "profile": profile,
            "status": "done",
            "text": "",
            "branch": format!("plyfold/{id}"),
            "changes": { "files": 0, "added": 0, "removed": 0 },
            "error": null,
            "notes": [],
        })
    }

    fn agent_now(&self, request: Value) -> Result<Value, String> {
        let call = agent_call(request, &self.started(), self.default_profile.clone(), &self.governance, &self.asking_profile, &*self.known)?;
        let mut made = self.made.lock().unwrap();
        let id = format!("dry-run-{}", made.sessions.len() + 1);
        made.sessions.push((id.clone(), call.title.clone(), call.profile.clone()));
        Ok(Self::typed(Self::session_value(&id, &call.title, &call.profile), call.req.schema.as_ref()))
    }

    fn reply_now(&self, session: &str, prompt: &str, options: Value) -> Result<Value, String> {
        let schema = reply_call(&self.started(), session, prompt, options)?;
        let made = self.made.lock().unwrap();
        let (id, title, profile) = made.sessions.iter().find(|(id, _, _)| id == session).cloned().unwrap_or_default();
        Ok(Self::typed(Self::session_value(&id, &title, &profile), schema.as_ref()))
    }

    /// With a schema, `data` holds a value that matches it, so a script that reads into it runs on
    fn typed(mut value: Value, schema: Option<&Value>) -> Value {
        if let Some(schema) = schema {
            value["data"] = plyfold_workflow::schema::sample(schema);
        }
        value
    }

    fn state_now(&self, request: &Value) -> Result<Value, String> {
        let mut made = self.made.lock().unwrap();
        match state_call(request)? {
            StateCall::Get(key) => Ok(read_state(&made.state, key)),
            StateCall::Set(key, value) => {
                made.sizes = resized(&made.sizes, &key, &value)?;
                if value.is_null() {
                    made.state.remove(&key);
                } else {
                    made.state.insert(key, value);
                }
                Ok(Value::Null)
            }
        }
    }
}

impl Host for DryRunHost {
    fn agent(&self, request: Value) -> Answer {
        let answer = self.agent_now(request);
        Box::pin(async move { answer })
    }

    fn reply(&self, session: String, prompt: String, options: Value) -> Answer {
        let answer = self.reply_now(&session, &prompt, options);
        Box::pin(async move { answer })
    }

    fn ask(&self, question: Value) -> Answer {
        // The first choice, as the person might pick it
        let answer = question_of(question).map(|q| match q.options.first() {
            None => Value::String(String::new()),
            Some(first) if q.multiple => json!([first.label]),
            Some(first) => Value::String(first.label.clone()),
        });
        Box::pin(async move { answer })
    }

    fn state(&self, request: Value) -> Answer {
        let answer = self.state_now(&request);
        Box::pin(async move { answer })
    }

    fn run(&self, request: Value) -> Answer {
        let answer = run_call(&request, &self.governance.commands, &self.started())
            .map(|(command, _)| json!({ "command": command, "status": "passed", "exit_code": 0, "output": "", "truncated": false, "duration_ms": 0 }));
        Box::pin(async move { answer })
    }

    fn progress(&self, _: Progress) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Engine;
    use crate::workflow::{MAX_SESSIONS, WorkflowRequest};
    use plyfold_store::{Access, WorkflowStatus};
    use std::time::{Duration, Instant};

    fn stub(profiles: &[&str], commands: &[&str]) -> DryRunHost {
        let governance = WorkflowGovernance {
            access: Access::default(),
            profiles: profiles.iter().map(|p| p.to_string()).collect(),
            max_sessions: MAX_SESSIONS as u32,
            budget_tokens: None,
            commands: commands.iter().map(|c| c.to_string()).collect(),
        };
        DryRunHost::new(Arc::new(|p: &str| ["claude", "codex"].contains(&p)), "claude", None, governance)
    }

    async fn check(script: &str, host: DryRunHost) -> Result<(), String> {
        dry_run(script, json!({ "files": ["a.rs", "b.rs"] }), host).await
    }

    #[tokio::test]
    async fn a_valid_script_passes() {
        let script = r#"
            plyfold.phase("Fan out");
            const results = await Promise.all(inputs.files.map((f) => plyfold.agent({ prompt: `Test ${f}`, profile: "codex" })));
            const fixed = await plyfold.reply(results[0].session, "Fix it");
            const next = await plyfold.agent({ prompt: "Go on", from: fixed.session });
            const picked = await plyfold.ask({ question: "Which?", options: ["a", "b"] });
            await plyfold.state.set("done", results.map((r) => r.branch));
            const check = await plyfold.run("npm test", { session: next.session });
            plyfold.log(picked, check.status, results[0].changes.files);
            return { status: results.map((r) => r.status), text: next.text };
        "#;
        assert_eq!(check(script, stub(&[], &["npm test"])).await, Ok(()));
    }

    #[tokio::test]
    async fn the_stub_results_have_the_real_shape() {
        let host = stub(&[], &["npm test"]);
        let agent = host.agent_now(json!({ "prompt": "Add tests", "title": "Tests" })).unwrap();
        assert_eq!(
            agent,
            json!({ "session": "dry-run-1", "title": "Tests", "profile": "claude", "status": "done", "text": "", "branch": "plyfold/dry-run-1",
                    "changes": { "files": 0, "added": 0, "removed": 0 }, "error": null, "notes": [] })
        );
        assert_eq!(host.agent_now(json!({ "prompt": "More" })).unwrap()["session"], "dry-run-2");
        let run = host.run(json!({ "command": "npm test" })).await.unwrap();
        assert_eq!(run, json!({ "command": "npm test", "status": "passed", "exit_code": 0, "output": "", "truncated": false, "duration_ms": 0 }));
        assert_eq!(host.ask(json!({ "question": "Go?" })).await.unwrap(), json!(""));
        assert_eq!(host.ask(json!({ "question": "Which?", "options": ["x", "y"], "multiple": true })).await.unwrap(), json!(["x"]));
    }

    #[tokio::test]
    async fn a_syntax_error_fails_with_its_line() {
        let script = "const a = 1;\nconst b = (;\nawait plyfold.agent({ prompt: 'x' });";
        let error = check(script, stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("line 2, column"), "{error}");
    }

    #[tokio::test]
    async fn an_unknown_api_member_fails_with_its_line() {
        let script = "const r = await plyfold.agent({ prompt: 'x' });\nawait plyfold.agnet({ prompt: 'y' });";
        let error = check(script, stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("not a function") && error.contains("line 2"), "{error}");
        // A property read on undefined
        let error = check("const r = await plyfold.agent({ prompt: 'x' });\nreturn r.result.text;", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("cannot read property") && error.contains("line 2"), "{error}");
    }

    #[tokio::test]
    async fn an_undeclared_command_fails() {
        let script = "const s = await plyfold.agent({ prompt: 'x' });\nawait plyfold.run('npm run lint', { session: s.session });\nreturn 1;";
        let error = check(script, stub(&[], &["npm test"])).await.unwrap_err();
        assert!(error.contains("not one of the workflow's commands"), "{error}");
        // Refused as for real: a script that catches the refusal goes on
        let script = "await plyfold.agent({ prompt: 'x' });\ntry { await plyfold.run('npm run lint'); } catch (e) { return String(e); }";
        assert_eq!(check(script, stub(&[], &["npm test"])).await, Ok(()));
        // Declared exactly as written
        let script = "const s = await plyfold.agent({ prompt: 'x' });\nawait plyfold.run('npm run lint', { session: s.session });";
        assert_eq!(check(script, stub(&[], &["npm run lint"])).await, Ok(()));
    }

    #[tokio::test]
    async fn bad_agent_arguments_fail() {
        let unknown = check("await plyfold.agent({ prompt: 'x', profile: 'gemini' });", stub(&[], &[])).await.unwrap_err();
        assert!(unknown.contains("no profile named gemini"), "{unknown}");
        let outside = check("await plyfold.agent({ prompt: 'x', profile: 'codex' });", stub(&["claude"], &[])).await.unwrap_err();
        assert!(outside.contains("may only use the profiles claude"), "{outside}");
        let empty = check("await plyfold.agent({ prompt: '  ' });", stub(&[], &[])).await.unwrap_err();
        assert!(empty.contains("prompt is empty"), "{empty}");
        let workspace = check("await plyfold.agent({ prompt: 'x', workspace: 'tmp' });", stub(&[], &[])).await.unwrap_err();
        assert!(workspace.contains("workspace is"), "{workspace}");
        let from = check("await plyfold.agent({ prompt: 'x', from: 's123' });", stub(&[], &[])).await.unwrap_err();
        assert!(from.contains("from takes a session"), "{from}");
    }

    #[tokio::test]
    async fn a_bad_schema_fails_the_check_with_its_place() {
        let error =
            check("await plyfold.agent({ prompt: 'x', schema: { type: 'object', properties: { n: { type: 'int' } } } });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("plyfold.agent: schema.properties.n.type") && error.contains("not one of"), "{error}");
        let error = check("await plyfold.agent({ prompt: 'x', schema: { type: 'string', pattern: '^a' } });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("\"pattern\" is not supported"), "{error}");
        let error =
            check("const r = await plyfold.agent({ prompt: 'x' });\nawait plyfold.reply(r.session, 'y', { schema: { required: 'a' } });", stub(&[], &[]))
                .await
                .unwrap_err();
        assert!(error.contains("plyfold.reply: schema.required"), "{error}");
        let error =
            check("const r = await plyfold.agent({ prompt: 'x' });\nawait plyfold.reply(r.session, 'y', { retries: 2 });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("plyfold.reply options"), "{error}");
    }

    #[tokio::test]
    async fn retries_and_timeout_are_checked() {
        let error = check("await plyfold.agent({ prompt: 'x', retries: 4 });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("retries is 0 to 3"), "{error}");
        let error = check("await plyfold.agent({ prompt: 'x', retries: -1 });", stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("Invalid plyfold.agent arguments"), "{error}");
        for bad in ["0", "-5", "241"] {
            let error = check(&format!("await plyfold.agent({{ prompt: 'x', timeout_minutes: {bad} }});"), stub(&[], &[])).await.unwrap_err();
            assert!(error.contains("timeout_minutes is more than 0"), "{bad}: {error}");
        }
        assert_eq!(check("await plyfold.agent({ prompt: 'x', retries: 3, timeout_minutes: 0.5 });", stub(&[], &[])).await, Ok(()));
    }

    #[tokio::test]
    async fn a_typed_call_resolves_with_a_matching_sample_in_the_check() {
        // A script that reads into data runs on in the check
        let script = r#"
            const schema = { type: "object", required: ["files"], properties: { files: { type: "array", items: { type: "object", properties: { path: { type: "string" } } } } } };
            const survey = await plyfold.agent({ prompt: "List the files", schema });
            await Promise.all(survey.data.files.map((f) => plyfold.agent({ prompt: `Test ${f.path.toUpperCase()}` })));
            const again = await plyfold.reply(survey.session, "Count them", { schema: { type: "integer" } });
            return again.data + 1;
        "#;
        assert_eq!(check(script, stub(&[], &[])).await, Ok(()));
        let host = stub(&[], &[]);
        let typed = host.agent_now(json!({ "prompt": "x", "schema": { "enum": ["yes", "no"] } })).unwrap();
        assert_eq!(typed["data"], json!("yes"));
        assert!(host.agent_now(json!({ "prompt": "x" })).unwrap().get("data").is_none());
    }

    #[tokio::test]
    async fn long_prompts_pass_the_check_and_only_those_over_the_cap_fail() {
        use crate::prompt_file::{MAX_INLINE_PROMPT, MAX_PROMPT};
        // Built in the script, as a survey builds them from earlier answers
        let long = format!(
            "const r = await plyfold.agent({{ prompt: 'あ'.repeat({}) }});\nawait plyfold.reply(r.session, 'x'.repeat({}));",
            MAX_INLINE_PROMPT, MAX_PROMPT
        );
        assert_eq!(check(&long, stub(&[], &[])).await, Ok(()));
        let over = format!("await plyfold.agent({{ prompt: 'x'.repeat({}) }});", MAX_PROMPT + 1);
        let error = check(&over, stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("over the limit") && error.contains("summary"), "{error}");
        let over_reply = format!("const r = await plyfold.agent({{ prompt: 'x' }});\nawait plyfold.reply(r.session, 'x'.repeat({}));", MAX_PROMPT + 1);
        let error = check(&over_reply, stub(&[], &[])).await.unwrap_err();
        assert!(error.contains("over the limit"), "{error}");
    }

    #[tokio::test]
    async fn the_check_before_asking_writes_no_prompt_file() {
        let dir = std::env::temp_dir().join(format!("plyfold-dry-run-prompts-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let (state, repo) = (dir.join("state"), dir.join("repo"));
        std::fs::create_dir_all(&state).unwrap();
        std::fs::create_dir_all(&repo).unwrap();
        let engine = Engine::open(crate::EngineOptions {
            state_dir: state.clone(),
            data_dir: None,
            config: plyfold_profile::Config::from_toml("[agents.mock]\ncommand = \"mock\"\n").unwrap(),
            secrets: Arc::new(plyfold_profile::MemoryStore::default()),
            stall_after: Duration::from_secs(60),
        })
        .unwrap();
        let asking = engine
            .store()
            .create_session(plyfold_store::NewSession {
                title: "t".into(),
                profile: "mock".into(),
                agent: "mock".into(),
                repo_path: Some(repo.display().to_string()),
                worktree_path: None,
                branch: None,
                base_ref: None,
                side_of: None,
                chat: false,
                review: false,
                model: None,
                effort: None,
                delegate_of: None,
                base_branch: None,
            })
            .unwrap();
        let request = |script: String| WorkflowRequest {
            script,
            title: None,
            inputs: None,
            profile: None,
            concurrency: None,
            access: None,
            profiles: None,
            max_sessions: None,
            budget_tokens: None,
            commands: None,
        };
        let script = |size: usize, workspace: &str| format!("await plyfold.agent({{ prompt: 'x'.repeat({size}), workspace: '{workspace}' }});");

        let over = engine.request_workflow(&asking.id, request(script(crate::prompt_file::MAX_PROMPT + 1, "shared"))).await.unwrap_err();
        assert!(over.to_string().contains("over the limit"), "{over}");
        for workspace in ["worktree", "shared", "none"] {
            let size = crate::prompt_file::MAX_INLINE_PROMPT * 4;
            let record = engine.request_workflow(&asking.id, request(script(size, workspace))).await.unwrap();
            assert_eq!(record.status, WorkflowStatus::Pending);
            // Answered, so the next request is not refused as a second one waiting
            assert!(engine.store().transition_workflow(&record.id, WorkflowStatus::Pending, WorkflowStatus::Denied).unwrap());
        }
        assert!(!state.join("prompts").exists() && !state.join("superweave").exists(), "nothing under the state directory");
        assert!(!repo.join(".plyfold").exists(), "nothing in the person's folder");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn a_script_that_loops_until_a_check_passes_is_cut_and_passes() {
        // The stub's text never says DONE, so this would loop for ever
        let script = r#"
            let r = await plyfold.agent({ prompt: "Fix the tests" });
            while (!r.text.includes("DONE")) {
                await plyfold.run("npm test", { session: r.session });
                r = await plyfold.reply(r.session, "Not yet: go on");
            }
            return r.text;
        "#;
        let started = Instant::now();
        assert_eq!(check(script, stub(&[], &["npm test"])).await, Ok(()));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn a_script_that_throws_or_starts_nothing_fails() {
        let thrown = check("await plyfold.agent({ prompt: 'x' });\nthrow new Error('boom');", stub(&[], &[])).await.unwrap_err();
        assert!(thrown.contains("boom") && thrown.contains("line 2"), "{thrown}");
        // Calls agent only on a path the run never takes
        let none = check("if (inputs.files.length > 5) await plyfold.agent({ prompt: 'x' });\nreturn 0;", stub(&[], &[])).await.unwrap_err();
        assert!(none.contains("without calling plyfold.agent"), "{none}");
    }
}
