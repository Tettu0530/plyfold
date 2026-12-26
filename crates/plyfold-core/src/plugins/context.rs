//! Reading an agent's context breakdown

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{PluginInfo, PluginState};

/// How a plugin reads an agent's context breakdown (schema 6): Plyfold sends `command` to the agent in a turn kept out
/// of the transcript, and the transform turns the agent's answer into rows
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ContextSpec {
    /// The agents it reads, as profiles name them ("claude", "codex")
    pub agents: Vec<String>,
    /// What Plyfold sends, such as `/context`
    pub command: String,
    /// Path of the transform in the plugin folder
    pub transform: String,
}

/// What fills an agent's context window, as a context transform read it
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextBreakdown {
    pub rows: Vec<ContextRow>,
    /// Tokens in use and the window's size, when the agent's answer gave them
    pub used: Option<u64>,
    pub size: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ContextRow {
    /// A known kind of content ("system_prompt", "messages", ...), which the window names in its own language
    pub id: Option<String>,
    /// The agent's own name for the row, shown when the id is unknown
    pub name: String,
    /// `used`, `free` or `buffer`
    pub kind: String,
    pub tokens: u64,
}

/// The first loaded plugin that reads this agent's context breakdown, with the plugin's folder
pub fn context_for(plugins: &[PluginInfo], agent: &str) -> Option<(PathBuf, ContextSpec)> {
    plugins
        .iter()
        .filter(|p| p.state == PluginState::Loaded)
        .find_map(|p| p.context.iter().find(|c| c.agents.iter().any(|a| a == agent)).map(|c| (PathBuf::from(&p.dir), c.clone())))
}

/// What a context transform returned: `{ used?, size?, rows: [{ id?, name, kind, tokens }] }`
pub fn context_from_transform(v: &Value) -> Result<ContextBreakdown, String> {
    let Some(list) = v.get("rows").and_then(Value::as_array) else {
        return Err("the context transform must return { rows: [...] }".into());
    };
    let text = |x: Option<&Value>, max: usize| x.and_then(Value::as_str).map(|s| s.trim().chars().take(max).collect::<String>()).filter(|s| !s.is_empty());
    let rows: Vec<ContextRow> = list
        .iter()
        .filter_map(|r| {
            let kind = text(r.get("kind"), 16).unwrap_or_else(|| "used".into());
            if !matches!(kind.as_str(), "used" | "free" | "buffer") {
                return None;
            }
            Some(ContextRow {
                id: text(r.get("id"), 40).filter(|id| id.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')),
                name: text(r.get("name"), 80)?,
                kind,
                tokens: r.get("tokens").and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0)? as u64,
            })
        })
        .take(32)
        .collect();
    if rows.is_empty() {
        return Err("the context transform returned no rows".into());
    }
    let number = |k: &str| v.get(k).and_then(Value::as_f64).filter(|n| n.is_finite() && *n >= 0.0).map(|n| n as u64);
    Ok(ContextBreakdown { rows, used: number("used"), size: number("size") })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::tests::{plugin, tmp};
    use crate::plugins::{Approvals, Scope, load, run_transform, scan};
    use std::path::Path;

    #[tokio::test]
    async fn the_claude_context_example_reads_the_context_command() {
        let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/plugins");
        let found = scan(&examples, Scope::User, None, &Approvals::default());
        assert!(context_for(&found, "codex").is_none());
        let (dir, spec) = context_for(&found, "claude").unwrap();
        assert_eq!(spec.command, "/context");
        // Claude Code's answer, as claude-agent-acp 0.117 sends it (the tool list cut short)
        let output = "## Context Usage\n\n**Model:** claude-opus-5-5  \n**Tokens:** 45k / 400k (11%)\n\n### Estimated usage by category\n\n| Category | Tokens | Percentage |\n|----------|--------|------------|\n| System prompt | 2.7k | 0.7% |\n| System tools | 8.8k | 2.2% |\n| MCP tools | 724 | 0.2% |\n| MCP server instructions | 5.4k | 1.4% |\n| MCP tools (deferred) | 542.5k | 135.6% |\n| System tools (deferred) | 20.6k | 5.2% |\n| Skills | 10k | 2.5% |\n| Messages | 17.4k | 4.3% |\n| Free space | 322k | 80.5% |\n| Autocompact buffer | 33k | 8.3% |\n\n### MCP Tools\n\n| Tool | Server | Tokens |\n|------|--------|--------|\n| mcp__docs__read | docs | 311 |\n";
        let out = run_transform(&dir, &spec.transform, serde_json::json!({ "command": "/context", "output": output })).await.unwrap();
        let breakdown = context_from_transform(&out).unwrap();
        let rows: Vec<(Option<&str>, &str, u64)> = breakdown.rows.iter().map(|r| (r.id.as_deref(), r.kind.as_str(), r.tokens)).collect();
        assert_eq!(
            rows,
            vec![
                (Some("system_prompt"), "used", 2700),
                (Some("system_tools"), "used", 8800),
                (Some("mcp_tools"), "used", 724),
                (Some("mcp_instructions"), "used", 5400),
                (Some("skills"), "used", 10000),
                (Some("messages"), "used", 17400),
                (Some("free_space"), "free", 322_000),
                (Some("autocompact_buffer"), "buffer", 33000),
            ]
        );
        assert_eq!((breakdown.used, breakdown.size), (Some(45000), Some(400_000)));
        // Rows of another kind are left out, and no rows at all is an error
        let odd =
            context_from_transform(&serde_json::json!({ "rows": [{ "name": "Tools", "kind": "deferred", "tokens": 5 }, { "name": "Chat", "tokens": 7 }] }))
                .unwrap();
        assert_eq!(odd.rows.iter().map(|r| (r.name.as_str(), r.kind.as_str())).collect::<Vec<_>>(), [("Chat", "used")]);
        assert!(context_from_transform(&serde_json::json!({ "rows": [] })).is_err());
        assert!(context_from_transform(&serde_json::json!([1])).is_err());

        // context came with schema 6
        let root = tmp("context-schema");
        let mut manifest: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("plugin.json")).unwrap()).unwrap();
        manifest["schema"] = 5.into();
        let old = plugin(&root, "claude-context", manifest, &[("context.js", "function transform(i) { return { rows: [] }; }")]);
        assert!(matches!(load(&old, Scope::User, None, &Approvals::default()).state, PluginState::Invalid(ref e) if e.contains("schema 6")));
    }
}
