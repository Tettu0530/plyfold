//! Git work for a session: diffs, commits, merges, branches, remotes and pull requests

use std::sync::LazyLock;
use std::sync::atomic::{AtomicU64, Ordering};

use plyfold_worktree::Diff;
use serde::Serialize;

use crate::{CmdResult, Host, blocking, err, expand_home, single_flight};

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub(crate) enum DiffScope {
    Working,
    Session,
    Branch { target: String },
    Turn { before: String, after: String },
}

static DIFFS: LazyLock<single_flight::SingleFlight<Diff>> = LazyLock::new(single_flight::SingleFlight::new);

static DIFF_STATS: LazyLock<single_flight::SingleFlight<plyfold_worktree::DiffStats>> = LazyLock::new(single_flight::SingleFlight::new);

static DIFF_SNAPSHOTS: LazyLock<single_flight::SingleFlight<(String, Diff)>> = LazyLock::new(single_flight::SingleFlight::new);

/// The Git pane and the pane header both read a session's git info on focus and on each change
static GIT_INFOS: LazyLock<single_flight::SingleFlight<plyfold_worktree::remote::GitInfo>> = LazyLock::new(single_flight::SingleFlight::new);

/// Counts the git changes made from the window or a phone (commit, push, pull…), so a git info read that starts after one
/// never joins a read that started before it
static GIT_WRITES: AtomicU64 = AtomicU64::new(0);

/// Run a command that changes a checkout or its remote, then move GIT_WRITES on
pub(crate) async fn git_write<T>(work: impl std::future::Future<Output = T>) -> T {
    let out = work.await;
    GIT_WRITES.fetch_add(1, Ordering::SeqCst);
    out
}

pub(crate) async fn session_diff(
    state: &Host,
    id: String,
    scope: Option<DiffScope>,
    options: Option<plyfold_worktree::DiffOptions>,
    generation: Option<String>,
) -> CmdResult<Diff> {
    let options = options.unwrap_or_default();
    let generation = generation.unwrap_or_default();
    let view = match scope {
        Some(DiffScope::Branch { target }) => plyfold_core::DiffView::Branch(target),
        Some(DiffScope::Working) => plyfold_core::DiffView::Working,
        Some(DiffScope::Session) => plyfold_core::DiffView::Session,
        Some(DiffScope::Turn { before, after }) => plyfold_core::DiffView::Turn { before, after },
        None => plyfold_core::DiffView::All,
    };
    let key = format!("{id}\0{view:?}\0{}\0{generation}", options.ignore_whitespace);
    DIFFS.run(key, || blocking(state, move |e| e.view_diff(&id, view, options))).await
}

pub(crate) async fn session_diff_stats(state: &Host, id: String, working_only: bool, generation: Option<String>) -> CmdResult<plyfold_worktree::DiffStats> {
    let generation = generation.unwrap_or_default();
    DIFF_STATS.run(format!("{id}\0{working_only}\0{generation}"), || blocking(state, move |e| e.diff_stats(&id, working_only))).await
}

pub(crate) async fn candidate_diff_snapshot(state: &Host, id: String, generation: Option<String>) -> CmdResult<(String, Diff)> {
    DIFF_SNAPSHOTS.run(format!("{id}\0{}", generation.unwrap_or_default()), || blocking(state, move |e| e.candidate_diff_snapshot(&id))).await
}

pub(crate) async fn diff_branches(state: &Host, id: String) -> CmdResult<(Option<String>, Vec<plyfold_worktree::history::Branch>)> {
    blocking(state, move |e| e.diff_branches(&id)).await
}

/// Rename the session's branch while it has not been pushed
pub(crate) async fn rename_branch(state: &Host, id: String, name: String) -> CmdResult<String> {
    git_write(blocking(state, move |e| e.rename_branch(&id, &name))).await
}

/// The branches a new session in this folder can start from, with the default one. With `fetch`, the remote is fetched
/// first (briefly; offline it is skipped)
pub(crate) async fn start_branches(state: &Host, path: String, fetch: bool) -> CmdResult<plyfold_worktree::start::StartBranches> {
    let path = std::path::PathBuf::from(expand_home(&path));
    blocking(state, move |e| e.start_branches(&path, fetch)).await
}

/// What the repository around a folder would have git run, when the person has to trust it first (None: it can be used)
pub(crate) async fn untrusted_repo(state: &Host, path: String) -> CmdResult<Option<plyfold_core::UntrustedRepo>> {
    let path = std::path::PathBuf::from(expand_home(&path));
    blocking(state, move |e| e.untrusted_repo(&path)).await
}

/// The person trusts the repository around a folder. Only the window calls this, here or on a linked computer
pub(crate) async fn trust_repo(state: &Host, path: String) -> CmdResult<()> {
    let path = std::path::PathBuf::from(expand_home(&path));
    blocking(state, move |e| e.trust_repo(&path)).await
}

pub(crate) async fn worktree_status(state: &Host, id: String) -> CmdResult<plyfold_worktree::WtStatus> {
    blocking(state, move |e| e.worktree_status(&id)).await
}

pub(crate) async fn commit_session(state: &Host, id: String, message: String, paths: Option<Vec<String>>) -> CmdResult<String> {
    git_write(blocking(state, move |e| e.commit_paths(&id, &message, paths.as_deref()))).await
}

#[derive(Serialize)]
pub(crate) struct MergeResult {
    target: String,
    /// The worktree was cleaned up according to the settings
    cleaned: bool,
    history_error: Option<String>,
    cleanup_error: Option<String>,
}

pub(crate) async fn merge_session(state: &Host, id: String, comparison: Option<plyfold_store::ComparisonRecord>) -> CmdResult<MergeResult> {
    git_write(merge(state, id, None, comparison)).await
}

/// `shown`: the target the person was asked about, where that was a while ago
pub(crate) async fn merge(state: &Host, id: String, shown: Option<String>, comparison: Option<plyfold_store::ComparisonRecord>) -> CmdResult<MergeResult> {
    if let Some(record) = &comparison {
        let session = state.engine.store().get_session(&id).map_err(err)?;
        if record.taken_session.as_deref() != Some(id.as_str()) || session.run_group.as_deref() != Some(record.run_group.as_str()) {
            return Err(plyfold_i18n::tr!(
                "採用対象のセッションが比較の記録と一致しません",
                "The selected session does not match the comparison record",
                "所选会话与比较记录不匹配",
                "La sesión seleccionada no coincide con el registro de comparación",
                "A sessão selecionada não corresponde ao registro de comparação",
                "La session sélectionnée ne correspond pas à l'enregistrement de comparaison",
                "선택된 세션이 비교 기록과 일치하지 않습니다",
                "Выбранный сеанс не соответствует записям для сравнения"
            ));
        }
    }
    // Plugins' before_merge hooks may stop it
    let target = state.engine.merge_checked(&id, shown.as_deref()).await.map_err(err)?;
    // Snapshot supplied by Compare before committing or cleaning up the candidate's worktree.
    let history_error = comparison.as_ref().and_then(|record| state.engine.store().save_comparison(record).err()).map(err);
    if let Some(record) = &comparison {
        state.engine.compare_ended(record);
    }
    let cleanup = state.settings.read().unwrap().cleanup_after_merge;
    let mut cleanup_error = None;
    let cleaned = if cleanup {
        match state.engine.cleanup_worktree(&id).await {
            Ok(cleaned) => cleaned,
            Err(e) => {
                let message = plyfold_i18n::tr!(
                    "{target} にマージしましたが、クリーンアップに失敗しました: {e}",
                    "Merged into {target}, but cleanup failed: {e}",
                    "已合并到 {target}，但清理失败：{e}",
                    "Se fusionó en {target}, pero falló la limpieza: {e}",
                    "Mesclado em {target}, mas a limpeza falhou: {e}",
                    "Fusionné dans {target}, mais le nettoyage a échoué : {e}",
                    "{target}과 병합되었지만, 정리 작업이 실패했습니다: {e}",
                    "Слияние прошла успешно в {target}, но процедура очистки не удалась: {e}"
                );
                if comparison.is_none() {
                    return Err(message);
                }
                cleanup_error = Some(message);
                false
            }
        }
    } else {
        false
    };
    Ok(MergeResult { target, cleaned, history_error, cleanup_error })
}

pub(crate) async fn git_info(state: &Host, id: String, original: Option<bool>, generation: Option<String>) -> CmdResult<plyfold_worktree::remote::GitInfo> {
    let original = original == Some(true);
    let key = format!("{id}\0{original}\0{}\0{}", GIT_WRITES.load(Ordering::SeqCst), generation.unwrap_or_default());
    GIT_INFOS.run(key, || blocking(state, move |e| if original { e.git_original_info(&id) } else { e.git_info(&id) })).await
}

pub(crate) async fn git_history(state: &Host, id: String) -> CmdResult<plyfold_worktree::history::History> {
    blocking(state, move |e| e.git_history(&id)).await
}

pub(crate) async fn git_checkout(state: &Host, id: String, target: plyfold_worktree::history::Checkout) -> CmdResult<()> {
    git_write(blocking(state, move |e| e.git_checkout(&id, target))).await
}

pub(crate) async fn git_fetch(state: &Host, id: String) -> CmdResult<()> {
    git_write(blocking(state, move |e| e.git_fetch(&id))).await
}

pub(crate) async fn git_push(state: &Host, id: String) -> CmdResult<String> {
    git_write(blocking(state, move |e| e.git_push(&id))).await
}

pub(crate) async fn git_pull(state: &Host, id: String) -> CmdResult<()> {
    git_write(blocking(state, move |e| e.git_pull(&id))).await
}

/// Pull with rebase, then push (a branch both sides moved on). A conflict in a session's worktree is left in place
pub(crate) async fn git_sync(state: &Host, id: String) -> CmdResult<plyfold_core::SyncOutcome> {
    git_write(blocking(state, move |e| e.git_sync(&id, None))).await
}

/// Abort the merge or rebase that stopped in the session's folder
pub(crate) async fn git_abort(state: &Host, id: String) -> CmdResult<()> {
    git_write(blocking(state, move |e| e.git_abort(&id))).await
}

/// A commit message for the uncommitted changes, written by the session's agent in a turn kept out of the transcript
pub(crate) async fn commit_message(state: &Host, id: String) -> CmdResult<String> {
    state.engine.commit_message(&id).await.map_err(err)
}

pub(crate) async fn pull_request(state: &Host, id: String) -> CmdResult<Option<plyfold_worktree::remote::PullRequest>> {
    blocking(state, move |e| e.pull_request(&id)).await
}

/// The end of the log of a failed job of GitHub Actions
pub(crate) async fn check_log(state: &Host, id: String, pr: String, job: u64) -> CmdResult<plyfold_worktree::pr::CheckLog> {
    blocking(state, move |e| e.check_log(&id, &pr, job)).await
}

/// The review comments and the conversation of a PR
pub(crate) async fn pr_feedback(state: &Host, id: String, pr: String) -> CmdResult<plyfold_worktree::pr::Feedback> {
    blocking(state, move |e| e.pr_feedback(&id, &pr)).await
}

/// Link a PR to the session by number or URL, or none. Kept with the session; GitHub hears nothing of it
pub(crate) async fn set_pull_request(state: &Host, id: String, reference: Option<String>) -> CmdResult<plyfold_store::SessionRecord> {
    blocking(state, move |e| e.link_pull_request(&id, reference.as_deref())).await
}

/// Push the session's branch and open a PR. Plugins' pr_create hooks may set the title and body; what they leave
/// unset comes from the given title and body (the comparison view drafts them), then the defaults
pub(crate) async fn create_pr(state: &Host, id: String, title: Option<String>, body: Option<String>) -> CmdResult<String> {
    let draft = plyfold_core::hooks::PrDraft { title, body };
    git_write(state.engine.create_pr_checked(&id, draft)).await.map_err(err)
}

/// Whether a PR can be opened from the session's folder: gh installed, an origin, and gh signed in to its host
pub(crate) async fn gh_status(state: &Host, id: String) -> CmdResult<plyfold_worktree::remote::GhStatus> {
    blocking(state, move |e| e.gh_status(&id)).await
}

pub(crate) async fn discard_session_changes(state: &Host, id: String) -> CmdResult<()> {
    git_write(blocking(state, move |e| e.discard(&id))).await
}

/// Whether a folder is inside a git repository (a folder that is not one has no worktree, Git view, review or comparison)
pub(crate) async fn folder_is_git(_: &Host, path: String) -> CmdResult<bool> {
    // `~/…` as the folder picker lists it
    let path = std::path::PathBuf::from(expand_home(&path));
    Ok(tokio::task::spawn_blocking(move || plyfold_worktree::repo_root(&path).is_ok()).await.unwrap_or(false))
}

/// Make a folder that is not yet a repository one (`git init` and an empty first commit)
pub(crate) async fn init_git(state: &Host, path: String) -> CmdResult<()> {
    let path = std::path::PathBuf::from(expand_home(&path));
    blocking(state, move |e| e.init_repo(&path)).await
}
