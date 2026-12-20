//! Comparisons: judging, combining and verifying the runs of one prompt, and the record kept afterwards

use plyfold_store::SessionRecord;
use tauri::State;

use crate::{AppState, CmdResult, blocking, err};

/// Ask a reviewer which run of a comparison to take. `facts` pairs a session id with a line of its numbers
#[tauri::command]
pub(crate) async fn compare_verdict(
    state: State<'_, AppState>,
    group: String,
    profile: String,
    instruction: String,
    facts: Vec<(String, String)>,
) -> CmdResult<String> {
    let facts: std::collections::HashMap<String, String> = facts.into_iter().collect();
    state.engine.compare_verdict(&group, &profile, &instruction, &facts).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn compare_summary(
    state: State<'_, AppState>,
    group: String,
    profile: String,
    instruction: String,
) -> CmdResult<plyfold_core::compare_summary::ComparisonSummary> {
    state.engine.compare_summary(&group, &profile, &instruction).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn comparison_selection(state: State<'_, AppState>, id: String) -> CmdResult<plyfold_worktree::combine::Selection> {
    blocking(&state, move |engine| engine.comparison_selection(&id)).await
}

#[tauri::command]
pub(crate) async fn combine_comparison(
    state: State<'_, AppState>,
    base: String,
    source: String,
    source_tree: String,
    picks: Vec<plyfold_worktree::combine::Pick>,
) -> CmdResult<SessionRecord> {
    blocking(&state, move |engine| engine.combine_picks(&base, &source, &source_tree, &picks)).await
}

#[tauri::command]
pub(crate) async fn compare_candidates(state: State<'_, AppState>, base: String, source: String) -> CmdResult<plyfold_worktree::combine::Comparison> {
    blocking(&state, move |engine| engine.compare_candidates(&base, &source)).await
}

#[tauri::command]
pub(crate) async fn preview_combine(
    state: State<'_, AppState>,
    base: String,
    source: String,
    source_tree: String,
    picks: Vec<plyfold_worktree::combine::Pick>,
) -> CmdResult<Vec<plyfold_worktree::combine::Outcome>> {
    blocking(&state, move |engine| engine.preview_combine(&base, &source, &source_tree, &picks)).await
}

#[tauri::command]
pub(crate) async fn comparison_review(state: State<'_, AppState>, id: String, profile: String) -> CmdResult<Option<String>> {
    state.engine.comparison_review(&id, &profile).await.map_err(err)
}

#[derive(serde::Serialize)]
pub(crate) struct CandidateEvidence {
    revision: Option<String>,
    checks: Option<plyfold_store::CandidateChecks>,
    reviews: std::collections::HashMap<String, String>,
}

#[tauri::command]
pub(crate) async fn candidate_evidence(state: State<'_, AppState>, id: String) -> CmdResult<CandidateEvidence> {
    blocking(&state, move |engine| {
        let checks = engine.store().candidate_checks(&id)?;
        let reviews = engine.store().candidate_review_revisions(&id)?;
        let revision = if checks.is_some() || !reviews.is_empty() { engine.comparison_revision(&id).ok() } else { None };
        Ok(CandidateEvidence { revision, checks, reviews })
    })
    .await
}

#[tauri::command]
pub(crate) async fn comparison_revision(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    blocking(&state, move |engine| engine.comparison_revision(&id)).await
}

#[tauri::command]
pub(crate) async fn check_report(
    state: State<'_, AppState>,
    session: String,
    command: String,
    exit_code: Option<i32>,
    output: String,
) -> CmdResult<Option<plyfold_core::plugins::CheckReport>> {
    state.engine.check_report(&session, &command, exit_code, &output).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn save_candidate_checks(state: State<'_, AppState>, id: String, checks: plyfold_store::CandidateChecks) -> CmdResult<()> {
    blocking(&state, move |engine| Ok(engine.store().save_candidate_checks(&id, &checks)?)).await
}

/// Keep the record of a comparison once a run was taken (its runs' numbers are copied, so they outlive the sessions)
#[tauri::command]
pub(crate) async fn record_comparison(state: State<'_, AppState>, record: plyfold_store::ComparisonRecord) -> CmdResult<()> {
    blocking(&state, move |engine| Ok(engine.store().save_comparison(&record)?)).await
}

#[tauri::command]
pub(crate) async fn comparison_history(state: State<'_, AppState>, filter: plyfold_store::ComparisonFilter) -> CmdResult<plyfold_store::ComparisonHistory> {
    blocking(&state, move |engine| engine.store().comparison_history(&filter, 25).map_err(Into::into)).await
}

#[tauri::command]
pub(crate) fn set_comparison_reason(state: State<'_, AppState>, run_group: String, reason: String) -> CmdResult<()> {
    state.engine.store().set_comparison_reason(&run_group, &reason).map_err(err)
}

#[tauri::command]
pub(crate) fn delete_comparison(state: State<'_, AppState>, run_group: String) -> CmdResult<()> {
    state.engine.store().delete_comparison(&run_group).map_err(err)
}
