//! Plugins: their state, commands, providers, sources and `.plyfold-plugin` packages

use serde::Serialize;

use crate::{CmdResult, Host, blocking, err, plugin_registry};

/// The user's plugins and those of these repositories, with their state
pub(crate) async fn list_plugins(state: &Host, repos: Vec<String>) -> CmdResult<Vec<plyfold_core::plugins::PluginInfo>> {
    blocking(state, move |e| Ok(e.list_plugins(&repos))).await
}

/// Trust a repository plugin with this exact content
pub(crate) async fn approve_plugin(state: &Host, repo: String, id: String, hash: String) -> CmdResult<()> {
    blocking(state, move |e| e.approve_plugin(&repo, &id, &hash)).await
}

/// Turn a plugin's hooks on or off
pub(crate) async fn set_plugin_hooks(state: &Host, dir: String, enabled: bool) -> CmdResult<()> {
    blocking(state, move |e| e.set_plugin_hooks(&dir, enabled)).await
}

/// Save or remove (an empty value) one of a plugin's secrets
pub(crate) async fn set_plugin_secret(state: &Host, dir: String, repo: Option<String>, name: String, value: String) -> CmdResult<()> {
    blocking(state, move |e| e.set_plugin_secret(&dir, repo.as_deref(), &name, Some(value.as_str()).filter(|v| !v.trim().is_empty()))).await
}

/// Which of a plugin's secrets have a value saved
pub(crate) async fn plugin_secrets_set(state: &Host, dir: String, names: Vec<String>) -> CmdResult<Vec<String>> {
    blocking(state, move |e| Ok(e.plugin_secrets_set(&dir, &names))).await
}

#[derive(Serialize)]
pub(crate) struct PluginCommandOut {
    name: String,
    description: String,
    hint: Option<String>,
    plugin: String,
}

/// Slash commands the session's plugins add
pub(crate) async fn plugin_commands(state: &Host, id: String) -> CmdResult<Vec<PluginCommandOut>> {
    blocking(state, move |e| {
        Ok(e.plugin_commands(&id)?.into_iter().map(|(c, plugin)| PluginCommandOut { name: c.name, description: c.description, hint: c.hint, plugin }).collect())
    })
    .await
}

/// The prompt a plugin command sends
pub(crate) async fn expand_plugin_command(state: &Host, id: String, name: String, args: String) -> CmdResult<String> {
    blocking(state, move |e| e.expand_plugin_command(&id, &name, &args)).await
}

#[derive(Serialize)]
pub(crate) struct ProviderOut {
    #[serde(flatten)]
    provider: plyfold_core::plugins::Provider,
    /// The icon's SVG text, read from the plugin folder
    icon_svg: Option<String>,
}

/// Providers the user's plugins add
pub(crate) async fn list_providers(state: &Host) -> CmdResult<Vec<ProviderOut>> {
    blocking(state, move |e| {
        Ok(e.providers()
            .into_iter()
            .map(|(provider, dir)| {
                let icon_svg = provider.icon.as_ref().and_then(|rel| std::fs::read_to_string(dir.join(rel)).ok()).filter(|t| t.len() <= 64 * 1024);
                ProviderOut { provider, icon_svg }
            })
            .collect())
    })
    .await
}

/// A provider's models, with a key typed in the form or a saved profile's key
pub(crate) async fn provider_models(
    state: &Host,
    provider: String,
    key: Option<String>,
    profile: Option<String>,
) -> CmdResult<Vec<plyfold_core::plugins::ProviderModel>> {
    state.engine.provider_models(&provider, key, profile.as_deref()).await.map_err(err)
}

/// The models a custom endpoint lists, with a key typed in the form or the one saved with that address
pub(crate) async fn endpoint_models(
    state: &Host,
    agent: String,
    base_url: String,
    key: Option<String>,
    profile: Option<String>,
) -> CmdResult<Vec<plyfold_core::plugins::ProviderModel>> {
    state.engine.endpoint_models(&agent, &base_url, key, profile.as_deref()).await.map_err(err)
}

/// Unpack and check a `.plyfold-plugin` file, to show what it adds before installing it
pub(crate) async fn preview_plugin_package(state: &Host, path: String) -> CmdResult<plyfold_core::plugins::PackagePreview> {
    blocking(state, move |e| e.preview_plugin_package(std::path::Path::new(&path))).await
}

pub(crate) async fn install_plugin_package(state: &Host, token: String, id: String) -> CmdResult<()> {
    blocking(state, move |e| e.install_plugin_package(&token, &id)).await
}

pub(crate) fn discard_plugin_package(state: &Host, token: String) -> CmdResult<()> {
    state.engine.discard_plugin_package(&token);
    Ok(())
}

/// The official plugins that can be added
pub(crate) async fn registry_plugins(state: &Host) -> CmdResult<Vec<plugin_registry::Listed>> {
    let dir = state.state_dir.clone();
    tokio::task::spawn_blocking(move || plugin_registry::list(&dir)).await.map_err(err)?
}

/// Download an official plugin and unpack it, to show what it adds before installing it
pub(crate) async fn preview_registry_plugin(state: &Host, id: String) -> CmdResult<plyfold_core::plugins::PackagePreview> {
    let (dir, engine) = (state.state_dir.clone(), state.engine.clone());
    tokio::task::spawn_blocking(move || {
        let package = plugin_registry::download(&dir, &id)?;
        let preview = engine.preview_plugin_package(&package.path).map_err(err)?;
        // The package has to be the plugin and the version that were asked for
        if preview.plugin.id != id || preview.plugin.version.as_deref() != Some(package.version.as_str()) {
            engine.discard_plugin_package(&preview.token);
            return Err(format!("the package is not {id} {}", package.version));
        }
        Ok(preview)
    })
    .await
    .map_err(err)?
}

/// Delete one of the user's plugins, with the keys saved for it
pub(crate) async fn remove_plugin(state: &Host, dir: String) -> CmdResult<()> {
    blocking(state, move |e| e.remove_plugin(&dir)).await
}

/// What plugins' branch_status hooks say about the session's branch
pub(crate) async fn branch_status(state: &Host, id: String, fresh: bool) -> CmdResult<Vec<plyfold_core::hooks::BranchStatus>> {
    Ok(state.engine.branch_status(&id, fresh).await)
}

/// Ask a plugin's source for its items, to start a session from one (schema 5)
pub(crate) async fn source_items(
    state: &Host,
    dir: String,
    repo: Option<String>,
    source: String,
    query: String,
) -> CmdResult<Vec<plyfold_core::plugins::SourceItem>> {
    state.engine.source_items(&dir, repo.as_deref(), &source, &query).await.map_err(err)
}

/// Whether a plugin reads this session's context breakdown
pub(crate) async fn has_context_breakdown(state: &Host, session: String) -> CmdResult<bool> {
    state.engine.has_context_breakdown(&session).await.map_err(err)
}

/// What fills the session's context window, read by a plugin in a turn kept out of the transcript
pub(crate) async fn context_breakdown(state: &Host, session: String) -> CmdResult<Option<plyfold_core::plugins::ContextBreakdown>> {
    state.engine.context_breakdown(&session).await.map_err(err)
}
