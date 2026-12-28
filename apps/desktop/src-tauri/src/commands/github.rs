//! Starting a session from a GitHub link: what it points at, the clone, and the branch to start from (see
//! plyfold_worktree::github)

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};

use plyfold_worktree::github::{self, Entry, Item, Link, ListKind, Progress, RepoEntry};
use serde::Serialize;
use tauri::{AppHandle, Emitter as _, State};

use crate::{AppState, CmdResult, blocking, dirs, err};

const EVENT: &str = "github-clone";

/// What a link points at, as far as this computer can tell
#[derive(Serialize)]
pub(crate) struct GithubLink {
    #[serde(flatten)]
    link: Link,
    /// A clone that is already here, which is used as it is
    existing: Option<String>,
    /// Where a new clone would go
    dest: String,
    /// `dest`, written with ~
    dest_label: String,
}

#[derive(Clone, Serialize)]
struct CloneProgress {
    id: String,
    #[serde(flatten)]
    progress: Progress,
}

/// The clones under way, by the draft that asked for them
static CLONES: LazyLock<Mutex<HashMap<String, Arc<AtomicBool>>>> = LazyLock::new(Default::default);

fn home() -> PathBuf {
    std::env::home_dir().unwrap_or_default()
}

/// The folder clones go to: the one from Settings, else ~/Plyfold
fn clone_folder(setting: &str) -> PathBuf {
    match setting.trim() {
        "" => home().join("Plyfold"),
        dir => dirs::expand(dir, &home()),
    }
}

fn parse(link: &str) -> CmdResult<Link> {
    github::parse_link(link).ok_or_else(|| {
        plyfold_i18n::tr!(
            "GitHub のリポジトリ、ブランチ、プルリクエスト、Issue のリンクを入れてください",
            "Enter a link to a GitHub repository, branch, pull request or issue",
            "请输入 GitHub 仓库、分支、拉取请求或 Issue 的链接",
            "Introduce un enlace a un repositorio, una rama, un pull request o un issue de GitHub",
            "Insira um link para um repositório, uma branch, um pull request ou uma issue do GitHub",
            "Saisissez un lien vers un dépôt, une branche, une pull request ou une issue GitHub",
            "GitHub 저장소, 브랜치, 풀 리퀘스트 또는 이슈 링크를 입력하세요",
            "Введите ссылку на репозиторий, ветку, pull request или issue на GitHub"
        )
    })
}

/// `folder` is the one the draft is set to: when it is a clone of the link's repository, that one is used
#[tauri::command]
pub(crate) async fn github_link(state: State<'_, AppState>, link: String, folder: Option<String>) -> CmdResult<GithubLink> {
    let link = parse(&link)?;
    let dest = github::destination(&clone_folder(&state.settings.read().unwrap().clone_dir), &link);
    blocking(&state, move |e| {
        let own = folder.filter(|f| link.is_cloned_at(&dirs::expand(f, &home())));
        let existing = match own {
            Some(found) => Some(found),
            None => {
                let known = e.known_repos()?.into_iter().map(|p| dirs::expand(&p, &home()));
                known.chain([dest.clone()]).find(|dir| dir.is_dir() && link.is_cloned_at(dir)).map(|p| p.to_string_lossy().into_owned())
            }
        };
        Ok(GithubLink { existing, dest_label: dirs::shorten(&dest, &home()), dest: dest.to_string_lossy().into_owned(), link })
    })
    .await
}

/// The issue or pull request a link points at (None for a repository or a branch)
#[tauri::command]
pub(crate) async fn github_item(link: String) -> CmdResult<Option<Item>> {
    let link = parse(&link)?;
    tauri::async_runtime::spawn_blocking(move || github::read_item(&link)).await.map_err(err)?.map_err(err)
}

/// The person's repositories, to choose one from
#[tauri::command]
pub(crate) async fn github_repos() -> CmdResult<Vec<RepoEntry>> {
    tauri::async_runtime::spawn_blocking(github::list_repos).await.map_err(err)?.map_err(err)
}

/// `owner/name` of the repository a folder is a clone of, when it is on GitHub
#[tauri::command]
pub(crate) async fn github_repo_of(path: String) -> CmdResult<Option<String>> {
    tauri::async_runtime::spawn_blocking(move || github::repo_of(&dirs::expand(&path, &home()))).await.map_err(err)
}

/// The issues, pull requests or branches of a repository (`owner/name`)
#[tauri::command]
pub(crate) async fn github_list(repo: String, kind: ListKind, query: String) -> CmdResult<Vec<Entry>> {
    let link = parse(&format!("https://github.com/{repo}"))?;
    tauri::async_runtime::spawn_blocking(move || github::list(&link, kind, &query)).await.map_err(err)?.map_err(err)
}

/// Clone the link's repository into the folder for clones. Returns where it is
#[tauri::command]
pub(crate) async fn github_clone(app: AppHandle, state: State<'_, AppState>, id: String, link: String) -> CmdResult<String> {
    let link = parse(&link)?;
    let dest = github::destination(&clone_folder(&state.settings.read().unwrap().clone_dir), &link);
    let stop = Arc::new(AtomicBool::new(false));
    if let Some(before) = CLONES.lock().unwrap().insert(id.clone(), stop.clone()) {
        before.store(true, Ordering::Relaxed);
    }
    let (at, by, asked) = (dest.clone(), id.clone(), stop.clone());
    let done = tauri::async_runtime::spawn_blocking(move || {
        github::clone(&link, &at, &asked, |progress| {
            let _ = app.emit(EVENT, CloneProgress { id: by.clone(), progress });
        })
    })
    .await;
    let mut clones = CLONES.lock().unwrap();
    if clones.get(&id).is_some_and(|s| Arc::ptr_eq(s, &stop)) {
        clones.remove(&id);
    }
    drop(clones);
    done.map_err(err)?.map_err(err)?;
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub(crate) fn github_cancel_clone(id: String) {
    if let Some(stop) = CLONES.lock().unwrap().get(&id) {
        stop.store(true, Ordering::Relaxed);
    }
}

/// Clones do not outlive the app: stop them, and give them a moment to remove what they had
pub(crate) fn stop_clones() {
    for _ in 0..20 {
        let clones = CLONES.lock().unwrap();
        if clones.is_empty() {
            return;
        }
        clones.values().for_each(|stop| stop.store(true, Ordering::Relaxed));
        drop(clones);
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
}

/// A repository that is ready to start from
#[derive(Serialize)]
pub(crate) struct GithubStart {
    /// The branch the session starts from (None: the default one)
    base: Option<String>,
    /// The command that installs its dependencies, when it has none set up yet
    setup: Option<String>,
}

/// Bring in what the link names, in a clone the person may use
#[tauri::command]
pub(crate) async fn github_start(state: State<'_, AppState>, path: String, link: String, head: Option<String>) -> CmdResult<GithubStart> {
    let link = parse(&link)?;
    blocking(&state, move |e| {
        let dir = Path::new(&path);
        e.check_repo(dir)?;
        let base = github::start_from(dir, &link, head.as_deref())?;
        // A repository that says itself how it is set up is asked about when a session starts
        let declared = plyfold_worktree::config::load(dir).is_some();
        let setup = (!declared && e.repo_settings(&path).setup.trim().is_empty()).then(|| github::suggested_setup(dir)).flatten();
        Ok(GithubStart { base, setup: setup.map(str::to_string) })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clones_go_to_the_folder_from_settings() {
        assert_eq!(clone_folder(" "), home().join("Plyfold"));
        assert_eq!(clone_folder("~/src"), home().join("src"));
        let link = github::parse_link("https://github.com/octo/hello").unwrap();
        assert_eq!(github::destination(Path::new("/x"), &link), Path::new("/x/octo/hello"));
    }
}
