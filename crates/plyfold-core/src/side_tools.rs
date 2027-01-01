//! A side chat answers from the conversation it was forked from and nothing else: it reads no files and runs no
//! commands. Asking is not enough for that, as agents read (and some run commands) without asking, so the tools are
//! taken away where the agent has a setting for it, and every request that still comes is declined (see permissions)

use serde_json::{Map, Value, json};

/// Marks the block that tells a side chat's agent so, which the transcript leaves out
pub(crate) const SIDE_CHAT_TAG: &str = "plyfold-side-chat";

/// Goes ahead of each question, so it also holds for agents whose tools cannot be taken away. It says what is the
/// case now: the conversation before it may be full of tool calls
pub(crate) fn side_chat_note() -> String {
    format!(
        "<{SIDE_CHAT_TAG}>\nThis is a side chat about the conversation above. Answer only from what is already in the conversation. \
         Do not call tools here: do not read files, search, browse or run commands, and do not carry on with the work. \
         If the conversation does not hold the answer, say so.\n</{SIDE_CHAT_TAG}>"
    )
}

/// `_meta` for a side chat's session. Claude Code's adapter passes `claudeCode.options` to the Claude Agent SDK: no
/// built-in tools, and no MCP servers from the person's or the project's settings. Other agents ignore it
pub(crate) fn side_chat_meta() -> Value {
    json!({ "claudeCode": { "options": { "tools": [], "disallowedTools": ["mcp__*"], "strictMcpConfig": true } } })
}

/// The variable whose JSON the agent merges over its own config, and what in it takes the tools away
fn off_switches(agent: &str) -> Option<(&'static str, Value)> {
    match agent {
        // apply_patch has no switch: Codex asks for it in its read-only mode, and is declined
        "codex" => Some((
            "CODEX_CONFIG",
            json!({
                "features": {
                    "shell_tool": false, "unified_exec": false, "view_image": false, "apps": false, "plugins": false,
                    "multi_agent": false, "tool_suggest": false, "goals": false, "image_generation": false,
                },
                "web_search": "disabled",
            }),
        )),
        "opencode" => Some(("OPENCODE_CONFIG_CONTENT", json!({ "permission": { "*": "deny" } }))),
        _ => None,
    }
}

/// Start the agent without its tools, keeping what else its profile sets in the same variable
pub(crate) fn take_tools_away(agent: &str, env: &mut Vec<(String, String)>) {
    let Some((var, switches)) = off_switches(agent) else { return };
    let set = env.iter().rev().find(|(k, _)| k == var).map(|(_, v)| v.clone()).or_else(|| std::env::var(var).ok());
    let mut config = set.and_then(|v| serde_json::from_str::<Map<String, Value>>(&v).ok()).unwrap_or_default();
    for (key, off) in switches.as_object().into_iter().flatten() {
        match (key.as_str(), config.get_mut(key).and_then(Value::as_object_mut), off.as_object()) {
            ("features", Some(own), Some(off)) => own.extend(off.clone()),
            _ => {
                config.insert(key.clone(), off.clone());
            }
        }
    }
    env.retain(|(k, _)| k != var);
    env.push((var.into(), Value::Object(config).to_string()));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tools_are_switched_off_beside_what_the_profile_sets() {
        let mut env = vec![
            ("A".to_string(), "1".to_string()),
            ("CODEX_CONFIG".into(), r#"{"model":"m","features":{"fast_mode":false,"shell_tool":true},"web_search":"live"}"#.into()),
        ];
        take_tools_away("codex", &mut env);
        assert_eq!(env.len(), 2);
        let config: Value = serde_json::from_str(&env[1].1).unwrap();
        assert_eq!((&config["model"], &config["web_search"]), (&json!("m"), &json!("disabled")));
        assert_eq!((&config["features"]["fast_mode"], &config["features"]["shell_tool"]), (&json!(false), &json!(false)));

        // A rule the profile has for one tool does not let it back in
        let mut env = vec![("OPENCODE_CONFIG_CONTENT".to_string(), r#"{"model":"m","permission":{"read":"allow"}}"#.to_string())];
        take_tools_away("opencode", &mut env);
        let config: Value = serde_json::from_str(&env[0].1).unwrap();
        assert_eq!(config, json!({ "model": "m", "permission": { "*": "deny" } }));

        let mut env = Vec::new();
        take_tools_away("claude", &mut env);
        assert!(env.is_empty());
    }
}
