//! Local plugins: a folder with a `plugin.json` manifest that adds slash commands and model providers.
//!
//! Plugins are declarative. Nothing in a plugin runs: a command is a prompt template, and a provider is a set of
//! https URLs and the JSON fields to read from them. See docs/plugins.md.
//!
//! A plugin lives in the user's plugin folder (trusted) or in a repository's `.plyfold/plugins` (trusted only once
//! the person approves that exact content).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// The manifest schema this Plyfold understands
pub const SCHEMA: u32 = 1;
/// Files a plugin folder may hold, and their total size, so hashing and reading stay cheap
const MAX_FILES: usize = 200;
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const MAX_MANIFEST: u64 = 256 * 1024;
const MAX_PROMPT: u64 = 64 * 1024;
const VARIABLES: [&str; 4] = ["args", "cwd", "branch", "profile"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    User,
    Repo,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "kind", content = "reason")]
pub enum PluginState {
    Loaded,
    /// A user plugin with the same id is used instead
    Shadowed,
    /// A repository plugin whose content the person has not approved
    NeedsApproval,
    Invalid(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct PluginCommand {
    pub name: String,
    pub description: String,
    pub hint: Option<String>,
}

/// One plugin as found on disk
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PluginInfo {
    /// The folder name, and the manifest id once it is read
    pub id: String,
    pub name: String,
    pub version: Option<String>,
    pub description: Option<String>,
    pub scope: Scope,
    /// The repository, for a repository plugin
    pub repo: Option<String>,
    pub dir: String,
    pub state: PluginState,
    /// Hash of every file in the folder; what an approval is for
    pub hash: String,
    pub commands: Vec<PluginCommand>,
    pub providers: Vec<Provider>,
}

/// A model provider a plugin declares
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Provider {
    pub id: String,
    pub name: String,
    /// Path of an SVG icon inside the plugin folder
    #[serde(default)]
    pub icon: Option<String>,
    #[serde(default)]
    pub key: Option<KeyHint>,
    /// Base URL per API family: `anthropic` (Claude Code), `openai` (Codex and OpenCode)
    pub endpoints: BTreeMap<String, String>,
    #[serde(default)]
    pub models: Option<ModelsSpec>,
    #[serde(default)]
    pub usage: Option<UsageSpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct KeyHint {
    /// What a key starts with, shown as a placeholder
    #[serde(default)]
    pub prefix: Option<String>,
    /// Where to get a key
    #[serde(default)]
    pub url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ModelsSpec {
    pub url: String,
    /// JSON Pointer to the array of models
    pub list: String,
    /// JSON Pointer to a model's id, inside one entry
    pub id: String,
    #[serde(default)]
    pub name: Option<String>,
    /// JSON Pointer to the array of effort levels a model accepts
    #[serde(default)]
    pub efforts: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsageSpec {
    pub url: String,
    #[serde(default)]
    pub plan: Option<String>,
    pub windows: Vec<UsageWindowSpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsageWindowSpec {
    pub minutes: Option<u64>,
    pub used_percent: String,
    #[serde(default)]
    pub resets_at: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    schema: u32,
    id: String,
    name: String,
    #[serde(default)]
    version: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    permissions: Vec<String>,
    #[serde(default)]
    commands: Vec<CommandSpec>,
    #[serde(default)]
    providers: Vec<Provider>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CommandSpec {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    hint: Option<String>,
    prompt: String,
}

/// Approvals of repository plugins: (repository, plugin id, content hash)
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Approvals {
    #[serde(default)]
    pub approved: BTreeSet<(String, String, String)>,
}

impl Approvals {
    pub fn load(path: &Path) -> Self {
        std::fs::read(path).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    pub fn save(&self, path: &Path) -> std::io::Result<()> {
        let tmp = path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_vec_pretty(self).map_err(std::io::Error::other)?)?;
        std::fs::rename(tmp, path)
    }

    fn allows(&self, repo: &str, id: &str, hash: &str) -> bool {
        self.approved.contains(&(repo.to_string(), id.to_string(), hash.to_string()))
    }
}

/// The user's plugin folder
pub fn user_dir(state_dir: &Path) -> PathBuf {
    state_dir.join("plugins")
}

/// A repository's plugin folder
pub fn repo_dir(repo: &Path) -> PathBuf {
    repo.join(".plyfold").join("plugins")
}

/// Every plugin of the user and of these repositories, with its state
pub fn discover(state_dir: &Path, repos: &[String], approvals: &Approvals) -> Vec<PluginInfo> {
    let mut out = scan(&user_dir(state_dir), Scope::User, None, approvals);
    let user_ids: BTreeSet<String> = out.iter().filter(|p| p.state == PluginState::Loaded).map(|p| p.id.clone()).collect();
    let mut seen = BTreeSet::new();
    for repo in repos {
        if !seen.insert(repo.clone()) {
            continue;
        }
        for mut p in scan(&repo_dir(Path::new(repo)), Scope::Repo, Some(repo), approvals) {
            if user_ids.contains(&p.id) && !matches!(p.state, PluginState::Invalid(_)) {
                p.state = PluginState::Shadowed;
            }
            out.push(p);
        }
    }
    out
}

fn scan(dir: &Path, scope: Scope, repo: Option<&str>, approvals: &Approvals) -> Vec<PluginInfo> {
    let Ok(entries) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    dirs.iter().map(|d| load(d, scope, repo, approvals)).collect()
}

fn load(dir: &Path, scope: Scope, repo: Option<&str>, approvals: &Approvals) -> PluginInfo {
    let folder = dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut info = PluginInfo {
        id: folder.clone(),
        name: folder.clone(),
        version: None,
        description: None,
        scope,
        repo: repo.map(str::to_string),
        dir: dir.display().to_string(),
        state: PluginState::Loaded,
        hash: String::new(),
        commands: Vec::new(),
        providers: Vec::new(),
    };
    match read(dir, &folder) {
        Ok((manifest, hash)) => {
            info.id = manifest.id;
            info.name = manifest.name;
            info.version = manifest.version;
            info.description = manifest.description;
            info.hash = hash;
            info.commands = manifest.commands.into_iter().map(|c| PluginCommand { name: c.name, description: c.description, hint: c.hint }).collect();
            info.providers = manifest.providers;
            if let (Scope::Repo, Some(repo)) = (scope, repo)
                && !approvals.allows(repo, &info.id, &info.hash)
            {
                info.state = PluginState::NeedsApproval;
            }
        }
        Err(reason) => info.state = PluginState::Invalid(reason),
    }
    info
}

/// The manifest, checked, and the hash of the folder
fn read(dir: &Path, folder: &str) -> Result<(Manifest, String), String> {
    let manifest_path = dir.join("plugin.json");
    let meta = std::fs::symlink_metadata(&manifest_path).map_err(|_| "plugin.json is missing".to_string())?;
    if !meta.is_file() || meta.len() > MAX_MANIFEST {
        return Err("plugin.json is not a regular file of at most 256 KB".into());
    }
    let bytes = std::fs::read(&manifest_path).map_err(|e| e.to_string())?;
    // The schema first, so a newer plugin is refused for that reason rather than for fields this version lacks
    let raw: Value = serde_json::from_slice(&bytes).map_err(|e| format!("plugin.json: {e}"))?;
    let schema = raw.get("schema").and_then(Value::as_u64).ok_or("plugin.json has no schema number")?;
    if schema > u64::from(SCHEMA) {
        return Err(format!("schema {schema} needs a newer Plyfold (this one reads {SCHEMA})"));
    }
    let m: Manifest = serde_json::from_value(raw).map_err(|e| format!("plugin.json: {e}"))?;
    if m.schema != SCHEMA {
        return Err(format!("schema {} is not supported", m.schema));
    }
    if !valid_name(&m.id) {
        return Err(format!("id \"{}\": use lowercase letters, digits and hyphens", m.id));
    }
    if m.id != folder {
        return Err(format!("id \"{}\" differs from the folder name \"{folder}\"", m.id));
    }
    if m.name.trim().is_empty() || m.name.chars().count() > 80 {
        return Err("name must be 1 to 80 characters".into());
    }
    if !m.permissions.is_empty() {
        return Err("permissions must be empty in schema 1".into());
    }
    let mut names = BTreeSet::new();
    for c in &m.commands {
        if !valid_name(&c.name) {
            return Err(format!("command \"{}\": use lowercase letters, digits and hyphens", c.name));
        }
        if !names.insert(c.name.clone()) {
            return Err(format!("command \"{}\" is declared twice", c.name));
        }
        let text = read_inside(dir, &c.prompt, MAX_PROMPT).map_err(|e| format!("command \"{}\": {e}", c.name))?;
        check_template(&text).map_err(|e| format!("command \"{}\": {e}", c.name))?;
    }
    let mut provider_ids = BTreeSet::new();
    for p in &m.providers {
        check_provider(dir, p).map_err(|e| format!("provider \"{}\": {e}", p.id))?;
        if !provider_ids.insert(p.id.clone()) {
            return Err(format!("provider \"{}\" is declared twice", p.id));
        }
    }
    let hash = folder_hash(dir)?;
    Ok((m, hash))
}

fn check_provider(dir: &Path, p: &Provider) -> Result<(), String> {
    if !valid_name(&p.id) {
        return Err("id: use lowercase letters, digits and hyphens".into());
    }
    if p.name.trim().is_empty() || p.name.chars().count() > 80 {
        return Err("name must be 1 to 80 characters".into());
    }
    if p.endpoints.is_empty() {
        return Err("endpoints needs at least one of anthropic and openai".into());
    }
    for (family, url) in &p.endpoints {
        if !matches!(family.as_str(), "anthropic" | "openai") {
            return Err(format!("endpoints: unknown API family \"{family}\" (use anthropic or openai)"));
        }
        check_url(url)?;
    }
    if let Some(icon) = &p.icon {
        if !icon.ends_with(".svg") {
            return Err("icon must be an .svg file".into());
        }
        read_inside(dir, icon, 64 * 1024)?;
    }
    if let Some(url) = p.key.as_ref().and_then(|k| k.url.as_ref()) {
        check_url(url)?;
    }
    if let Some(m) = &p.models {
        check_url(&m.url)?;
        for ptr in [Some(&m.list), Some(&m.id), m.name.as_ref(), m.efforts.as_ref()].into_iter().flatten() {
            check_pointer(ptr)?;
        }
    }
    if let Some(u) = &p.usage {
        check_url(&u.url)?;
        if u.windows.is_empty() || u.windows.len() > 8 {
            return Err("usage.windows needs 1 to 8 windows".into());
        }
        for ptr in u.plan.iter().chain(u.windows.iter().flat_map(|w| std::iter::once(&w.used_percent).chain(w.resets_at.iter()))) {
            check_pointer(ptr)?;
        }
    }
    Ok(())
}

fn check_url(url: &str) -> Result<(), String> {
    let rest = url.strip_prefix("https://").ok_or_else(|| format!("{url}: only https URLs are allowed"))?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if host.is_empty() || host.contains('@') || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(format!("{url}: not a plain https URL"));
    }
    Ok(())
}

fn check_pointer(ptr: &str) -> Result<(), String> {
    if !ptr.is_empty() && !ptr.starts_with('/') {
        return Err(format!("\"{ptr}\" is not a JSON Pointer (it starts with /)"));
    }
    Ok(())
}

/// Lowercase letters, digits and hyphens, 1 to 64 characters, starting with a letter or digit
pub fn valid_name(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-') && s.as_bytes()[0] != b'-'
}

/// A file named by a relative path that stays inside the plugin folder (no `..`, absolute paths or symlinks out)
fn read_inside(dir: &Path, rel: &str, max: u64) -> Result<String, String> {
    let path = Path::new(rel);
    if rel.is_empty() || path.components().any(|c| !matches!(c, Component::Normal(_))) {
        return Err(format!("{rel}: use a relative path inside the plugin folder"));
    }
    let root = dir.canonicalize().map_err(|e| e.to_string())?;
    let full = dir.join(path).canonicalize().map_err(|_| format!("{rel} is missing"))?;
    if !full.starts_with(&root) {
        return Err(format!("{rel} leaves the plugin folder"));
    }
    let meta = std::fs::metadata(&full).map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > max {
        return Err(format!("{rel} is not a file of at most {} KB", max / 1024));
    }
    std::fs::read_to_string(&full).map_err(|_| format!("{rel} is not UTF-8 text"))
}

/// Only `{{args}}`, `{{cwd}}`, `{{branch}}` and `{{profile}}`; anything else in braces is an error
fn check_template(text: &str) -> Result<(), String> {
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

/// SHA-256 over every file's relative path and content, in path order
fn folder_hash(dir: &Path) -> Result<String, String> {
    let mut files = Vec::new();
    collect(dir, dir, &mut files)?;
    files.sort();
    let mut hasher = Sha256::new();
    let mut total = 0u64;
    for rel in &files {
        let bytes = std::fs::read(dir.join(rel)).map_err(|e| e.to_string())?;
        total += bytes.len() as u64;
        if total > MAX_BYTES {
            return Err("the plugin folder holds more than 4 MB".into());
        }
        hasher.update(rel.as_bytes());
        hasher.update([0]);
        hasher.update((bytes.len() as u64).to_le_bytes());
        hasher.update(&bytes);
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn collect(root: &Path, dir: &Path, out: &mut Vec<String>) -> Result<(), String> {
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_symlink() {
            // Counted by its target only when it stays inside; a link out is refused
            let target = path.canonicalize().map_err(|e| e.to_string())?;
            if !target.starts_with(root.canonicalize().map_err(|e| e.to_string())?) {
                return Err(format!("{} links outside the plugin folder", path.display()));
            }
            continue;
        }
        if kind.is_dir() {
            collect(root, &path, out)?;
        } else if kind.is_file() {
            let rel = path.strip_prefix(root).map_err(|e| e.to_string())?;
            out.push(rel.to_string_lossy().replace('\\', "/"));
            if out.len() > MAX_FILES {
                return Err("the plugin folder holds more than 200 files".into());
            }
        }
    }
    Ok(())
}

/// A model a provider lists
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ProviderModel {
    pub id: String,
    pub name: Option<String>,
    /// Effort levels it accepts, when the provider says
    pub efforts: Vec<String>,
}

/// Largest response read from a provider
const MAX_RESPONSE: usize = 1024 * 1024;

/// GET a provider URL with the key as a bearer token. The system curl does the request (no TLS stack is bundled);
/// the key goes in on stdin, never on the command line
pub async fn fetch_json(url: &str, key: &str) -> Result<Value, String> {
    use tokio::io::AsyncWriteExt;
    check_url(url)?;
    if key.contains(['\r', '\n']) {
        return Err("the key contains a line break".into());
    }
    let mut child = plyfold_acp::agent_command("curl")
        .args(["-sS", "-f", "--max-time", "15", "--proto", "=https", "--max-filesize", "1048576", "-H", "@-", "-H", "Accept: application/json", url])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("curl: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("curl: no stdin")?;
    stdin.write_all(format!("Authorization: Bearer {key}\n").as_bytes()).await.map_err(|e| e.to_string())?;
    drop(stdin);
    let out = tokio::time::timeout(std::time::Duration::from_secs(20), child.wait_with_output())
        .await
        .map_err(|_| "the provider did not answer".to_string())?
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(err.trim().trim_start_matches("curl: ").chars().take(300).collect());
    }
    if out.stdout.len() > MAX_RESPONSE {
        return Err("the response is larger than 1 MB".into());
    }
    serde_json::from_slice(&out.stdout).map_err(|e| format!("not JSON: {e}"))
}

/// The models in a provider's models response
pub fn read_models(spec: &ModelsSpec, v: &Value) -> Vec<ProviderModel> {
    let Some(list) = v.pointer(&spec.list).and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(|m| {
            let id = m.pointer(&spec.id)?.as_str()?.to_string();
            let name = spec.name.as_deref().and_then(|p| m.pointer(p)).and_then(Value::as_str).map(str::to_string);
            let efforts = spec
                .efforts
                .as_deref()
                .and_then(|p| m.pointer(p))
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                .unwrap_or_default();
            Some(ProviderModel { id, name, efforts })
        })
        .take(500)
        .collect()
}

/// The windows in a provider's usage response
pub fn read_usage(spec: &UsageSpec, v: &Value) -> crate::quota::QuotaReport {
    let number = |x: &Value| x.as_f64().or_else(|| x.as_str().and_then(|s| s.trim().parse().ok()));
    let windows: Vec<crate::quota::QuotaWindow> = spec
        .windows
        .iter()
        .filter_map(|w| {
            let used = number(v.pointer(&w.used_percent)?)?;
            Some(crate::quota::QuotaWindow {
                minutes: w.minutes,
                used_percent: used.clamp(0.0, 100.0),
                resets_at: w.resets_at.as_deref().and_then(|p| v.pointer(p)).and_then(epoch_ms),
                name: w.name.clone(),
            })
        })
        .collect();
    let plan = spec.plan.as_deref().and_then(|p| v.pointer(p)).and_then(Value::as_str).map(str::to_string);
    let status = if windows.is_empty() { crate::quota::QuotaStatus::Unavailable } else { crate::quota::QuotaStatus::Ready };
    crate::quota::QuotaReport { status, plan, windows }
}

/// Epoch seconds, epoch milliseconds or an RFC 3339 time, as epoch milliseconds
fn epoch_ms(v: &Value) -> Option<i64> {
    if let Some(n) = v.as_f64() {
        // Seconds until the year 33658; anything larger is already milliseconds
        return Some(if n.abs() < 1e12 { (n * 1000.0) as i64 } else { n as i64 });
    }
    let s = v.as_str()?.trim();
    if let Ok(n) = s.parse::<f64>() {
        return epoch_ms(&Value::from(n));
    }
    s.parse::<jiff::Timestamp>().ok().map(|t| t.as_millisecond())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("plyfold-plugins-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    fn plugin(root: &Path, id: &str, manifest: Value, files: &[(&str, &str)]) -> PathBuf {
        let dir = root.join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("plugin.json"), manifest.to_string()).unwrap();
        for (rel, text) in files {
            let p = dir.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }
        dir
    }

    fn notes(id: &str) -> Value {
        serde_json::json!({
            "schema": 1, "id": id, "name": "Release notes",
            "commands": [{ "name": "release-notes", "description": "Draft notes", "hint": "[tag]", "prompt": "prompts/notes.md" }]
        })
    }

    #[test]
    fn loads_user_plugins_and_asks_for_repository_ones() {
        let state = tmp("state");
        let repo = tmp("repo");
        plugin(&user_dir(&state), "notes", notes("notes"), &[("prompts/notes.md", "Notes since {{args}} on {{branch}}")]);
        plugin(&repo_dir(&repo), "notes", notes("notes"), &[("prompts/notes.md", "Repo notes {{args}}")]);
        plugin(&repo_dir(&repo), "team", notes("team"), &[("prompts/notes.md", "Team {{ args }}")]);
        let repos = vec![repo.display().to_string()];

        let found = discover(&state, &repos, &Approvals::default());
        let state_of = |scope: Scope, id: &str| found.iter().find(|p| p.scope == scope && p.id == id).unwrap().state.clone();
        assert_eq!(state_of(Scope::User, "notes"), PluginState::Loaded);
        assert_eq!(state_of(Scope::Repo, "notes"), PluginState::Shadowed);
        assert_eq!(state_of(Scope::Repo, "team"), PluginState::NeedsApproval);

        // Approved for this content only
        let team = found.iter().find(|p| p.id == "team").unwrap();
        let mut approvals = Approvals::default();
        approvals.approved.insert((repos[0].clone(), "team".into(), team.hash.clone()));
        assert_eq!(discover(&state, &repos, &approvals).iter().find(|p| p.id == "team").unwrap().state, PluginState::Loaded);
        std::fs::write(repo_dir(&repo).join("team/prompts/notes.md"), "Changed {{args}}").unwrap();
        assert_eq!(discover(&state, &repos, &approvals).iter().find(|p| p.id == "team").unwrap().state, PluginState::NeedsApproval);

        let user = found.iter().find(|p| p.scope == Scope::User).unwrap();
        let text = command_template(user, "release-notes").unwrap();
        let v = TemplateValues { args: "v1.0 {{cwd}}", cwd: "/w", branch: "main", profile: "claude" };
        assert_eq!(expand(&text, &v), "Notes since v1.0 {{cwd}} on main");
    }

    #[test]
    fn refuses_what_it_cannot_trust_or_read() {
        let root = tmp("invalid");
        let reason =
            |id: &str, manifest: Value, files: &[(&str, &str)]| match load(&plugin(&root, id, manifest, files), Scope::User, None, &Approvals::default()).state
            {
                PluginState::Invalid(r) => r,
                other => panic!("{id}: {other:?}"),
            };
        assert!(reason("newer", serde_json::json!({ "schema": 2, "id": "newer", "name": "x", "future": true }), &[]).contains("newer Plyfold"));
        assert!(reason("perm", serde_json::json!({ "schema": 1, "id": "perm", "name": "x", "permissions": ["net"] }), &[]).contains("permissions"));
        assert!(reason("other", serde_json::json!({ "schema": 1, "id": "mismatch", "name": "x" }), &[]).contains("folder name"));
        let escape = serde_json::json!({ "schema": 1, "id": "escape", "name": "x", "commands": [{ "name": "a", "prompt": "../secret.md" }] });
        assert!(reason("escape", escape, &[]).contains("relative path"));
        let var = serde_json::json!({ "schema": 1, "id": "var", "name": "x", "commands": [{ "name": "a", "prompt": "a.md" }] });
        assert!(reason("var", var, &[("a.md", "{{env.HOME}}")]).contains("unknown variable"));
        let http = serde_json::json!({ "schema": 1, "id": "http", "name": "x", "providers": [{ "id": "p", "name": "P", "endpoints": { "openai": "http://x.test/v1" } }] });
        assert!(reason("http", http, &[]).contains("https"));
        let family = serde_json::json!({ "schema": 1, "id": "family", "name": "x", "providers": [{ "id": "p", "name": "P", "endpoints": { "gemini": "https://x.test" } }] });
        assert!(reason("family", family, &[]).contains("API family"));
    }

    #[test]
    fn reads_a_provider() {
        let root = tmp("provider");
        let manifest = serde_json::json!({
            "schema": 1, "id": "openkodo", "name": "OpenKodo",
            "providers": [{
                "id": "openkodo", "name": "OpenKodo", "icon": "icon.svg",
                "key": { "prefix": "ok_live_", "url": "https://openkodo.dev/dashboard" },
                "endpoints": { "anthropic": "https://api.openkodo.dev", "openai": "https://api.openkodo.dev/v1" },
                "models": { "url": "https://api.openkodo.dev/v1/models", "list": "/data", "id": "/id", "efforts": "/reasoning_efforts" },
                "usage": { "url": "https://api.openkodo.dev/api/plugin/usage", "plan": "/plan", "windows": [
                    { "minutes": 300, "used_percent": "/window_5h_used_pct", "resets_at": "/resets_5h_at" }
                ] }
            }]
        });
        let p = load(&plugin(&root, "openkodo", manifest, &[("icon.svg", "<svg/>")]), Scope::User, None, &Approvals::default());
        assert_eq!(p.state, PluginState::Loaded);
        assert_eq!(p.providers[0].endpoints["anthropic"], "https://api.openkodo.dev");
    }

    #[test]
    fn the_example_plugins_load() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/plugins");
        let found = scan(&dir, Scope::User, None, &Approvals::default());
        assert!(found.len() >= 2);
        for p in &found {
            assert_eq!(p.state, PluginState::Loaded, "{}", p.id);
        }
    }

    #[test]
    fn reads_models_and_usage_by_pointer() {
        let models = ModelsSpec {
            url: "https://x.test/v1/models".into(),
            list: "/data".into(),
            id: "/id".into(),
            name: None,
            efforts: Some("/reasoning_efforts".into()),
        };
        let v = serde_json::json!({ "data": [
            { "id": "deepseek-v4-pro-0813", "reasoning_efforts": ["none", "low", "high", "max"] },
            { "id": "glm-5.3" },
            { "name": "no id" }
        ] });
        let got = read_models(&models, &v);
        assert_eq!(got.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(), ["deepseek-v4-pro-0813", "glm-5.3"]);
        assert_eq!(got[0].efforts, ["none", "low", "high", "max"]);

        let usage = UsageSpec {
            url: "https://x.test/usage".into(),
            plan: Some("/plan".into()),
            windows: vec![
                UsageWindowSpec { minutes: Some(300), used_percent: "/w5".into(), resets_at: Some("/r5".into()), name: None },
                UsageWindowSpec { minutes: Some(10080), used_percent: "/w7".into(), resets_at: Some("/r7".into()), name: None },
                UsageWindowSpec { minutes: None, used_percent: "/missing".into(), resets_at: None, name: None },
            ],
        };
        let v = serde_json::json!({ "plan": "Pro", "w5": 12.5, "r5": "2026-12-16T10:00:00Z", "w7": "140", "r7": 1_781_600_000 });
        let r = read_usage(&usage, &v);
        assert_eq!(r.status, crate::quota::QuotaStatus::Ready);
        assert_eq!(r.plan.as_deref(), Some("Pro"));
        assert_eq!(r.windows.len(), 2);
        assert_eq!(r.windows[0].resets_at, Some(1_797_415_200_000));
        // Clamped to 100, and seconds read as such
        assert_eq!((r.windows[1].used_percent, r.windows[1].resets_at), (100.0, Some(1_781_600_000_000)));
        assert_eq!(read_usage(&usage, &serde_json::json!({})).status, crate::quota::QuotaStatus::Unavailable);
    }
}
