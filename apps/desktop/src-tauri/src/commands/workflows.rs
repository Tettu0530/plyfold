//! Workflow runs a session asked for

use tauri::State;

use crate::{AppState, CmdResult, blocking, err};

#[tauri::command]
pub(crate) async fn workflows(state: State<'_, AppState>, session: String) -> CmdResult<Vec<plyfold_store::WorkflowRecord>> {
    blocking(&state, move |engine| engine.workflows(&session)).await
}

#[tauri::command]
pub(crate) async fn ultra_runs(state: State<'_, AppState>) -> CmdResult<Vec<plyfold_store::UltraRun>> {
    blocking(&state, |engine| engine.ultra_runs()).await
}

#[tauri::command]
pub(crate) async fn rename_workflow(state: State<'_, AppState>, id: String, title: String) -> CmdResult<()> {
    blocking(&state, move |engine| engine.rename_workflow(&id, &title)).await
}

#[tauri::command]
pub(crate) fn workflow_script(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    state.engine.workflow(&id).map(|w| w.script).map_err(err)
}

/// Reads session events: off the main thread
#[tauri::command]
pub(crate) async fn workflow_activity(state: State<'_, AppState>, id: String) -> CmdResult<std::collections::HashMap<String, plyfold_store::ToolActivity>> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || engine.workflow_activity(&id).map_err(err)).await.map_err(err)?
}

/// The person starts an Ultra Workflow from the window (the draft or the composer's "/" menu). It runs at once
#[tauri::command]
pub(crate) async fn request_ultra_workflow(
    state: State<'_, AppState>,
    session: String,
    request: plyfold_core::workflow::UltraRequest,
    attachments: Option<Vec<plyfold_core::Attachment>>,
) -> CmdResult<plyfold_store::WorkflowRecord> {
    state.engine.request_ultra_workflow_by_person(&session, request, attachments.unwrap_or_default()).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn approve_workflow(state: State<'_, AppState>, id: String, access: Option<plyfold_store::Access>) -> CmdResult<()> {
    state.engine.approve_workflow(&id, access).map_err(err)
}

#[tauri::command]
pub(crate) async fn deny_workflow(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.deny_workflow(&id).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn answer_workflow(state: State<'_, AppState>, id: String, answer: serde_json::Value) -> CmdResult<()> {
    // It saves the workflow: not on the main thread
    blocking(&state, move |e| e.answer_workflow(&id, answer)).await
}

/// The person carries on an Ultra Workflow that ended, with something more to do or from where it stopped
#[tauri::command]
pub(crate) async fn continue_ultra_workflow(
    state: State<'_, AppState>,
    id: String,
    prompt: String,
    attachments: Option<Vec<plyfold_core::Attachment>>,
) -> CmdResult<()> {
    blocking(&state, move |e| e.continue_ultra_workflow(&id, &prompt, &attachments.unwrap_or_default())).await
}

#[tauri::command]
pub(crate) async fn stop_workflow(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.stop_workflow(&id).await.map_err(err)
}
