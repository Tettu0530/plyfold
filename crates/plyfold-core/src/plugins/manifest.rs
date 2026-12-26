//! Reading and checking `plugin.json`

use std::collections::BTreeSet;
use std::path::{Component, Path};

use serde::Deserialize;
use serde_json::Value;

use super::folder::{folder_hash, read_inside};
use super::template::{MAX_PROMPT, check_template};
use super::{ContextSpec, HookSpec, MAX_MANIFEST, Provider, ReportSpec, SCHEMA, SecretSpec, SourceSpec};
use crate::themes::{self, MAX_THEMES, Theme, ThemeSpec};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Manifest {
    pub(super) schema: u32,
    pub(super) id: String,
    pub(super) name: String,
    #[serde(default)]
    pub(super) version: Option<String>,
    #[serde(default)]
    pub(super) description: Option<String>,
    #[serde(default)]
    pub(super) permissions: Vec<String>,
    #[serde(default)]
    pub(super) commands: Vec<CommandSpec>,
    #[serde(default)]
    pub(super) providers: Vec<Provider>,
    #[serde(default)]
    pub(super) reports: Vec<ReportSpec>,
    #[serde(default)]
    pub(super) hooks: Vec<HookSpec>,
    #[serde(default)]
    pub(super) sources: Vec<SourceSpec>,
    #[serde(default)]
    pub(super) secrets: Vec<SecretSpec>,
    #[serde(default)]
    pub(super) context: Vec<ContextSpec>,
    #[serde(default)]
    pub(super) themes: Vec<ThemeSpec>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CommandSpec {
    pub(super) name: String,
    #[serde(default)]
    pub(super) description: String,
    #[serde(default)]
    pub(super) hint: Option<String>,
    pub(super) prompt: String,
}

/// The manifest, checked, its themes with every color filled in, and the hash of the folder
pub(super) fn read(dir: &Path, folder: &str) -> Result<(Manifest, Vec<Theme>, String), String> {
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

pub(super) fn check_url(url: &str) -> Result<(), String> {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins::tests::{plugin, tmp};
    use crate::plugins::{Approvals, HookEvent, PluginState, Scope, load};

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
}
