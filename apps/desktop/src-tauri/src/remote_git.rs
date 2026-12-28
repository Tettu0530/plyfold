//! Git from a phone with full access: how a session's branch stands, and what the window's Git pane does with it. A push
//! or a merge reaches other people, so the phone asks before each, and says here what it asked about.

use std::sync::Arc;

use axum::Json;
use axum::extract::{DefaultBodyLimit, Query, State as Shared};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use plyfold_core::{CoreError, Engine};
use serde::Deserialize;
use serde_json::{Value, json};
use tauri::Manager;

use crate::AppState;
use crate::commands::git::{git_write, merge};
use crate::remote::{Remote, refused};

/// Characters of a commit message
const MAX_MESSAGE: usize = 20_000;
const MAX_BODY: usize = 128 * 1024;

pub(crate) fn routes() -> axum::Router<Arc<Remote>> {
    axum::Router::new()
        .route("/api/git", get(state).post(change).layer(DefaultBodyLimit::max(MAX_BODY)))
        .route("/api/git/pr", get(pull_request))
        .route("/api/git/message", post(message))
}

#[derive(Deserialize)]
struct Of {
    session: String,
}

#[derive(Deserialize)]
struct ChangeBody {
    session: String,
    #[serde(flatten)]
    act: GitAct,
}

#[derive(Debug, PartialEq, Deserialize)]
#[serde(tag = "act", rename_all = "snake_case")]
enum GitAct {
    Commit {
        message: String,
    },
    Fetch,
    Pull,
    Push,
    Sync,
    Pr {
        title: String,
    },
    /// Into this branch, which the person was shown
    Merge {
        target: String,
    },
    Abort,
}

/// Why something did not happen, as the phone is told
enum Problem {
    Core(CoreError),
    Said(String),
}

impl From<CoreError> for Problem {
    fn from(error: CoreError) -> Self {
        Self::Core(error)
    }
}

impl IntoResponse for Problem {
    fn into_response(self) -> Response {
        match self {
            Self::Core(error) => refused(&error),
            Self::Said(message) => (StatusCode::CONFLICT, Json(json!({ "reason": "failed", "message": message }))).into_response(),
        }
    }
}

/// Run it to its end, even if the phone goes away meanwhile, and answer with what came of it
async fn answer(work: impl Future<Output = Result<Value, Problem>> + Send + 'static) -> Response {
    match tauri::async_runtime::spawn(work).await {
        Ok(Ok(value)) => Json(value).into_response(),
        Ok(Err(problem)) => problem.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// Git waits for the disk and the network
async fn blocking<T: Send + 'static>(engine: &Engine, work: impl FnOnce(&Engine) -> Result<T, CoreError> + Send + 'static) -> Result<T, Problem> {
    let engine = engine.clone();
    match tauri::async_runtime::spawn_blocking(move || work(&engine)).await {
        Ok(done) => Ok(done?),
        Err(error) => Err(Problem::Said(error.to_string())),
    }
}

/// The branch and, for a session with its own worktree, what of it is still to be merged. Null: the session has no
/// repository
async fn state(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Query(of): Query<Of>) -> Response {
    if let Err(status) = remote.full(&headers, &of.session) {
        return status.into_response();
    }
    let engine = remote.engine().clone();
    let cleans = remote.app().try_state::<AppState>().is_some_and(|s| s.settings.read().unwrap().cleanup_after_merge);
    answer(async move {
        blocking(&engine, move |engine| {
            let record = engine.store().get_session(&of.session)?;
            let repo = record.repo_path.as_deref().filter(|_| !record.chat);
            if repo.is_none_or(|path| plyfold_worktree::repo_root(std::path::Path::new(path)).is_err()) {
                return Ok(Value::Null);
            }
            let info = engine.git_info(&of.session)?;
            // Read again: a worktree that is gone is noticed just above
            let record = engine.store().get_session(&of.session)?;
            let worktree = record.worktree_path.is_some().then(|| engine.worktree_status(&of.session)).transpose()?;
            Ok(json!({ "info": info, "worktree": worktree, "branch": record.branch, "started_from": record.base_branch, "cleans": cleans }))
        })
        .await
    })
    .await
}

/// The branch's pull request, or null. Asked apart from the rest: the host takes a while to answer
async fn pull_request(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Query(of): Query<Of>) -> Response {
    if let Err(status) = remote.full(&headers, &of.session) {
        return status.into_response();
    }
    let engine = remote.engine().clone();
    answer(async move { Ok(json!(blocking(&engine, move |engine| engine.pull_request(&of.session)).await?)) }).await
}

/// A commit message written by the session's agent
async fn message(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(of): Json<Of>) -> Response {
    if let Err(status) = remote.full(&headers, &of.session) {
        return status.into_response();
    }
    let engine = remote.engine().clone();
    answer(async move { Ok(json!({ "message": engine.commit_message(&of.session).await? })) }).await
}

async fn change(Shared(remote): Shared<Arc<Remote>>, headers: HeaderMap, Json(body): Json<ChangeBody>) -> Response {
    if let Err(status) = remote.full(&headers, &body.session) {
        return status.into_response();
    }
    let ChangeBody { session, act } = body;
    match &act {
        GitAct::Commit { message } if message.trim().is_empty() || message.chars().count() > MAX_MESSAGE => return StatusCode::BAD_REQUEST.into_response(),
        GitAct::Pr { title } if title.trim().is_empty() => return StatusCode::BAD_REQUEST.into_response(),
        _ => {}
    }
    let (engine, app) = (remote.engine().clone(), remote.app().clone());
    answer(async move {
        let done = git_write(run(&engine, &app, session, act)).await;
        // The window reads the branch again, also when only part of it went through
        let _ = tauri::Emitter::emit_to(&app, "main", "git", ());
        done
    })
    .await
}

async fn run(engine: &Engine, app: &tauri::AppHandle, id: String, act: GitAct) -> Result<Value, Problem> {
    match act {
        GitAct::Commit { message } => blocking(engine, move |e| Ok(json!({ "hash": e.commit(&id, message.trim())? }))).await,
        GitAct::Fetch => blocking(engine, move |e| e.git_fetch(&id).map(|()| json!({}))).await,
        GitAct::Pull => blocking(engine, move |e| e.git_pull(&id).map(|()| json!({}))).await,
        GitAct::Push => blocking(engine, move |e| Ok(json!({ "upstream": e.git_push(&id)? }))).await,
        GitAct::Sync => blocking(engine, move |e| Ok(json!(e.git_sync(&id)?))).await,
        GitAct::Abort => blocking(engine, move |e| e.git_abort(&id).map(|()| json!({}))).await,
        GitAct::Pr { title } => {
            let draft = plyfold_core::hooks::PrDraft { title: Some(title.trim().into()), body: None };
            Ok(json!({ "url": engine.create_pr_checked(&id, draft).await? }))
        }
        GitAct::Merge { target } => {
            let of = id.clone();
            let now = blocking(engine, move |e| Ok(e.worktree_status(&of)?.target)).await?;
            if now.as_deref() != Some(target.as_str()) {
                return Err(Problem::Said(moved(&target, now.as_deref())));
            }
            let Some(state) = app.try_state::<AppState>() else { return Err(Problem::Said("Plyfold is closing".into())) };
            Ok(json!(merge(&state, id, None).await.map_err(Problem::Said)?))
        }
    }
}

/// The branch to merge into is another one than the phone showed
fn moved(shown: &str, now: Option<&str>) -> String {
    let now = now.unwrap_or("—");
    plyfold_i18n::tr!(
        "マージ先が {shown} から {now} に変わっています。確認してからもう一度マージしてください",
        "The branch to merge into changed from {shown} to {now}. Check it, then merge again",
        "合并目标已从 {shown} 变为 {now}。请确认后再次合并",
        "La rama de destino cambió de {shown} a {now}. Compruébala y vuelve a fusionar",
        "A branch de destino mudou de {shown} para {now}. Confira e faça o merge novamente",
        "La branche cible est passée de {shown} à {now}. Vérifiez-la, puis fusionnez à nouveau",
        "병합 대상이 {shown}에서 {now}(으)로 바뀌었습니다. 확인한 뒤 다시 병합하세요",
        "Целевая ветка сменилась с {shown} на {now}. Проверьте её и выполните слияние ещё раз"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_a_phone_does_with_a_branch_is_understood() {
        let read = |text: &str| serde_json::from_str::<ChangeBody>(text).map(|b| b.act);
        assert_eq!(read(r#"{"session":"a","act":"commit","message":"Fix"}"#).unwrap(), GitAct::Commit { message: "Fix".into() });
        assert_eq!(read(r#"{"session":"a","act":"merge","target":"main"}"#).unwrap(), GitAct::Merge { target: "main".into() });
        assert_eq!(read(r#"{"session":"a","act":"push"}"#).unwrap(), GitAct::Push);
        // A merge says what it goes into, and throwing work away has no way in from a phone
        for other in [r#""merge""#, r#""commit""#, r#""discard""#, r#""checkout","branch":"main""#, r#""rename","name":"x""#, r#""force_push""#] {
            assert!(read(&format!(r#"{{"session":"a","act":{other}}}"#)).is_err(), "{other}");
        }
    }
}
