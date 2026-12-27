//! Sessions: starting, prompting, answering and closing them, their transcripts and usage, and messages between them

use std::path::PathBuf;

use plyfold_core::{ApprovalMode, Category, CliSession, SessionInfo, StartSession};
use plyfold_store::SessionRecord;
use tauri::State;

use crate::{AppState, CmdResult, blocking, err, expand_home, notifications};

#[tauri::command]
pub(crate) async fn list_sessions(state: State<'_, AppState>) -> CmdResult<Vec<SessionRecord>> {
    blocking(&state, |engine| Ok(engine.store().list_sessions()?)).await
}

#[tauri::command]
pub(crate) async fn usage_summary(state: State<'_, AppState>, days: Option<u32>, since: Option<i64>) -> CmdResult<Vec<plyfold_core::ProfileUsage>> {
    let since = since.unwrap_or_else(|| plyfold_store::now_ms() - i64::from(days.unwrap_or(30)) * 86_400_000);
    blocking(&state, move |engine| {
        let events = engine.store().usage_events(since)?;
        Ok(plyfold_core::usage::summarize(&events, since))
    })
    .await
}

/// How much of a session's log goes to the window at a time
const HISTORY_PAGE: usize = 4_000_000;

/// The next part of a session's log, from where the last part ended, or from the start: of its current context, or with
/// `whole` of everything before it was reset too
#[tauri::command]
pub(crate) async fn session_history(
    state: State<'_, AppState>,
    id: String,
    from: Option<plyfold_store::HistoryCursor>,
    whole: bool,
) -> CmdResult<plyfold_store::HistoryPage> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let store = engine.store();
        let from = match from {
            None if !whole => store.context_from(&id).map_err(err)?.map(|start| plyfold_store::HistoryCursor { after: start - 1, replaying: false }),
            from => from,
        };
        store.history_page(&id, from, HISTORY_PAGE).map_err(err)
    })
    .await
    .map_err(err)?
}

/// An image the user sent in a prompt, as a data: URL: block `index` of the prompt in log event `event`. A restored
/// transcript refers to images this way instead of holding them
#[tauri::command]
pub(crate) async fn prompt_image(state: State<'_, AppState>, event: i64, index: usize) -> CmdResult<Option<String>> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let Some(ev) = engine.store().event(event).map_err(err)? else { return Ok(None) };
        if !matches!(ev.kind, plyfold_store::EventKind::FrameOut | plyfold_store::EventKind::ForkOut) {
            return Ok(None);
        }
        let Ok(msg) = serde_json::from_str::<serde_json::Value>(&ev.payload) else { return Ok(None) };
        let block = &msg["params"]["prompt"][index];
        if block["type"] != "image" {
            return Ok(None);
        }
        let (Some(data), mime) = (block["data"].as_str(), block["mimeType"].as_str().unwrap_or("image/png")) else { return Ok(None) };
        Ok(Some(format!("data:{mime};base64,{data}")))
    })
    .await
    .map_err(err)?
}

/// A saved transcript is tied to the app version as well as the window's own format number, so a release that
/// changes how the transcript is built never shows one built the old way
fn transcript_format(format: u32) -> String {
    format!("{}:{format}", env!("CARGO_PKG_VERSION"))
}

/// One chunk of saved transcript pages, as a raw JSON array, and where the next chunk starts
#[derive(serde::Serialize)]
pub(crate) struct TranscriptPagesChunk {
    pages: Box<serde_json::value::RawValue>,
    next: Option<i64>,
}

/// The next part of the transcript the window saved for this session, when it is still current
#[tauri::command]
pub(crate) async fn transcript_pages(state: State<'_, AppState>, id: String, format: u32, from: Option<i64>) -> CmdResult<Option<TranscriptPagesChunk>> {
    let engine = state.engine.clone();
    let from = from.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || {
        let Some(chunk) = engine.store().transcript_pages_chunk(&id, &transcript_format(format), from, HISTORY_PAGE).map_err(err)? else {
            return Ok(None);
        };
        // The pages are JSON already: join them as they are instead of parsing and writing them again
        let joined = format!("[{}]", chunk.pages.join(","));
        let pages = serde_json::value::RawValue::from_string(joined).map_err(err)?;
        Ok(Some(TranscriptPagesChunk { pages, next: chunk.next }))
    })
    .await
    .map_err(err)?
}

/// Save the transcript the window built from the log up to event `upto`. Each page is a JSON text
#[tauri::command]
pub(crate) async fn save_transcript_pages(state: State<'_, AppState>, id: String, format: u32, upto: i64, pages: Vec<String>) -> CmdResult<bool> {
    let engine = state.engine.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if pages.iter().any(|p| serde_json::from_str::<serde::de::IgnoredAny>(p).is_err()) {
            return Err("invalid transcript page".into());
        }
        engine.store().save_transcript_pages(&id, &transcript_format(format), upto, &pages).map_err(err)
    })
    .await
    .map_err(err)?
}

/// Where a new session's worktree starts and what its branch is named after
#[derive(Debug, Default, serde::Deserialize)]
pub(crate) struct StartBranch {
    /// The branch to start from; None: the remote's default branch
    base: Option<String>,
    /// The text the branch is named after (the first prompt)
    hint: Option<String>,
}

#[tauri::command]
pub(crate) async fn start_session(
    state: State<'_, AppState>,
    profile: String,
    repo: String,
    title: String,
    worktree: bool,
    branch: Option<StartBranch>,
    created: tauri::ipc::Channel<SessionRecord>,
) -> CmdResult<SessionRecord> {
    let repo = PathBuf::from(expand_home(&repo));
    let StartBranch { base, hint: branch_hint } = branch.unwrap_or_default();
    let base = base.filter(|b| !b.trim().is_empty());
    state
        .engine
        .start_session_with_created(StartSession { profile, title, repo, worktree, base, branch_hint }, |record| {
            let _ = created.send(record.clone());
        })
        .await
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn reopen_session(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.reopen_session(&id).await.map_err(err)
}

/// Stop a session's agent now, as the idle timer would. Refused, saying why, mid-turn or with work still running
#[tauri::command]
pub(crate) async fn suspend_session(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.suspend_session(&id).await.map_err(err)
}

/// Reopen a suspended session's agent now (its next prompt would also do it)
#[tauri::command]
pub(crate) async fn resume_session(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.resume_session(&id).await.map_err(err)
}

/// Restart a session's agent and reopen its conversation, so it loads its MCP servers again
#[tauri::command]
pub(crate) async fn restart_session(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.restart_session(&id).await.map_err(err)
}

/// Start the session's agent over with an empty context, carrying a handoff note when there is one
#[tauri::command]
pub(crate) async fn reset_context(state: State<'_, AppState>, id: String, handoff: Option<String>) -> CmdResult<SessionRecord> {
    state.engine.reset_context(&id, handoff.as_deref()).await.map_err(err)
}

/// The handoff note the session's agent writes before its context is reset
#[tauri::command]
pub(crate) async fn write_handoff(state: State<'_, AppState>, id: String) -> CmdResult<String> {
    state.engine.write_handoff(&id).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn change_folder(state: State<'_, AppState>, id: String, path: String) -> CmdResult<SessionRecord> {
    state.engine.change_folder(&id, &expand_home(&path)).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn fork_session(state: State<'_, AppState>, id: String, new_worktree: bool) -> CmdResult<SessionRecord> {
    state.engine.fork_session(&id, new_worktree).await.map_err(err)
}

/// A new session that carries on `id`'s conversation from one of its messages (see plyfold-core's rewind)
#[tauri::command]
pub(crate) async fn rewind_session(
    state: State<'_, AppState>,
    id: String,
    turns: Vec<plyfold_core::rewind::RewindTurn>,
    tree: Option<String>,
    files: bool,
) -> CmdResult<SessionRecord> {
    state.engine.rewind_session(&id, &turns, tree.as_deref(), files).await.map_err(err)
}

/// A new session that carries on `id`'s conversation from one of its agent's replies, on `profile` (the session's own
/// when None; see plyfold-core's rewind)
#[tauri::command]
pub(crate) async fn fork_session_at(
    state: State<'_, AppState>,
    id: String,
    turns: Vec<plyfold_core::rewind::RewindTurn>,
    tree: Option<String>,
    profile: Option<String>,
) -> CmdResult<SessionRecord> {
    state.engine.fork_session_at(&id, &turns, tree.as_deref(), profile.as_deref()).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn start_chat(
    state: State<'_, AppState>,
    profile: String,
    title: String,
    created: tauri::ipc::Channel<SessionRecord>,
) -> CmdResult<SessionRecord> {
    state
        .engine
        .start_chat_with_created(&profile, &title, |record| {
            let _ = created.send(record.clone());
        })
        .await
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn open_side_chat(state: State<'_, AppState>, id: String) -> CmdResult<SessionRecord> {
    state.engine.open_side_chat(&id).await.map_err(err)
}

/// Sessions whose prompt waits for a usage limit to lift, and when it goes out (ms)
#[tauri::command]
pub(crate) fn scheduled_resumes(state: State<'_, AppState>) -> Vec<(String, i64)> {
    state.engine.scheduled_resumes()
}

#[tauri::command]
pub(crate) async fn resume_now(state: State<'_, AppState>, id: String) -> CmdResult<bool> {
    Ok(state.engine.resume_now(&id).await)
}

#[tauri::command]
pub(crate) fn cancel_resume(state: State<'_, AppState>, id: String) -> bool {
    state.engine.cancel_resume(&id)
}

/// Hand the session over to another profile in the same workspace (see Engine::hand_over)
#[tauri::command]
pub(crate) async fn hand_over(state: State<'_, AppState>, id: String, profile: String) -> CmdResult<SessionRecord> {
    state.engine.hand_over(&id, &profile).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn set_reviewer(state: State<'_, AppState>, id: String, profile: Option<String>) -> CmdResult<SessionRecord> {
    state.engine.set_reviewer(&id, profile.as_deref()).await.map_err(err)
}

/// Review the session's current diff now, even if it was reviewed already (None: there is no diff)
#[tauri::command]
pub(crate) async fn review_now(state: State<'_, AppState>, id: String) -> CmdResult<Option<String>> {
    state.engine.review(&id, None, true).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn close_side_chat(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.close_side_chat(&id).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn list_cli_sessions(state: State<'_, AppState>, profile: String, repo: String) -> CmdResult<Vec<CliSession>> {
    let repo = PathBuf::from(expand_home(&repo));
    state.engine.list_cli_sessions(&profile, &repo).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn adopt_cli_session(
    state: State<'_, AppState>,
    profile: String,
    repo: String,
    acp_session_id: String,
    title: String,
    worktree: bool,
    created: tauri::ipc::Channel<SessionRecord>,
) -> CmdResult<SessionRecord> {
    let repo = PathBuf::from(expand_home(&repo));
    state
        .engine
        .adopt_session_with_created(&profile, &repo, &acp_session_id, &title, worktree, |record| {
            let _ = created.send(record.clone());
        })
        .await
        .map_err(err)
}

#[tauri::command]
pub(crate) async fn close_session(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.close_session(&id).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn trash_session(state: State<'_, AppState>, id: String) -> CmdResult<SessionRecord> {
    state.engine.trash_session(&id).await.map_err(err)
}

#[tauri::command]
pub(crate) fn set_run_group(state: State<'_, AppState>, id: String, group: Option<String>) -> CmdResult<SessionRecord> {
    state.engine.set_run_group(&id, group.as_deref()).map_err(err)
}

#[tauri::command]
pub(crate) async fn arrange_session(state: State<'_, AppState>, id: String, pinned: bool, sort_rank: Option<f64>) -> CmdResult<SessionRecord> {
    blocking(&state, move |engine| engine.arrange_session(&id, pinned, sort_rank)).await
}

#[tauri::command]
pub(crate) async fn restore_session(state: State<'_, AppState>, id: String) -> CmdResult<SessionRecord> {
    blocking(&state, move |engine| engine.restore_session(&id)).await
}

#[tauri::command]
pub(crate) async fn empty_trash(state: State<'_, AppState>, remove_worktree: bool) -> CmdResult<plyfold_core::EmptiedTrash> {
    state.engine.empty_trash(remove_worktree).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn delete_session(state: State<'_, AppState>, id: String, remove_worktree: bool) -> CmdResult<Option<plyfold_worktree::KeptBranch>> {
    state.engine.delete_session(&id, remove_worktree).await.map_err(err)
}

/// The commits each session's branch holds that deleting its worktree and branch would keep the branch for
#[tauri::command]
pub(crate) async fn unmerged_commits(state: State<'_, AppState>, ids: Vec<String>) -> CmdResult<Vec<plyfold_core::UnmergedBranch>> {
    blocking(&state, move |engine| engine.unmerged_commits(&ids)).await
}

/// Entries walked before a worktree's size is given up as too costly to count
const SIZE_WALK_LIMIT: usize = 20_000;

/// The bytes each session's worktree takes, or None where counting would walk too many files (or the folder is gone)
#[tauri::command]
pub(crate) async fn worktree_sizes(state: State<'_, AppState>, ids: Vec<String>) -> CmdResult<Vec<(String, Option<u64>)>> {
    blocking(&state, move |engine| {
        let mut out = Vec::new();
        for id in ids {
            let rec = engine.store().get_session(&id)?;
            let size = rec.worktree_path.as_deref().and_then(|p| plyfold_worktree::disk_size(std::path::Path::new(p), SIZE_WALK_LIMIT));
            out.push((id, size));
        }
        Ok(out)
    })
    .await
}

#[tauri::command]
pub(crate) async fn prompt(
    state: State<'_, AppState>,
    id: String,
    text: String,
    attachments: Option<Vec<plyfold_core::Attachment>>,
    sender: String,
) -> CmdResult<()> {
    state.engine.prompt_from_window(&id, &text, &attachments.unwrap_or_default(), sender).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn steer_prompt(state: State<'_, AppState>, id: String, text: String, attachments: Vec<plyfold_core::Attachment>) -> CmdResult<bool> {
    state.engine.steer(&id, &text, &attachments).await.map_err(err)
}

#[tauri::command]
pub(crate) fn prepare_session_message(state: State<'_, AppState>, from: String, to: String, text: String) -> CmdResult<String> {
    state.engine.prepare_session_message(&from, &to, &text).map_err(err)
}

#[tauri::command]
pub(crate) async fn prepare_profile_task(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    from: String,
    mut profiles: Vec<plyfold_core::mailbox::MentionedProfile>,
    text: String,
) -> CmdResult<String> {
    // The window names the linked computer; the agent gets a handle for this one piece of work
    for p in &mut profiles {
        if let Some(pc) = p.computer.take() {
            p.computer = Some(crate::link::grant(&app, &from, &pc, &p.name).await?);
        }
    }
    state.engine.prepare_profile_task(&from, &profiles, &text).map_err(err)
}

/// Messages from other sessions that are waiting for their recipient: (recipient session, message)
#[tauri::command]
pub(crate) fn waiting_mail(state: State<'_, AppState>) -> Vec<(String, plyfold_core::mailbox::PendingMail)> {
    state.engine.waiting_mail()
}

#[tauri::command]
pub(crate) async fn send_mail_now(state: State<'_, AppState>, session: String, mail: String) -> CmdResult<()> {
    state.engine.send_mail_now(&session, &mail).await.map_err(err)
}

#[tauri::command]
pub(crate) fn drop_mail(state: State<'_, AppState>, session: String, mail: String) -> CmdResult<()> {
    state.engine.drop_mail(&session, &mail).map_err(err)
}

#[tauri::command]
pub(crate) async fn cancel(state: State<'_, AppState>, id: String) -> CmdResult<()> {
    state.engine.cancel(&id).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn cancel_subagent(state: State<'_, AppState>, id: String, subagent_id: String) -> CmdResult<()> {
    state.engine.cancel_subagent(&id, &subagent_id).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn answer_form(state: State<'_, AppState>, id: String, form_id: String, answer: plyfold_core::FormAnswer) -> CmdResult<()> {
    state.engine.answer_form(&id, &form_id, answer).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn respond_permission(state: State<'_, AppState>, id: String, permission_id: String, option_id: Option<String>) -> CmdResult<()> {
    state.engine.respond_permission(&id, &permission_id, option_id.as_deref()).await.map_err(err)
}

#[tauri::command]
pub(crate) async fn set_by_category(state: State<'_, AppState>, id: String, category: Category, value: String) -> CmdResult<()> {
    state.engine.set_by_category(&id, category, &value).await.map_err(err)
}

#[tauri::command]
pub(crate) fn get_approval_mode(state: State<'_, AppState>, id: String) -> ApprovalMode {
    state.engine.approval_mode(&id)
}

#[tauri::command]
pub(crate) async fn set_approval_mode(state: State<'_, AppState>, id: String, mode: ApprovalMode) -> CmdResult<()> {
    state.engine.set_approval_mode(&id, mode).await.map_err(err)
}

#[tauri::command]
pub(crate) fn session_info(state: State<'_, AppState>, id: String) -> Option<SessionInfo> {
    state.engine.session_info(&id)
}

/// Rename a session
#[tauri::command]
pub(crate) fn rename_session(state: State<'_, AppState>, id: String, title: String) -> CmdResult<()> {
    let title = title.trim();
    if title.is_empty() {
        return Err(plyfold_i18n::tr!(
            "名前が空です",
            "The name is empty",
            "名称为空",
            "El nombre está vacío",
            "O nome está vazio",
            "Le nom est vide",
            "이름이 비어 있습니다",
            "Имя не указано"
        ));
    }
    state.engine.store().rename_by_user(&id, title).map_err(err)?;
    if let Some(runtime) = &state.artifact {
        runtime.sync_session_renamed(&id, title);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn notify(app: tauri::AppHandle, notice: notifications::Notice) {
    notifications::post(&app, notice);
}

/// The number of things waiting on the person (permission requests, questions, workflow requests, errors), shown on
/// the app's icon; 0 clears it
#[tauri::command]
pub(crate) fn set_attention_badge(app: tauri::AppHandle, count: u32) {
    notifications::set_badge(&app, count);
}
