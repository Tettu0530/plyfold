//! Local plugins: a folder with a `plugin.json` manifest that adds slash commands and model providers.
//!
//! A command is a prompt template, and a provider is a set of https URLs and the JSON fields to read from them. The
//! code a plugin may ship (transforms from schema 2, hooks from schema 3) runs in a sandbox with no network, files or
//! keys; a hook reaches Plyfold only through the permissions its plugin declares. See docs/plugins.md.
//!
//! A plugin lives in the user's plugin folder (trusted) or in a repository's `.plyfold/plugins` (trusted only once
//! the person approves that exact content).

mod context;
mod endpoint;
mod fetch;
mod folder;
mod manifest;
mod package;
mod provider;
mod report;
mod source;
mod template;

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::themes::Theme;

pub use context::{ContextBreakdown, ContextRow, ContextSpec, context_for, context_from_transform};
pub use endpoint::endpoint_models;
pub use fetch::{FetchRequest, MAX_FETCHES, fetch_json, fill_secrets, hook_fetch, secret_account, url_host};
use folder::read_inside;
use manifest::read;
pub use manifest::{valid_name, valid_secret_name};
pub use package::{PACKAGE_EXT, PackagePreview, discard_staged, install_staged, stage_package};
pub use provider::{
    KeyHint, ModelsSpec, Provider, ProviderModel, UsageSpec, UsageWindowSpec, models_from_transform, read_models, read_usage, usage_from_transform,
};
pub use report::{CheckReport, ReportFailure, ReportSpec, report_files, report_for, report_from_transform};
pub use source::{MAX_SOURCE_ITEMS, SourceItem, SourceSpec, source_items};
pub use template::{TemplateValues, command_template, expand};

/// The manifest schema this Plyfold understands
pub const SCHEMA: u32 = 7;
/// Files a plugin folder may hold, and their total size, so hashing and reading stay cheap
const MAX_FILES: usize = 200;
const MAX_BYTES: u64 = 4 * 1024 * 1024;
const MAX_MANIFEST: u64 = 256 * 1024;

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

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("plyfold-plugins-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d.canonicalize().unwrap()
    }

    pub(super) fn plugin(root: &Path, id: &str, manifest: Value, files: &[(&str, &str)]) -> PathBuf {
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

    pub(super) fn notes(id: &str) -> Value {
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
    fn the_example_plugins_load() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../examples/plugins");
        let found = scan(&dir, Scope::User, None, &Approvals::default());
        assert!(!found.is_empty());
        for p in &found {
            assert_eq!(p.state, PluginState::Loaded, "{}", p.id);
        }
    }
}
