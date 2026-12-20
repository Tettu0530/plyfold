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
