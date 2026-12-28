//! What a phone does with the list of sessions, and what its start and usage screens ask for. As in the window, moving
//! to the trash can be undone; deleting for good has no way in here.

use std::path::Path;
use std::sync::Arc;

use axum::Json;
use axum::extract::{Query, State as Shared};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use plyfold_core::{CoreError, Engine};
use plyfold_store::SessionRecord;
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::Manager;

use crate::AppState;
use crate::remote::{Remote, act, folder_id, folders, refused, visible};

/// Long enough for any name worth reading in a list
const MAX_NAME: usize = 200;
/// The latest ones; the rest are on the computer
const MAX_TRASH: usize = 200;
const MAX_BRANCHES: usize = 1000;

pub(crate) fn routes() -> axum::Router<Arc<Remote>> {
    axum::Router::new()
        .route("/api/session", post(session))
        .route("/api/trash", get(trash))
        .route("/api/branches", get(branches))
        .route("/api/usage", get(usage))
}

#[derive(Deserialize)]
struct SessionBody {
    session: String,
    #[serde(flatten)]
    act: SessionAct,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "act", rename_all = "snake_case")]
enum SessionAct {
    Rename { title: String },
    Pin { on: bool },
    Trash,
    Restore,
}

/// Sessions a phone may take out of the trash: the ones it would list again
fn restorable(s: &SessionRecord) -> bool {
    s.trashed_at.is_some() && s.side_of.is_none() && !s.review
}

/// A name as it is kept: one line, or None when nothing is left of it
fn name_of(typed: &str) -> Option<String> {
    let name: String = typed.split_whitespace().collect::<Vec<_>>().join(" ").chars().take(MAX_NAME).collect();
    (!name.is_empty()).then_some(name)
}

async fn session(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<SessionBody>) -> Response {
    if let Err(status) = remote.operates(&headers) {
        return status.into_response();
    }
    let Ok(record) = remote.engine().store().get_session(&body.session) else { return StatusCode::NOT_FOUND.into_response() };
    let there = if body.act == SessionAct::Restore { restorable(&record) } else { visible(&record) };
    if !there {
        return StatusCode::NOT_FOUND.into_response();
    }
    let engine = remote.engine().clone();
    match body.act {
        SessionAct::Rename { title } => {
            let Some(name) = name_of(&title) else { return StatusCode::BAD_REQUEST.into_response() };
            let app = remote.app().clone();
            act(async move {
                engine.rename_session(&record.id, &name)?;
                if let Some(runtime) = app.try_state::<AppState>().and_then(|s| s.artifact.clone()) {
                    runtime.sync_session_renamed(&record.id, &name);
                }
                Ok(())
            })
            .await
        }
        // It keeps the place it was given by hand
        SessionAct::Pin { on } => act(async move { engine.arrange_session(&record.id, on, record.sort_rank).map(|_| ()) }).await,
        SessionAct::Trash => act(async move { engine.trash_session(&record.id).await.map(|_| ()) }).await,
        SessionAct::Restore => act(async move { engine.restore_session(&record.id).map(|_| ()) }).await,
    }
}

/// What is in the trash, the latest first
async fn trash(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap) -> Response {
    if let Err(status) = remote.operates(&headers) {
        return status.into_response();
    }
    let engine = remote.engine().clone();
    let found = tauri::async_runtime::spawn_blocking(move || trashed(&engine));
    match found.await {
        Ok(Ok(found)) => Json(found).into_response(),
        Ok(Err(error)) => refused(&error),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

fn trashed(engine: &Engine) -> Result<Vec<Value>, CoreError> {
    let mut all: Vec<_> = engine.store().list_sessions()?.into_iter().filter(restorable).collect();
    all.sort_by_key(|s| std::cmp::Reverse(s.trashed_at));
    all.truncate(MAX_TRASH);
    let folder = |s: &SessionRecord| {
        let path = s.repo_path.as_deref().filter(|_| !s.chat)?;
        path.rsplit(['/', '\\']).find(|p| !p.is_empty()).map(str::to_string)
    };
    Ok(all.iter().map(|s| json!({ "id": s.id, "title": s.title, "agent": s.agent, "folder": folder(s), "trashed_at": s.trashed_at })).collect())
}

#[derive(Deserialize)]
struct BranchesQuery {
    folder: String,
    /// Ask the remote for its latest first
    #[serde(default)]
    fetch: bool,
}

/// The branches a session's worktree can start from
async fn branches(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Query(query): Query<BranchesQuery>) -> Response {
    if let Err(status) = remote.operates(&headers) {
        return status.into_response();
    }
    let engine = remote.engine().clone();
    let found = tauri::async_runtime::spawn_blocking(move || {
        let Some(path) = folder_of(&engine, &query.folder) else { return Ok(None) };
        engine.start_branches(Path::new(&path), query.fetch).map(Some)
    });
    match found.await {
        Ok(Ok(Some(mut found))) => {
            found.local.truncate(MAX_BRANCHES);
            found.remote.truncate(MAX_BRANCHES);
            Json(json!({ "default": found.default, "current": found.current, "local": found.local, "remote": found.remote })).into_response()
        }
        Ok(Ok(None)) => StatusCode::NOT_FOUND.into_response(),
        Ok(Err(error)) => refused(&error),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// The folder a phone names by its id
pub(crate) fn folder_of(engine: &Engine, id: &str) -> Option<String> {
    folders(engine).into_iter().find(|p| folder_id(p) == id)
}

/// The branch to start from as the phone named it: only one that is there, so nothing else gets to git
pub(crate) fn known_branch(engine: &Engine, folder: &str, base: Option<String>) -> Result<Option<String>, CoreError> {
    let Some(base) = base else { return Ok(None) };
    let there = engine.start_branches(Path::new(folder), false)?;
    if there.local.contains(&base) || there.remote.contains(&base) {
        return Ok(Some(base));
    }
    Err(CoreError::Io(std::io::ErrorKind::NotFound.into()))
}

#[derive(Deserialize)]
struct UsageQuery {
    profile: String,
}

/// How much of its plan's limits a profile has used. This starts the agent's CLI, so a phone asks only when someone looks
async fn usage(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Query(query): Query<UsageQuery>) -> Response {
    if let Err(status) = remote.operates(&headers) {
        return status.into_response();
    }
    let Some(state) = remote.app().try_state::<AppState>() else { return StatusCode::SERVICE_UNAVAILABLE.into_response() };
    if !state.config.read().unwrap().profiles.contains_key(&query.profile) {
        return StatusCode::NOT_FOUND.into_response();
    }
    Json(remote.engine().profile_quota(&query.profile).await).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_phone_does_with_a_session_is_understood() {
        let read = |text: &str| serde_json::from_str::<SessionBody>(text).map(|b| b.act);
        assert_eq!(read(r#"{"session":"a","act":"rename","title":"New"}"#).unwrap(), SessionAct::Rename { title: "New".into() });
        assert_eq!(read(r#"{"session":"a","act":"pin","on":true}"#).unwrap(), SessionAct::Pin { on: true });
        assert_eq!(read(r#"{"session":"a","act":"trash"}"#).unwrap(), SessionAct::Trash);
        assert_eq!(read(r#"{"session":"a","act":"restore"}"#).unwrap(), SessionAct::Restore);
        // There is no deleting for good from a phone
        for other in ["delete", "empty_trash", "merge", "push"] {
            assert!(read(&format!(r#"{{"session":"a","act":"{other}"}}"#)).is_err(), "{other}");
        }
    }

    #[test]
    fn a_name_is_one_line_and_not_empty() {
        assert_eq!(name_of("  Fix\n the   list "), Some("Fix the list".into()));
        assert_eq!(name_of(" \n\t"), None);
        assert_eq!(name_of(&"あ".repeat(500)).unwrap().chars().count(), MAX_NAME);
    }
}
