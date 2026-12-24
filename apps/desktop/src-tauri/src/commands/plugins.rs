//! Plugins: their state, commands, providers and sources, and `.plyfold-plugin` packages opened from the OS

use std::path::PathBuf;

use serde::Serialize;
use tauri::{Emitter, State};

use crate::{AppState, CmdResult, blocking, err, platform, plugin_registry};

/// The user's plugins and those of these repositories, with their state
#[tauri::command]
pub(crate) async fn list_plugins(state: State<'_, AppState>, repos: Vec<String>) -> CmdResult<Vec<plyfold_core::plugins::PluginInfo>> {
    blocking(&state, move |e| Ok(e.list_plugins(&repos))).await
}

/// Trust a repository plugin with this exact content
#[tauri::command]
pub(crate) async fn approve_plugin(state: State<'_, AppState>, repo: String, id: String, hash: String) -> CmdResult<()> {
    blocking(&state, move |e| e.approve_plugin(&repo, &id, &hash)).await
}

/// Turn a plugin's hooks on or off
#[tauri::command]
pub(crate) async fn set_plugin_hooks(state: State<'_, AppState>, dir: String, enabled: bool) -> CmdResult<()> {
    blocking(&state, move |e| e.set_plugin_hooks(&dir, enabled)).await
}

/// Save or remove (an empty value) one of a plugin's secrets
#[tauri::command]
pub(crate) async fn set_plugin_secret(state: State<'_, AppState>, dir: String, repo: Option<String>, name: String, value: String) -> CmdResult<()> {
    blocking(&state, move |e| e.set_plugin_secret(&dir, repo.as_deref(), &name, Some(value.as_str()).filter(|v| !v.trim().is_empty()))).await
}

/// Which of a plugin's secrets have a value saved
#[tauri::command]
pub(crate) async fn plugin_secrets_set(state: State<'_, AppState>, dir: String, names: Vec<String>) -> CmdResult<Vec<String>> {
    blocking(&state, move |e| Ok(e.plugin_secrets_set(&dir, &names))).await
}

#[derive(Serialize)]
pub(crate) struct PluginCommandOut {
    name: String,
    description: String,
    hint: Option<String>,
    plugin: String,
}

/// Slash commands the session's plugins add
#[tauri::command]
pub(crate) async fn plugin_commands(state: State<'_, AppState>, id: String) -> CmdResult<Vec<PluginCommandOut>> {
    blocking(&state, move |e| {
        Ok(e.plugin_commands(&id)?.into_iter().map(|(c, plugin)| PluginCommandOut { name: c.name, description: c.description, hint: c.hint, plugin }).collect())
    })
    .await
}

/// The prompt a plugin command sends
#[tauri::command]
pub(crate) async fn expand_plugin_command(state: State<'_, AppState>, id: String, name: String, args: String) -> CmdResult<String> {
    blocking(&state, move |e| e.expand_plugin_command(&id, &name, &args)).await
}

#[derive(Serialize)]
pub(crate) struct ProviderOut {
    #[serde(flatten)]
    provider: plyfold_core::plugins::Provider,
    /// The icon's SVG text, read from the plugin folder
    icon_svg: Option<String>,
}

/// Providers the user's plugins add
#[tauri::command]
pub(crate) async fn list_providers(state: State<'_, AppState>) -> CmdResult<Vec<ProviderOut>> {
    blocking(&state, move |e| {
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
#[tauri::command]
pub(crate) async fn provider_models(
    state: State<'_, AppState>,
    provider: String,
    key: Option<String>,
    profile: Option<String>,
) -> CmdResult<Vec<plyfold_core::plugins::ProviderModel>> {
    state.engine.provider_models(&provider, key, profile.as_deref()).await.map_err(err)
}

/// Open the user's plugin folder, creating it first
#[tauri::command]
pub(crate) fn open_plugins_folder(state: State<'_, AppState>) -> CmdResult<()> {
    let dir = plyfold_core::plugins::user_dir(&state.state_dir);
    std::fs::create_dir_all(&dir).map_err(err)?;
    platform::open(&dir.display().to_string()).map_err(err)
}

/// `.plyfold-plugin` files the OS asked the app to open, until the window takes them
static OPENED_PACKAGES: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// Remember packages handed to the app (a double-click, or the launch arguments) and tell the window
pub(crate) fn opened_packages(app: &tauri::AppHandle, paths: impl IntoIterator<Item = PathBuf>) {
    let ext = plyfold_core::plugins::PACKAGE_EXT;
    let found: Vec<String> = paths.into_iter().filter(|p| p.extension().is_some_and(|e| e == ext)).map(|p| p.display().to_string()).collect();
    if found.is_empty() {
        return;
    }
    OPENED_PACKAGES.lock().unwrap_or_else(|e| e.into_inner()).extend(found);
    let _ = app.emit("plugin-package-opened", ());
}

/// Packages opened from the OS that the window has not shown yet
#[tauri::command]
pub(crate) fn take_opened_packages() -> Vec<String> {
    std::mem::take(&mut *OPENED_PACKAGES.lock().unwrap_or_else(|e| e.into_inner()))
}

/// Unpack and check a `.plyfold-plugin` file, to show what it adds before installing it
#[tauri::command]
pub(crate) async fn preview_plugin_package(state: State<'_, AppState>, path: String) -> CmdResult<plyfold_core::plugins::PackagePreview> {
    blocking(&state, move |e| e.preview_plugin_package(std::path::Path::new(&path))).await
}

#[tauri::command]
pub(crate) async fn install_plugin_package(state: State<'_, AppState>, token: String, id: String) -> CmdResult<()> {
    blocking(&state, move |e| e.install_plugin_package(&token, &id)).await
}

#[tauri::command]
pub(crate) fn discard_plugin_package(state: State<'_, AppState>, token: String) {
    state.engine.discard_plugin_package(&token);
}

/// The official plugins that can be added
#[tauri::command]
pub(crate) async fn registry_plugins(state: State<'_, AppState>) -> CmdResult<Vec<plugin_registry::Listed>> {
    let dir = state.state_dir.clone();
    tauri::async_runtime::spawn_blocking(move || plugin_registry::list(&dir)).await.map_err(err)?
}

/// Download an official plugin and unpack it, to show what it adds before installing it
#[tauri::command]
pub(crate) async fn preview_registry_plugin(state: State<'_, AppState>, id: String) -> CmdResult<plyfold_core::plugins::PackagePreview> {
    let (dir, engine) = (state.state_dir.clone(), state.engine.clone());
    tauri::async_runtime::spawn_blocking(move || {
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
#[tauri::command]
pub(crate) async fn remove_plugin(state: State<'_, AppState>, dir: String) -> CmdResult<()> {
    blocking(&state, move |e| e.remove_plugin(&dir)).await
}

/// What plugins' branch_status hooks say about the session's branch
#[tauri::command]
pub(crate) async fn branch_status(state: State<'_, AppState>, id: String, fresh: bool) -> CmdResult<Vec<plyfold_core::hooks::BranchStatus>> {
    Ok(state.engine.branch_status(&id, fresh).await)
}

/// Ask a plugin's source for its items, to start a session from one (schema 5)
#[tauri::command]
pub(crate) async fn source_items(
    state: State<'_, AppState>,
    dir: String,
    repo: Option<String>,
    source: String,
    query: String,
) -> CmdResult<Vec<plyfold_core::plugins::SourceItem>> {
    state.engine.source_items(&dir, repo.as_deref(), &source, &query).await.map_err(err)
}

/// Whether a plugin reads this session's context breakdown
#[tauri::command]
pub(crate) async fn has_context_breakdown(state: State<'_, AppState>, session: String) -> CmdResult<bool> {
    state.engine.has_context_breakdown(&session).await.map_err(err)
}

/// What fills the session's context window, read by a plugin in a turn kept out of the transcript
#[tauri::command]
pub(crate) async fn context_breakdown(state: State<'_, AppState>, session: String) -> CmdResult<Option<plyfold_core::plugins::ContextBreakdown>> {
    state.engine.context_breakdown(&session).await.map_err(err)
}
