//! What the program's calls take, checked. A real run and the dry run share these checks

use std::collections::HashMap;

use plyfold_store::{WorkflowGovernance, WorkflowOption, WorkflowQuestion};
use serde::Deserialize;
use serde_json::{Value, json};

use super::{MAX_TITLE, clip};
use crate::delegate::title_of;

/// What `plyfold.agent` takes
#[derive(Debug, Clone, Deserialize)]
pub(super) struct AgentRequest {
    pub(super) prompt: String,
    #[serde(default)]
    pub(super) profile: Option<String>,
    #[serde(default)]
    pub(super) title: Option<String>,
    #[serde(default)]
    pub(super) model: Option<String>,
    #[serde(default)]
    pub(super) effort: Option<String>,
    /// "worktree" (the default), "shared" or "none"
    #[serde(default)]
    pub(super) workspace: Option<String>,
    /// A session of this workflow whose work (committed or not) the new worktree starts from
    #[serde(default)]
    pub(super) from: Option<String>,
    /// A JSON Schema (a small subset, see `plyfold_workflow::schema`) the answer ends with a value of
    #[serde(default)]
    pub(super) schema: Option<Value>,
    /// Times a failed turn is followed by a prompt to continue (0 to MAX_RETRIES)
    #[serde(default)]
    pub(super) retries: Option<u32>,
    /// How long its turns may take in all before they are stopped
    #[serde(default)]
    pub(super) timeout_minutes: Option<f64>,
}

/// The third argument of `plyfold.reply`
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplyOptions {
    #[serde(default)]
    schema: Option<Value>,
}

/// Retries a `plyfold.agent` call may ask for
const MAX_RETRIES: u32 = 3;
/// The longest `timeout_minutes` (the workflow's own run time)
const MAX_TIMEOUT_MINUTES: f64 = 240.0;

/// Where a workflow's session works
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Workspace {
    /// A worktree of its own, from the current commit or from another session's work
    Worktree,
    /// The asking session's folder, read only
    Shared,
    /// An empty folder of its own, for work that needs no files
    None,
}

/// What one shared value adds to the state as JSON: the quoted key, a colon, the value and a comma
pub(super) fn entry_size(key: &str, value: &Value) -> usize {
    key.len() + 4 + serde_json::to_string(value).map_or(0, |v| v.len())
}

/// How much the shared state may hold
const MAX_STATE_KEYS: usize = 100;
const MAX_STATE_KEY: usize = 100;
const MAX_STATE_BYTES: usize = 256 * 1024;

/// Choices a question may offer, and how long its parts may be
const MAX_OPTIONS: usize = 10;
const MAX_QUESTION: usize = 2000;
const MAX_LABEL: usize = 200;
const MAX_WRITTEN: usize = 4000;

/// What `plyfold.ask` was given, checked: `{ question, options?, multiple?, other? }`, each option a label or
/// `{ label, description? }`
pub(super) fn question_of(request: Value) -> Result<WorkflowQuestion, String> {
    let question = request["question"].as_str().map(str::trim).unwrap_or_default();
    if question.is_empty() || question.len() > MAX_QUESTION {
        return Err(format!("plyfold.ask needs a question of 1 to {MAX_QUESTION} bytes."));
    }
    let raw = match &request["options"] {
        Value::Null => Vec::new(),
        Value::Array(items) => items.clone(),
        _ => return Err("options must be a list of labels or { label, description } objects.".into()),
    };
    if raw.len() > MAX_OPTIONS {
        return Err(format!("plyfold.ask offers at most {MAX_OPTIONS} options."));
    }
    let mut options: Vec<WorkflowOption> = Vec::new();
    for item in raw {
        let (label, description) = match &item {
            Value::String(label) => (label.trim().to_string(), None),
            Value::Object(o) => (
                o.get("label").and_then(Value::as_str).unwrap_or_default().trim().to_string(),
                o.get("description").and_then(Value::as_str).map(|d| clip(d.trim(), MAX_QUESTION)).filter(|d| !d.is_empty()),
            ),
            _ => return Err("Each option is a label or a { label, description } object.".into()),
        };
        if label.is_empty() || label.len() > MAX_LABEL {
            return Err(format!("Each option needs a label of 1 to {MAX_LABEL} bytes."));
        }
        if options.iter().any(|o| o.label == label) {
            return Err(format!("The option {label} is given twice."));
        }
        options.push(WorkflowOption { label, description });
    }
    let multiple = request["multiple"].as_bool().unwrap_or(false) && !options.is_empty();
    // With no choices, the answer is written
    let other = request["other"].as_bool().unwrap_or(false) || options.is_empty();
    Ok(WorkflowQuestion { question: question.to_string(), options, multiple, other })
}

/// The person's answer, checked against the question: a string, or a list of strings when several may be picked
pub(super) fn checked_answer(question: &WorkflowQuestion, answer: Value) -> Result<Value, String> {
    let allowed = |s: &str| -> Result<String, String> {
        let s = s.trim();
        if question.options.iter().any(|o| o.label == s) {
            return Ok(s.to_string());
        }
        if question.other && !s.is_empty() && s.len() <= MAX_WRITTEN {
            return Ok(s.to_string());
        }
        Err("The answer is not one of the choices.".into())
    };
    match answer {
        // Several may be picked: the program always gets a list
        Value::String(s) if question.multiple => Ok(json!([allowed(&s)?])),
        Value::String(s) => Ok(Value::String(allowed(&s)?)),
        Value::Array(items) if question.multiple => {
            let picked = items
                .iter()
                .map(|i| i.as_str().ok_or_else(|| "The answer is a list of labels.".to_string()).and_then(allowed))
                .collect::<Result<Vec<_>, _>>()?;
            if picked.is_empty() {
                return Err("Pick at least one choice.".into());
            }
            Ok(json!(picked))
        }
        _ => Err("The answer is a label, or a list of labels when several may be picked.".into()),
    }
}

pub(super) const NO_SESSIONS: &str = "This script never calls plyfold.agent, so it would start no session. Do not run a workflow to inspect the API: the run_workflow description is all of it. plyfold.agent({ prompt, profile?, title?, model?, effort?, workspace?: 'worktree' | 'shared' | 'none', from?: session, schema?, retries?: 0 to 3, timeout_minutes? }) resolves to { session, title, profile, status, text, branch, changes, error }, and data with a schema; plyfold.reply(session, prompt, { schema? }) sends a follow-up; plyfold.ask(question or { question, options?, multiple?, other? }) asks the person and resolves to their answer; plyfold.phase(text) and plyfold.log(...values) show progress; inputs is the inputs argument; the return value is the result.";

pub(super) fn no_profile(profile: &str) -> String {
    format!("There is no profile named {profile}. Call list_profiles for the names.")
}

/// A `plyfold.agent` call, checked: where the session works, its profile and title
pub(super) struct AgentCall {
    pub(super) req: AgentRequest,
    pub(super) workspace: Workspace,
    pub(super) profile: String,
    pub(super) title: String,
}

/// The checks on a `plyfold.agent` call that need nothing started, shared by the real run and the dry run. `started`
/// are the sessions the workflow started so far
pub(super) fn agent_call(
    request: Value,
    started: &[String],
    default_profile: Option<String>,
    governance: &WorkflowGovernance,
    asking_profile: &str,
    known: &dyn Fn(&str) -> bool,
) -> Result<AgentCall, String> {
    let req: AgentRequest = serde_json::from_value(request).map_err(|e| format!("Invalid plyfold.agent arguments: {e}"))?;
    if let Some(schema) = &req.schema {
        plyfold_workflow::schema::check_schema(schema).map_err(|e| format!("plyfold.agent: {e}"))?;
    }
    if req.retries.is_some_and(|r| r > MAX_RETRIES) {
        return Err(format!("plyfold.agent: retries is 0 to {MAX_RETRIES}."));
    }
    if req.timeout_minutes.is_some_and(|t| !(t > 0.0 && t <= MAX_TIMEOUT_MINUTES)) {
        return Err(format!("plyfold.agent: timeout_minutes is more than 0 and at most {MAX_TIMEOUT_MINUTES}."));
    }
    // An empty prompt is refused as such, before the schema's instruction is added
    crate::prompt_file::check_prompt(&req.prompt)?;
    // A long prompt is handed over as a file when it is sent (see prompt_file); only one over the cap is refused
    crate::prompt_file::check_prompt(&prompt_with_schema(&req.prompt, req.schema.as_ref()))?;
    let workspace = match req.workspace.as_deref().unwrap_or("worktree") {
        "worktree" => Workspace::Worktree,
        "shared" => Workspace::Shared,
        "none" => Workspace::None,
        other => return Err(format!("workspace is \"worktree\", \"shared\" or \"none\", not \"{other}\".")),
    };
    if req.from.is_some() && workspace != Workspace::Worktree {
        return Err("from only works with a worktree of its own.".into());
    }
    if let Some(from) = &req.from
        && !started.contains(from)
    {
        return Err("from takes a session this workflow started.".into());
    }
    let profile = req.profile.clone().or(default_profile).unwrap_or_else(|| governance.profiles.first().cloned().unwrap_or_else(|| asking_profile.to_string()));
    if !known(&profile) {
        return Err(no_profile(&profile));
    }
    if !governance.profiles.is_empty() && !governance.profiles.contains(&profile) {
        return Err(format!("This workflow may only use the profiles {}.", governance.profiles.join(", ")));
    }
    let title = req.title.clone().filter(|t| !t.trim().is_empty()).map(|t| t.chars().take(MAX_TITLE).collect()).unwrap_or_else(|| title_of(&req.prompt));
    Ok(AgentCall { req, workspace, profile, title })
}

/// The checks on a `plyfold.reply` call; the schema it asks for, if any
pub(super) fn reply_call(started: &[String], session: &str, prompt: &str, options: Value) -> Result<Option<Value>, String> {
    if !started.iter().any(|s| s == session) {
        return Err("plyfold.reply only takes a session this workflow started.".into());
    }
    let options: ReplyOptions = match options {
        Value::Null => ReplyOptions::default(),
        options => serde_json::from_value(options).map_err(|e| format!("Invalid plyfold.reply options (it takes {{ schema }}): {e}"))?,
    };
    if let Some(schema) = &options.schema {
        plyfold_workflow::schema::check_schema(schema).map_err(|e| format!("plyfold.reply: {e}"))?;
    }
    crate::prompt_file::check_prompt(prompt)?;
    crate::prompt_file::check_prompt(&prompt_with_schema(prompt, options.schema.as_ref()))?;
    Ok(options.schema)
}

/// A prompt with the instruction to end the answer with a value of `schema`, when there is one
pub(super) fn prompt_with_schema(prompt: &str, schema: Option<&Value>) -> String {
    match schema {
        Some(schema) => format!("{prompt}{}", plyfold_workflow::schema::instruction(schema)),
        None => prompt.to_string(),
    }
}

/// The checks on a `plyfold.run` call: the command as declared, and the session it runs in (none: the asking one's)
pub(super) fn run_call(request: &Value, declared: &[String], started: &[String]) -> Result<(String, Option<String>), String> {
    let command = request["command"].as_str().unwrap_or_default().trim().to_string();
    if !declared.contains(&command) {
        let list = if declared.is_empty() { "none were declared".to_string() } else { declared.join(", ") };
        return Err(format!("\"{command}\" is not one of the workflow's commands ({list}). Declare it in run_workflow's commands."));
    }
    match request["session"].as_str() {
        Some(s) if started.iter().any(|o| o == s) => Ok((command, Some(s.to_string()))),
        Some(_) => Err("plyfold.run takes a session this workflow started.".into()),
        None => Ok((command, None)),
    }
}

/// A `plyfold.state` call, checked
pub(super) enum StateCall {
    Get(Option<String>),
    Set(String, Value),
}

pub(super) fn state_call(request: &Value) -> Result<StateCall, String> {
    let key = match &request["key"] {
        Value::Null => None,
        Value::String(k) if !k.is_empty() && k.chars().count() <= MAX_STATE_KEY => Some(k.clone()),
        _ => return Err(format!("A key is a string of 1 to {MAX_STATE_KEY} characters.")),
    };
    match request["op"].as_str() {
        Some("get") => Ok(StateCall::Get(key)),
        Some("set") => Ok(StateCall::Set(key.ok_or("Setting a value needs a key.")?, request.get("value").cloned().unwrap_or(Value::Null))),
        _ => Err("The op is get or set.".into()),
    }
}

pub(super) fn read_state(state: &serde_json::Map<String, Value>, key: Option<String>) -> Value {
    match key {
        Some(key) => state.get(&key).cloned().unwrap_or(Value::Null),
        None => Value::Object(state.clone()),
    }
}

/// The sizes of the shared values once `key` is set to `value` (null removes it), if that stays within the limits
pub(super) fn resized(sizes: &HashMap<String, usize>, key: &str, value: &Value) -> Result<HashMap<String, usize>, String> {
    let mut next = sizes.clone();
    if value.is_null() {
        next.remove(key);
    } else {
        next.insert(key.to_string(), entry_size(key, value));
    }
    if next.len() > MAX_STATE_KEYS {
        return Err(format!("The shared state holds at most {MAX_STATE_KEYS} keys."));
    }
    if 2 + next.values().sum::<usize>() > MAX_STATE_BYTES {
        return Err(format!("The shared state holds at most {} KB.", MAX_STATE_BYTES / 1024));
    }
    Ok(next)
}

/// Whether a script calls plyfold.agent (directly or after taking it out of plyfold)
pub(super) fn starts_sessions(script: &str) -> bool {
    let bytes = script.as_bytes();
    script.match_indices("agent").any(|(i, _)| {
        let before = script[..i].chars().next_back();
        if before.is_some_and(|c| c.is_alphanumeric() || c == '_' || c == '$') {
            return false;
        }
        let rest = script[i + 5..].trim_start();
        let after = bytes.get(i + 5).copied();
        !after.is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'$') && rest.starts_with('(')
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_script_must_call_agent() {
        assert!(starts_sessions("const r = await plyfold.agent({ prompt: 'x' }); return r;"));
        assert!(starts_sessions("const { agent } = plyfold; await Promise.all(xs.map((x) => agent ({ prompt: x })));"));
        assert!(!starts_sessions("return { keys: Object.keys(plyfold) };"));
        assert!(!starts_sessions("return { src: String(plyfold.agent), arity: plyfold.agent.length };"));
        assert!(!starts_sessions("return reagent(1);"));
        assert!(!starts_sessions("return agents(1);"));
    }
}
