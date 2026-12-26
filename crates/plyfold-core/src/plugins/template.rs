//! A command's prompt template and its variables

use std::path::Path;

use serde_json::Value;

use super::PluginInfo;
use super::folder::read_inside;

pub(super) const MAX_PROMPT: u64 = 64 * 1024;
const VARIABLES: [&str; 4] = ["args", "cwd", "branch", "profile"];

/// Only `{{args}}`, `{{cwd}}`, `{{branch}}` and `{{profile}}`; anything else in braces is an error
pub(super) fn check_template(text: &str) -> Result<(), String> {
    let mut rest = text;
    while let Some(start) = rest.find("{{") {
        let after = &rest[start + 2..];
        let end = after.find("}}").ok_or("a {{ is not closed")?;
        let name = after[..end].trim();
        if !VARIABLES.contains(&name) {
            return Err(format!("unknown variable {{{{{name}}}}} (use args, cwd, branch or profile)"));
        }
        rest = &after[end + 2..];
    }
    Ok(())
}

/// What a session gives a template
pub struct TemplateValues<'a> {
    pub args: &'a str,
    pub cwd: &'a str,
    pub branch: &'a str,
    pub profile: &'a str,
}

/// The template with its variables filled in. Values are inserted once; braces inside them are left as they are
pub fn expand(template: &str, v: &TemplateValues) -> String {
    let mut out = String::with_capacity(template.len() + v.args.len());
    let mut rest = template;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        let Some(end) = after.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        out.push_str(match after[..end].trim() {
            "args" => v.args,
            "cwd" => v.cwd,
            "branch" => v.branch,
            "profile" => v.profile,
            _ => "",
        });
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

/// The prompt template of a loaded plugin's command
pub fn command_template(plugin: &PluginInfo, command: &str) -> Result<String, String> {
    let dir = Path::new(&plugin.dir);
    let raw: Value = serde_json::from_slice(&std::fs::read(dir.join("plugin.json")).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let rel = raw["commands"]
        .as_array()
        .and_then(|cs| cs.iter().find(|c| c["name"] == command))
        .and_then(|c| c["prompt"].as_str())
        .ok_or_else(|| format!("{command} is not a command of {}", plugin.id))?;
    read_inside(dir, rel, MAX_PROMPT)
}
