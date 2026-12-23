//! Repositories Plyfold knows, their settings, and the task queue

use tauri::State;

use crate::{AppState, CmdResult, blocking, err, tasks};

/// A repository Plyfold knows, with its settings (Settings → Repositories)
#[derive(serde::Serialize)]
pub(crate) struct RepoEntry {
    path: String,
    settings: plyfold_core::repos::RepoSettings,
}

#[tauri::command]
pub(crate) async fn list_repos(state: State<'_, AppState>) -> CmdResult<Vec<RepoEntry>> {
    blocking(&state, |e| {
        let repos = e.known_repos()?;
        Ok(repos.into_iter().map(|path| RepoEntry { settings: e.repo_settings(&path), path }).collect())
    })
    .await
}

/// Rename a repository's group in the sidebar ("" goes back to the folder's name)
#[tauri::command]
pub(crate) fn rename_repo(state: State<'_, AppState>, path: String, name: String) -> CmdResult<()> {
    let name = name.trim();
    if name.chars().count() > 80 {
        return Err(plyfold_i18n::tr!(
            "名前が長すぎます（80 文字まで）",
            "The name is too long (80 characters max)",
            "名称太长（最多 80 个字符）",
            "El nombre es demasiado largo (máximo 80 caracteres)",
            "O nome é muito longo (máximo de 80 caracteres)",
            "Le nom est trop long (80 caractères maximum)",
            "이름은 80자까지 입력할 수 있습니다",
            "Имя не может быть длиннее 80 символов"
        ));
    }
    let mut settings = state.engine.repo_settings(&path);
    settings.name = name.to_string();
    state.engine.set_repo_settings(&path, settings).map_err(err)
}

#[tauri::command]
pub(crate) fn save_repo_settings(state: State<'_, AppState>, path: String, settings: plyfold_core::repos::RepoSettings) -> CmdResult<()> {
    state.engine.set_repo_settings(&path, settings).map_err(err)
}

#[tauri::command]
pub(crate) fn list_tasks(state: State<'_, AppState>) -> Vec<tasks::Task> {
    tasks::load(&state.data_dir)
}

#[tauri::command]
pub(crate) fn save_tasks(state: State<'_, AppState>, tasks: Vec<tasks::Task>) -> CmdResult<()> {
    tasks::save(&state.data_dir, &tasks)
}

/// What a repository's `.plyfold.yaml` declares, for the window (comparisons take their default checks from it)
#[derive(serde::Serialize, Default)]
pub(crate) struct RepoFileConfig {
    #[serde(flatten)]
    config: plyfold_worktree::config::RepoConfig,
    /// Why the file could not be read (None when it was read, or there is none)
    error: Option<String>,
}

#[tauri::command]
pub(crate) async fn repo_file_config(path: String) -> CmdResult<RepoFileConfig> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = plyfold_worktree::repo_root(std::path::Path::new(&path)).unwrap_or_else(|_| path.into());
        match plyfold_worktree::config::load(&root) {
            None => RepoFileConfig::default(),
            Some(Ok(parsed)) => RepoFileConfig { config: parsed.config, error: None },
            Some(Err(e)) => RepoFileConfig { config: Default::default(), error: Some(e) },
        }
    })
    .await
    .map_err(err)
}

/// Allow (and remember for the repository) or skip the setup commands a session is asking about
#[tauri::command]
pub(crate) fn answer_setup(state: State<'_, AppState>, id: String, allow: bool) -> CmdResult<()> {
    state.engine.answer_setup(&id, allow).map_err(err)
}

/// Run the repository's setup commands in the session's worktree again
#[tauri::command]
pub(crate) fn rerun_setup(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.rerun_setup(&id).map_err(err)
}

/// Where the session's repository setup stands (None when it has none in this run of the app)
#[tauri::command]
pub(crate) fn setup_progress(state: State<'_, AppState>, id: String) -> Option<plyfold_core::setup::SetupProgress> {
    state.engine.setup_progress(&id)
}
