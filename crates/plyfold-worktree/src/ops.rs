//! Actions on the diff view: commit, merge into the original repository, discard

use serde::{Deserialize, Serialize};

use crate::{Worktree, WorktreeError, git};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
pub struct WtStatus {
    /// There are uncommitted changes (including untracked files)
    pub dirty: bool,
    /// Number of commits made on top of the base commit
    pub commits: u32,
    /// Merge target: the local name of the branch the session started from ("main" for "origin/main"). For sessions
    /// from before that was kept, the branch checked out in the original repository (None for a detached HEAD)
    pub target: Option<String>,
    /// The branch checked out in the original repository (None for a detached HEAD). A merge only runs when it is the
    /// target
    #[serde(default)]
    pub checked_out: Option<String>,
    /// All commits made are already in the merge target
    pub merged: bool,
    pub on_session_branch: bool,
}

fn fail(msg: impl Into<String>) -> WorktreeError {
    WorktreeError::Op(msg.into())
}

/// The branch checked out in the original repository. None for a detached HEAD
pub fn checked_out(wt: &Worktree) -> Option<String> {
    git(&wt.repo, &["symbolic-ref", "--quiet", "--short", "HEAD"]).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

/// The merge target: the local name of the session's start branch, or (for sessions from before it was kept) the
/// branch checked out in the original repository. None for a detached HEAD there
pub fn target(wt: &Worktree) -> Option<String> {
    match wt.base_branch.as_deref() {
        Some(base) => Some(crate::start::merge_target(&wt.repo, base)),
        None => checked_out(wt),
    }
}

pub(crate) fn is_ancestor(dir: &std::path::Path, commit: &str, of: &str) -> bool {
    crate::git_in(dir).args(["merge-base", "--is-ancestor", commit, of]).status().is_ok_and(|s| s.success())
}

pub fn status(wt: &Worktree) -> Result<WtStatus, WorktreeError> {
    crate::verify(wt)?;
    let dirty = !git(&wt.path, &["status", "--porcelain"])?.trim().is_empty();
    let checked_out = checked_out(wt);
    let target = match wt.base_branch.as_deref() {
        Some(base) => Some(crate::start::merge_target(&wt.repo, base)),
        None => checked_out.clone(),
    };
    let on_branch = crate::on_session_branch(wt);
    let other = wt.base_branch.as_deref().or(target.as_deref());
    let base = if on_branch { wt.base.clone() } else { other.map_or(wt.base.clone(), |b| crate::start::rev(&wt.repo, b)) };
    let commits = git(&wt.path, &["rev-list", "--count", &format!("{base}..HEAD")])?.trim().parse().unwrap_or(0);
    // In the local target, or (once a pull request was merged and fetched) in the remote branch it started from
    let local_target = target.as_ref().map(|t| format!("refs/heads/{t}"));
    let merged = on_branch
        && commits > 0
        && local_target
            .into_iter()
            .chain(wt.base_branch.as_ref().map(|b| crate::start::rev(&wt.repo, b)))
            .any(|t| git(&wt.path, &["rev-parse", "--verify", "--quiet", &t]).is_ok() && is_ancestor(&wt.path, "HEAD", &t));
    Ok(WtStatus { dirty, commits, target, checked_out, merged, on_session_branch: on_branch })
}

/// Commits all changes in the working tree. Returns the short hash
pub fn commit(wt: &Worktree, message: &str) -> Result<String, WorktreeError> {
    crate::verify(wt)?;
    commit_all(&wt.path, message)
}

/// Commits tracked and untracked changes in a checkout that has been checked. Returns the short hash
pub fn commit_all(dir: &std::path::Path, message: &str) -> Result<String, WorktreeError> {
    commit_paths(dir, message, None)
}

/// Commits the changes to `paths` only (relative to the checkout), or every change with None. What was staged before
/// is replaced by exactly these files, so the commit holds what was picked and nothing else
pub fn commit_paths(dir: &std::path::Path, message: &str, paths: Option<&[String]>) -> Result<String, WorktreeError> {
    let message = message.trim();
    if message.is_empty() {
        return Err(fail(plyfold_i18n::tr!(
            "コミットメッセージを入力してください",
            "The commit message is empty",
            "提交信息为空",
            "El mensaje del commit está vacío",
            "A mensagem do commit está vazia",
            "Le message de commit est vide",
            "커밋 메시지가 비어 있습니다",
            "Сообщение коммита пустое"
        )));
    }
    match paths {
        None => {
            git(dir, &["add", "-A"])?;
        }
        Some(paths) => {
            let bad = |p: &String| {
                let path = std::path::Path::new(p);
                p.is_empty() || path.is_absolute() || path.components().any(|c| !matches!(c, std::path::Component::Normal(_)))
            };
            if paths.is_empty() || paths.iter().any(bad) {
                return Err(fail(plyfold_i18n::tr!(
                    "コミットするファイルを選択してください",
                    "Choose the files to commit",
                    "请选择要提交的文件",
                    "Elige los archivos para el commit",
                    "Escolha os arquivos para o commit",
                    "Choisissez les fichiers à committer",
                    "커밋할 파일을 선택하세요",
                    "Выберите файлы для коммита"
                )));
            }
            // A rename is listed under its new name: picking it takes the old name's deletion along
            let mut picked: Vec<String> = paths.to_vec();
            if let Ok(staged) = git(dir, &["diff", "--no-ext-diff", "--no-textconv", "--cached", "-M", "--name-status", "-z"]) {
                let mut fields = staged.split_terminator('\0');
                while let Some(status) = fields.next() {
                    if status.starts_with('R') || status.starts_with('C') {
                        let (Some(old), Some(new)) = (fields.next(), fields.next()) else { break };
                        if status.starts_with('R') && picked.iter().any(|p| p == new) && !picked.iter().any(|p| p == old) {
                            picked.push(old.to_string());
                        }
                    } else {
                        fields.next();
                    }
                }
            }
            // What was staged, to put back if staging the picked files fails
            let before = git(dir, &["write-tree"]).ok().map(|t| t.trim().to_string());
            // Unstage everything (a repository with no commits yet has nothing to reset to), then stage the picked files
            let _ = git(dir, &["reset", "-q"]);
            let staged = picked.chunks(200).try_for_each(|chunk| {
                let specs: Vec<String> = chunk.iter().map(|p| format!(":(literal){p}")).collect();
                let mut args = vec!["add", "-A", "--"];
                args.extend(specs.iter().map(String::as_str));
                git(dir, &args).map(|_| ())
            });
            if let Err(problem) = staged {
                if let Some(tree) = before {
                    let _ = git(dir, &["read-tree", &tree]);
                }
                return Err(problem);
            }
        }
    }
    if git(dir, &["diff", "--no-ext-diff", "--no-textconv", "--cached", "--quiet"]).is_ok() {
        return Err(fail(plyfold_i18n::tr!(
            "コミットする変更がありません",
            "No changes to commit",
            "没有可提交的更改",
            "No hay cambios para hacer commit",
            "Não há alterações para fazer commit",
            "Aucune modification à committer",
            "커밋할 변경 사항이 없습니다",
            "Нет изменений для коммита"
        )));
    }
    git(dir, &["commit", "-q", "-m", message])?;
    Ok(git(dir, &["rev-parse", "--short", "HEAD"])?.trim().to_string())
}

pub(crate) fn require_session_branch(wt: &Worktree) -> Result<(), WorktreeError> {
    if !crate::on_session_branch(wt) {
        return Err(session_branch_error());
    }
    Ok(())
}

fn session_branch_error() -> WorktreeError {
    fail(plyfold_i18n::tr!(
        "セッションの元のブランチがチェックアウトされていません。ブランチを確認してください",
        "The session's original branch is not checked out. Check the current branch",
        "当前未检出会话的原始分支。请检查当前分支",
        "La rama original de la sesión no está activa. Revisa la rama actual",
        "A branch original da sessão não está em checkout. Verifique a branch atual",
        "La branche d'origine de la session n'est pas active. Vérifiez la branche actuelle",
        "세션의 원래 브랜치는 체크아웃되어 있지 않습니다. 현재 브랜치를 확인하세요.",
        "Сессионная ветка не выделена. Убедитесь в актуальной ветке."
    ))
}

/// Merges the session branch into its target (see [`target`]) in the original repository, which must have that branch
/// checked out. Returns the target's name. Refused while a merge or rebase is already in progress there. On a conflict
/// from this merge, aborts it and restores the original repository to its previous state
///
/// `shown` is the target the person was asked about: with another one by now, nothing is merged
pub fn merge(wt: &Worktree, shown: Option<&str>) -> Result<String, WorktreeError> {
    let st = status(wt)?;
    if !st.on_session_branch {
        return Err(session_branch_error());
    }
    // A merge or rebase the person already started must stay as it is: aborting it would throw away their conflicted files.
    // Checked before the other refusals: a rebase leaves HEAD detached, which would otherwise hide the conflict
    if crate::remote::conflict(&wt.repo).is_some() {
        return Err(fail(plyfold_i18n::tr!(
            "元のリポジトリで、マージまたはリベースが途中で停止しています。先に完了または中止してください",
            "A merge or rebase is still in progress in the original repository. Finish or abort it first",
            "原仓库中有合并或变基尚未完成。请先完成或中止它",
            "Hay una fusión o un rebase en curso en el repositorio original. Termínalo o cancélalo primero",
            "Há uma mesclagem ou um rebase em andamento no repositório original. Conclua ou cancele primeiro",
            "Une fusion ou un rebase est en cours dans le dépôt d'origine. Terminez-le ou annulez-le d'abord",
            "원본 저장소에서 병합이나 리베이스가 아직 진행 중입니다. 먼저 끝내거나 중단하세요",
            "В исходном репозитории ещё не завершено слияние или перебазирование. Сначала завершите или отмените его"
        )));
    }
    if st.dirty {
        return Err(fail(plyfold_i18n::tr!(
            "未コミットの変更があります。先にコミットしてください",
            "There are uncommitted changes. Commit them first",
            "有未提交的更改。请先提交",
            "Hay cambios sin confirmar. Haz commit primero",
            "Há alterações não commitadas. Faça commit primeiro",
            "Il y a des modifications non committées. Committez-les d'abord",
            "변경 사항이 아직 커밋되지 않았습니다. 먼저 그 변경 사항들을 커밋해야 합니다",
            "Есть незавершенные изменения. Сначала необходимо комитетировать их"
        )));
    }
    if st.commits == 0 {
        return Err(fail(plyfold_i18n::tr!(
            "マージするコミットがありません",
            "No commits to merge",
            "没有可合并的提交",
            "No hay commits para fusionar",
            "Não há commits para mesclar",
            "Aucun commit à fusionner",
            "병합할 커밋이 없습니다",
            "Нет коммитов для слияния"
        )));
    }
    let target = st.target.ok_or_else(|| {
        fail(plyfold_i18n::tr!(
            "元のリポジトリの HEAD がブランチを指していないため、マージ先を特定できません",
            "The original repository's HEAD is not on a branch, so there is no merge target",
            "原仓库的 HEAD 不在分支上，无法确定合并目标",
            "El HEAD del repositorio original no está en una rama, por lo que no hay destino de fusión",
            "O HEAD do repositório original não está em uma branch, portanto não há destino de mesclagem",
            "HEAD du dépôt d'origine n'est pas sur une branche, il n'y a donc pas de cible de fusion",
            "원본 저장소의 HEAD는 브랜치에 있지 않으므로, 병합 대상이 없습니다.",
            "В оригинальном репозитории не установлена версия HEAD, поэтому нет цели для слияния."
        ))
    })?;
    if let Some(shown) = shown.filter(|s| *s != target) {
        let now = &target;
        return Err(fail(plyfold_i18n::tr!(
            "マージ先が {shown} から {now} に変更されています。確認してから再度マージしてください",
            "The branch to merge into changed from {shown} to {now}. Check it, then merge again",
            "合并目标已从 {shown} 变为 {now}。请确认后再次合并",
            "La rama de destino cambió de {shown} a {now}. Compruébala y vuelve a fusionar",
            "A branch de destino mudou de {shown} para {now}. Confira e faça o merge novamente",
            "La branche cible est passée de {shown} à {now}. Vérifiez-la, puis fusionnez à nouveau",
            "병합 대상이 {shown}에서 {now}(으)로 바뀌었습니다. 확인한 뒤 다시 병합하세요",
            "Целевая ветка сменилась с {shown} на {now}. Проверьте её и выполните слияние ещё раз"
        )));
    }
    // A session that started from a branch merges into that branch only: with another branch checked out in the
    // original folder, the merge would land somewhere unexpected
    if wt.base_branch.is_some() && st.checked_out.as_deref() != Some(target.as_str()) {
        let current = st.checked_out.clone().unwrap_or_else(|| "HEAD".into());
        return Err(fail(plyfold_i18n::tr!(
            "元のフォルダーで {current} がチェックアウトされているため、マージできません。{target} にマージするには、元のフォルダーで {target} をチェックアウトしてください",
            "The original folder has {current} checked out, so nothing was merged. To merge into {target}, check out {target} in the original folder",
            "原文件夹当前检出的是 {current}，因此未合并。要合并到 {target}，请先在原文件夹中检出 {target}",
            "La carpeta original tiene {current} activa, así que no se fusionó nada. Para fusionar en {target}, cambia a {target} en la carpeta original",
            "A pasta original está em {current}, então nada foi mesclado. Para mesclar em {target}, faça checkout de {target} na pasta original",
            "Le dossier d'origine est sur {current}, rien n'a donc été fusionné. Pour fusionner dans {target}, basculez sur {target} dans le dossier d'origine",
            "원래 폴더에서 {current}이(가) 체크아웃되어 있어 병합하지 않았습니다. {target}에 병합하려면 원래 폴더에서 {target}을(를) 체크아웃하세요",
            "В исходной папке выбрана ветка {current}, поэтому слияние не выполнено. Чтобы влить изменения в {target}, переключитесь на {target} в исходной папке"
        )));
    }
    if st.merged {
        return Err(fail(plyfold_i18n::tr!(
            "{target} にはすでにマージ済みです",
            "Already merged into {target}",
            "已合并到 {target}",
            "Ya está fusionado en {target}",
            "Já mesclado em {target}",
            "Déjà fusionné dans {target}",
            "이미 {target}에 병합되었습니다",
            "Уже влито в {target}"
        )));
    }
    let msg = format!("Merge {} (Plyfold)", wt.branch);
    if let Err(e) = git(&wt.repo, &["merge", "--no-ff", "--no-edit", "-m", &msg, &wt.branch]) {
        if !undo_merge_of(&wt.repo, &wt.branch) {
            return Err(fail(plyfold_i18n::tr!(
                "{target} にマージできませんでした。元のリポジトリでマージが完了していません。元のリポジトリで完了または中止してください。\n{e}",
                "Could not merge into {target}. A merge is still in progress in the original repository. Finish or abort it there.\n{e}",
                "无法合并到 {target}。原仓库中有合并尚未完成。请在原仓库中完成或中止它。\n{e}",
                "No se pudo fusionar en {target}. Hay una fusión en curso en el repositorio original. Termínala o cancélala allí.\n{e}",
                "Não foi possível mesclar em {target}. Há uma mesclagem em andamento no repositório original. Conclua ou cancele-a lá.\n{e}",
                "Impossible de fusionner dans {target}. Une fusion est en cours dans le dépôt d'origine. Terminez-la ou annulez-la dans ce dépôt.\n{e}",
                "{target}에 병합할 수 없습니다. 원본 저장소에서 병합이 아직 진행 중입니다. 원본 저장소에서 끝내거나 중단하세요.\n{e}",
                "Не удалось выполнить слияние с {target}. В исходном репозитории ещё не завершено слияние. Завершите или отмените его там.\n{e}"
            )));
        }
        return Err(fail(plyfold_i18n::tr!(
            "{target} にマージできませんでした。変更が競合しているか、元のリポジトリに未コミットの変更があります。元のリポジトリはマージ前の状態に戻しました。\n{e}",
            "Could not merge into {target}. The changes conflict, or the original repository has uncommitted changes. The original repository was restored to its state before the merge.\n{e}",
            "无法合并到 {target}。更改存在冲突，或原仓库有未提交的更改。原仓库已恢复到合并前的状态。\n{e}",
            "No se pudo fusionar en {target}. Los cambios entran en conflicto o el repositorio original tiene cambios sin confirmar. El repositorio original se restauró a su estado anterior a la fusión.\n{e}",
            "Não foi possível mesclar em {target}. As alterações entram em conflito ou o repositório original tem alterações não commitadas. O repositório original foi restaurado ao estado anterior à mesclagem.\n{e}",
            "Impossible de fusionner dans {target}. Les modifications sont en conflit ou le dépôt d'origine contient des modifications non committées. Le dépôt d'origine a été restauré dans son état d'avant la fusion.\n{e}",
            "{target}에 병합할 수 없습니다. 변경 사항이 충돌하거나 원본 저장소에 커밋하지 않은 변경 사항이 있습니다. 원본 저장소를 병합 전 상태로 되돌렸습니다.\n{e}",
            "Не удалось выполнить слияние с {target}. Изменения конфликтуют либо в исходном репозитории есть незакоммиченные правки. Исходный репозиторий возвращён к состоянию до слияния.\n{e}"
        )));
    }
    Ok(target)
}

/// After a failed merge of `branch`, aborts it. One the person started meanwhile, of something else, stays. Returns whether
/// no merge is left in progress
fn undo_merge_of(repo: &std::path::Path, branch: &str) -> bool {
    let commit = |rev: &str| git(repo, &["rev-parse", "--verify", "--quiet", rev]).ok().map(|c| c.trim().to_string());
    match commit("MERGE_HEAD") {
        None => true,
        merging => merging == commit(&format!("refs/heads/{branch}")) && git(repo, &["merge", "--abort"]).is_ok(),
    }
}

fn has(cmd: &str) -> bool {
    crate::has_program(cmd)
}

/// gh is not installed: how to install it on `os` (std::env::consts::OS)
pub(crate) fn gh_missing(os: &str) -> String {
    let install = match os {
        "macos" => "brew install gh",
        "windows" => "winget install --id GitHub.cli",
        _ => {
            return plyfold_i18n::tr!(
                "gh（GitHub CLI）が見つかりません。https://cli.github.com の手順でインストールし、gh auth login を実行してください",
                "gh (GitHub CLI) not found. Install it from https://cli.github.com, then run gh auth login",
                "找不到 gh（GitHub CLI）。请按 https://cli.github.com 的说明安装，然后运行 gh auth login",
                "No se encontró gh (GitHub CLI). Instálalo desde https://cli.github.com y luego ejecuta gh auth login",
                "gh (GitHub CLI) não encontrado. Instale a partir de https://cli.github.com e depois execute gh auth login",
                "gh (GitHub CLI) introuvable. Installez-le depuis https://cli.github.com, puis exécutez gh auth login",
                "gh(GitHub CLI)를 찾을 수 없습니다. https://cli.github.com 의 안내에 따라 설치한 뒤 gh auth login을 실행하세요",
                "gh (GitHub CLI) не найден. Установите его с https://cli.github.com, затем выполните gh auth login"
            );
        }
    };
    plyfold_i18n::tr!(
        "gh（GitHub CLI）が見つかりません。{install} でインストールし、gh auth login を実行してください",
        "gh (GitHub CLI) not found. Install it with {install}, then run gh auth login",
        "找不到 gh（GitHub CLI）。请用 {install} 安装，然后运行 gh auth login",
        "No se encontró gh (GitHub CLI). Instálalo con {install} y luego ejecuta gh auth login",
        "gh (GitHub CLI) não encontrado. Instale com {install} e depois execute gh auth login",
        "gh (GitHub CLI) introuvable. Installez-le avec {install}, puis exécutez gh auth login",
        "gh(GitHub CLI)를 찾을 수 없습니다. {install} 명령으로 설치한 뒤 gh auth login을 실행하세요",
        "gh (GitHub CLI) не найден. Установите его командой {install}, затем выполните gh auth login"
    )
}

/// Pushes the branch to origin and opens a GitHub PR (via gh). Returns the PR URL
pub fn create_pr(wt: &Worktree, title: &str, body: Option<&str>) -> Result<String, WorktreeError> {
    let st = status(wt)?;
    if !st.on_session_branch {
        return Err(session_branch_error());
    }
    if st.dirty {
        return Err(fail(plyfold_i18n::tr!(
            "未コミットの変更があります。先にコミットしてください",
            "There are uncommitted changes. Commit them first",
            "有未提交的更改。请先提交",
            "Hay cambios sin confirmar. Haz commit primero",
            "Há alterações não commitadas. Faça commit primeiro",
            "Il y a des modifications non committées. Committez-les d'abord",
            "변경 사항이 아직 커밋되지 않았습니다. 먼저 그 변경 사항들을 커밋해야 합니다",
            "Есть незавершенные изменения. Сначала необходимо комитетировать их"
        )));
    }
    if st.commits == 0 {
        return Err(fail(plyfold_i18n::tr!(
            "PR の対象となるコミットがありません",
            "No commits for a PR",
            "没有可用于创建 PR 的提交",
            "No hay commits para un PR",
            "Não há commits para um PR",
            "Aucun commit pour une PR",
            "PR에 포함할 커밋이 없습니다",
            "Нет коммитов для PR"
        )));
    }
    // Before pushing: a push that cannot become a PR only leaves a remote branch behind
    match crate::remote::gh_status(&wt.repo) {
        crate::remote::GhStatus::Ready => {}
        crate::remote::GhStatus::Missing => {
            return Err(fail(gh_missing(std::env::consts::OS)));
        }
        crate::remote::GhStatus::NoRemote => {
            return Err(fail(plyfold_i18n::tr!(
                "このリポジトリには origin が設定されていません",
                "This repository has no origin remote",
                "此仓库没有 origin",
                "Este repositorio no tiene un remoto origin",
                "Este repositório não tem o remoto origin",
                "Ce dépôt n'a pas de dépôt distant origin",
                "이 리포지엄에는 원래의 원격 저장소가 없습니다",
                "В этом репозитории нет исходного кода"
            )));
        }
        crate::remote::GhStatus::SignedOut { host } => {
            return Err(fail(plyfold_i18n::tr!(
                "gh が {host} にログインしていません。ターミナルで gh auth login --hostname {host} を実行してから、再試行してください",
                "gh is not signed in to {host}. Run gh auth login --hostname {host} in a terminal, then try again",
                "gh 未登录 {host}。请在终端运行 gh auth login --hostname {host}，然后重试",
                "gh no ha iniciado sesión en {host}. Ejecuta gh auth login --hostname {host} en una terminal y vuelve a intentarlo",
                "O gh não está conectado a {host}. Execute gh auth login --hostname {host} em um terminal e tente novamente",
                "gh n'est pas connecté à {host}. Exécutez gh auth login --hostname {host} dans un terminal, puis réessayez",
                "gh가 {host}에 로그인되어 있지 않습니다. 터미널에서 gh auth login --hostname {host}를 실행한 뒤 다시 시도하세요",
                "gh не выполнил вход в {host}. Выполните gh auth login --hostname {host} в терминале и повторите попытку"
            )));
        }
    }
    git(&wt.path, &["push", "-q", "-u", "origin", &crate::remote::branch_ref(&wt.branch)])?;
    let default_body = plyfold_i18n::tr!(
        "Plyfold のセッションで作成した変更です。",
        "Changes made in a Plyfold session.",
        "在 Plyfold 会话中做出的更改。",
        "Cambios realizados en una sesión de Plyfold.",
        "Alterações feitas em uma sessão do Plyfold.",
        "Modifications effectuées dans une session Plyfold.",
        "Plyfold 세션에서 이루어진 변경 사항들.",
        "Изменения, сделанные в сессии Plyfold."
    );
    let body = body.unwrap_or(&default_body);
    let mut args = vec!["pr", "create", "--head", &wt.branch, "--title", title, "--body", body];
    if let Some(t) = st.target.as_deref() {
        args.extend(["--base", t]);
    }
    let out = crate::pinned::command_in("gh", &wt.path).args(&args).output()?;
    if !out.status.success() {
        return Err(fail(plyfold_i18n::tr!(
            "PR を作成できませんでした（ブランチは push 済みです）: {}",
            "Could not create the PR (the branch was pushed): {}",
            "无法创建 PR（分支已推送）：{}",
            "No se pudo crear el PR (la rama fue enviada con push): {}",
            "Não foi possível criar o PR (a branch foi enviada por push): {}",
            "Impossible de créer la PR (la branche a été poussée) : {}",
            "PR을 생성할 수 없습니다 (브랜치가 푸시되었습니다): {0}",
            "Не удалось создать PR-запрос (ветка не была поставлена): {0}",
            String::from_utf8_lossy(&out.stderr).trim()
        )));
    }
    Ok(String::from_utf8_lossy(&out.stdout).lines().last().unwrap_or("").trim().to_string())
}

/// Opens the worktree in an editor. `prefer` is "auto" / "zed" / "cursor" / "code" / "finder".
/// Returns the name of the editor that was opened (Finder if auto finds nothing)
pub fn open_in_editor(wt: &Worktree, prefer: &str) -> Result<String, WorktreeError> {
    open_path_in_editor(&wt.path, prefer)
}

/// Opens a folder or a file in an editor, as open_in_editor does. Without an editor, a file opens in the system's
/// default app for it (Preview for an image, for example). One that would run instead is shown as text or in its folder
pub fn open_path_in_editor(path: &std::path::Path, prefer: &str) -> Result<String, WorktreeError> {
    let runs = runs_when_opened(path);
    let file = path;
    let path = path.display().to_string();
    let editors = [("zed", "Zed"), ("cursor", "Cursor"), ("code", "VS Code")];
    if let Some((cmd, name)) = editors.iter().find(|(c, _)| *c == prefer) {
        if !has(cmd) {
            return Err(fail(plyfold_i18n::tr!(
                "{name} のコマンド（{cmd}）が見つかりません。設定でエディターを変更してください",
                "{name} command ({cmd}) not found. Choose another editor in Settings",
                "找不到 {name} 的命令（{cmd}）。请在设置中重新选择编辑器",
                "No se encontró el comando de {name} ({cmd}). Elige otro editor en Configuración",
                "Comando do {name} ({cmd}) não encontrado. Escolha outro editor nas Configurações",
                "Commande {name} ({cmd}) introuvable. Choisissez un autre éditeur dans les Paramètres",
                "{name} 명령어({cmd})를 찾을 수 없습니다. 설정에서 다른 편집기를 선택하세요.",
                "Не найден командой {name} команда {cmd}. Выберите другой редактор в настройках."
            )));
        }
        crate::command(cmd).arg(&path).spawn()?;
        return Ok((*name).into());
    }
    for (cmd, name) in editors.iter().filter(|_| prefer != "finder") {
        if has(cmd) {
            crate::command(cmd).arg(&path).spawn()?;
            return Ok((*name).into());
        }
    }
    // No editor: show the folder in Finder / File Explorer
    #[cfg(target_os = "macos")]
    {
        let how: &[&str] = match runs {
            true if file.is_dir() => &["-R"],
            true => &["-t"],
            false => &[],
        };
        crate::command("open").args(how).arg(&path).spawn()?;
        Ok("Finder".into())
    }
    #[cfg(windows)]
    {
        crate::command(if runs && file.is_file() { "notepad" } else { "explorer" }).arg(&path).spawn()?;
        Ok("File Explorer".into())
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        let shown = file.parent().filter(|_| runs && file.is_file()).unwrap_or(file);
        crate::command("xdg-open").arg(shown).spawn()?;
        Ok("Files".into())
    }
}

/// Whether the system's way of opening `path` may run it (or what it names) rather than show it
fn runs_when_opened(path: &std::path::Path) -> bool {
    #[cfg(target_os = "macos")]
    const RUN: &[&str] = &["action", "app", "command", "fileloc", "inetloc", "jar", "mpkg", "pkg", "prefpane", "py", "pyw", "terminal", "tool", "workflow"];
    #[cfg(windows)]
    const RUN: &[&str] = &[
        "appref-ms",
        "application",
        "bat",
        "chm",
        "cmd",
        "com",
        "cpl",
        "exe",
        "gadget",
        "hta",
        "jar",
        "js",
        "jse",
        "lnk",
        "msc",
        "msi",
        "msix",
        "msp",
        "pif",
        "pl",
        "ps1",
        "py",
        "pyw",
        "pyz",
        "rb",
        "reg",
        "scf",
        "scr",
        "url",
        "vbe",
        "vbs",
        "ws",
        "wsf",
        "wsh",
    ];
    #[cfg(not(any(target_os = "macos", windows)))]
    const RUN: &[&str] = &["appimage", "desktop", "exe", "jar", "msi", "run"];
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if RUN.contains(&ext.as_str()) {
        return true;
    }
    // Terminal runs an executable file that no other app claims
    #[cfg(target_os = "macos")]
    {
        use std::os::unix::fs::PermissionsExt;
        const SHOWN: &[&str] = &["gif", "heic", "jpeg", "jpg", "mov", "mp3", "mp4", "pdf", "png", "svg", "wav", "webp"];
        !SHOWN.contains(&ext.as_str()) && path.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(target_os = "macos"))]
    false
}

/// Resets to the base commit (drops commits, uncommitted changes and untracked files; ignored files are kept)
pub fn discard(wt: &Worktree) -> Result<(), WorktreeError> {
    crate::verify(wt)?;
    require_session_branch(wt)?;
    git(&wt.path, &["reset", "-q", "--hard", &wt.base])?;
    git(&wt.path, &["clean", "-fdq"])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_file_that_would_run_is_not_opened_as_a_document() {
        let dir = std::env::temp_dir().join(format!("plyfold-runs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("src")).unwrap();
        for name in ["readme.md", "shot.png", "notes", "build.JAR"] {
            std::fs::write(dir.join(name), "x").unwrap();
        }
        assert!(super::runs_when_opened(&dir.join("build.JAR")));
        for name in ["src", "readme.md", "shot.png", "notes"] {
            assert!(!super::runs_when_opened(&dir.join(name)), "{name}");
        }
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::PermissionsExt;
            assert!(super::runs_when_opened(&dir.join("setup.command")));
            for name in ["notes", "shot.png"] {
                std::fs::set_permissions(dir.join(name), std::fs::Permissions::from_mode(0o755)).unwrap();
            }
            assert!(super::runs_when_opened(&dir.join("notes")) && !super::runs_when_opened(&dir.join("shot.png")));
        }
        #[cfg(windows)]
        assert!(super::runs_when_opened(&dir.join("build.js")) && super::runs_when_opened(&dir.join("run.bat")));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn commits_only_the_picked_files() {
        let dir = std::env::temp_dir().join(format!("plyfold-pick-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let g = |args: &[&str]| {
            let ok = std::process::Command::new("git")
                .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
                .args(args)
                .current_dir(&dir)
                .status()
                .unwrap();
            assert!(ok.success(), "git {args:?}");
        };
        g(&["init", "-q", "-b", "main"]);
        g(&["config", "user.name", "t"]);
        g(&["config", "user.email", "t@example.invalid"]);
        std::fs::write(dir.join("a.txt"), "a\n").unwrap();
        g(&["add", "-A"]);
        g(&["commit", "-qm", "init"]);
        std::fs::write(dir.join("a.txt"), "a2\n").unwrap();
        std::fs::write(dir.join("new file.txt"), "n\n").unwrap();
        std::fs::write(dir.join("other.txt"), "o\n").unwrap();
        commit_paths(&dir, "pick", Some(&["a.txt".into(), "new file.txt".into()])).unwrap();
        let committed = git(&dir, &["show", "--name-only", "--format=", "HEAD"]).unwrap();
        assert_eq!(committed.lines().collect::<Vec<_>>(), ["a.txt", "new file.txt"]);
        assert!(git(&dir, &["status", "--porcelain"]).unwrap().contains("other.txt"));
        // A staged rename picked by its new name moves the file, and a failed pick leaves the staging as it was
        g(&["mv", "a.txt", "moved.txt"]);
        std::fs::write(dir.join("kept.txt"), "k\n").unwrap();
        g(&["add", "kept.txt"]);
        assert!(commit_paths(&dir, "x", Some(&["moved.txt".into(), "gone.txt".into()])).is_err());
        let staged = git(&dir, &["diff", "--cached", "--name-only"]).unwrap();
        assert!(staged.contains("kept.txt") && staged.contains("moved.txt"), "{staged}");
        commit_paths(&dir, "move", Some(&["moved.txt".into()])).unwrap();
        let moved = git(&dir, &["show", "--name-status", "--format=", "-M", "HEAD"]).unwrap();
        assert!(moved.starts_with("R"), "{moved}");
        assert!(commit_paths(&dir, "x", Some(&["../escape".into()])).is_err());
        assert!(commit_paths(&dir, "x", Some(&[])).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    use std::path::{Path, PathBuf};
    use std::process::Command;

    use super::*;
    use crate::Worktrees;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("plyfold-ops-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        // macOS: resolve /var → /private/var. Windows: keep the path as is (canonicalize adds a \\?\ prefix git rejects)
        if cfg!(windows) { d } else { d.canonicalize().unwrap() }
    }

    fn g(dir: &Path, args: &[&str]) {
        let ok = Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"]).args(args).current_dir(dir).status().unwrap().success();
        assert!(ok, "git {args:?}");
    }

    fn setup(name: &str) -> (PathBuf, Worktree) {
        let base = tmp(name);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        g(&repo, &["init", "-q", "-b", "main"]);
        // Keep line endings as written (Windows runners convert to CRLF on checkout otherwise)
        g(&repo, &["config", "core.autocrlf", "false"]);
        // Commits made in tests take their author from this repository's config
        g(&repo, &["config", "user.name", "t"]);
        g(&repo, &["config", "user.email", "t@example.invalid"]);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        g(&repo, &["add", "-A"]);
        g(&repo, &["commit", "-qm", "init"]);
        let wt = Worktrees::new(base.join("wts")).create(&repo, "s1", None).unwrap();
        (repo, wt)
    }

    #[test]
    fn detached_worktree_compares_current_head_and_rejects_session_actions() {
        let (repo, wt) = setup("detached");
        std::fs::write(repo.join("a.txt"), "changed on main\n").unwrap();
        g(&repo, &["commit", "-qam", "main change"]);
        g(&wt.path, &["checkout", "-q", "--detach", "main"]);

        assert!(crate::diff(&wt).unwrap().files.is_empty());
        assert_eq!(status(&wt).unwrap().commits, 0);
        assert!(merge(&wt, None).is_err());
        assert!(create_pr(&wt, "test", None).is_err());
        assert!(discard(&wt).is_err());
        std::fs::write(wt.path.join("a.txt"), "uncommitted\n").unwrap();
        assert_eq!(crate::diff(&wt).unwrap().files.len(), 1);
        assert!(status(&wt).unwrap().dirty);
        assert!(discard(&wt).is_err());
        assert_eq!(std::fs::read_to_string(wt.path.join("a.txt")).unwrap(), "uncommitted\n");
    }

    #[test]
    fn commit_then_merge() {
        let (repo, wt) = setup("merge");
        assert_eq!(
            status(&wt).unwrap(),
            WtStatus { dirty: false, commits: 0, target: Some("main".into()), checked_out: Some("main".into()), merged: false, on_session_branch: true }
        );
        assert!(commit(&wt, "x").is_err(), "nothing to commit");
        std::fs::write(wt.path.join("a.txt"), "one\ntwo\n").unwrap();
        std::fs::write(wt.path.join("new.txt"), "n\n").unwrap();
        assert!(status(&wt).unwrap().dirty);
        assert!(merge(&wt, None).is_err(), "dirty");
        commit(&wt, "add two").unwrap();
        let st = status(&wt).unwrap();
        assert!(!st.dirty && st.commits == 1 && !st.merged);
        // Nor when the person was asked about another branch
        assert!(merge(&wt, Some("release")).is_err());
        assert!(!status(&wt).unwrap().merged);
        assert_eq!(merge(&wt, Some("main")).unwrap(), "main");
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\ntwo\n");
        assert!(repo.join("new.txt").exists());
        assert!(status(&wt).unwrap().merged);
        assert!(merge(&wt, None).is_err(), "already merged");
    }

    #[test]
    fn conflicting_merge_is_aborted() {
        let (repo, wt) = setup("conflict");
        std::fs::write(wt.path.join("a.txt"), "theirs\n").unwrap();
        commit(&wt, "theirs").unwrap();
        std::fs::write(repo.join("a.txt"), "ours\n").unwrap();
        g(&repo, &["commit", "-qam", "ours"]);
        assert!(merge(&wt, None).is_err());
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "ours\n");
        assert!(!repo.join(".git/MERGE_HEAD").exists());
    }

    #[test]
    fn an_in_progress_merge_is_left_alone() {
        let (repo, wt) = setup("keep-merge");
        std::fs::write(wt.path.join("a.txt"), "session\n").unwrap();
        commit(&wt, "session").unwrap();
        g(&repo, &["checkout", "-q", "-b", "other"]);
        std::fs::write(repo.join("a.txt"), "other\n").unwrap();
        g(&repo, &["commit", "-qam", "other"]);
        g(&repo, &["checkout", "-q", "main"]);
        std::fs::write(repo.join("a.txt"), "main\n").unwrap();
        g(&repo, &["commit", "-qam", "main"]);
        let started = Command::new("git")
            .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "merge", "--no-ff", "--no-edit", "other"])
            .current_dir(&repo)
            .output()
            .unwrap();
        assert!(!started.status.success());
        let before = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(before.contains("<<<<<<<"), "{before}");
        assert_eq!(crate::remote::conflict(&repo).map(|c| c.operation), Some("merge".into()));

        assert!(merge(&wt, None).is_err());
        assert_eq!(crate::remote::conflict(&repo).map(|c| c.operation), Some("merge".into()));
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), before);
        assert!(repo.join(".git/MERGE_HEAD").exists());

        // Started only after the check, it is not this session's merge either
        assert!(!undo_merge_of(&repo, &wt.branch));
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), before);
        assert!(undo_merge_of(&repo, "other"));
        assert!(!repo.join(".git/MERGE_HEAD").exists());
        assert!(undo_merge_of(&repo, "other"), "nothing in progress");
    }

    #[test]
    fn an_in_progress_rebase_is_left_alone() {
        let (repo, wt) = setup("keep-rebase");
        std::fs::write(wt.path.join("a.txt"), "session\n").unwrap();
        commit(&wt, "session").unwrap();
        g(&repo, &["checkout", "-q", "-b", "other"]);
        std::fs::write(repo.join("a.txt"), "other\n").unwrap();
        g(&repo, &["commit", "-qam", "other"]);
        g(&repo, &["checkout", "-q", "main"]);
        std::fs::write(repo.join("a.txt"), "main\n").unwrap();
        g(&repo, &["commit", "-qam", "main"]);
        let started =
            Command::new("git").args(["-c", "user.name=t", "-c", "user.email=t@example.invalid", "rebase", "other"]).current_dir(&repo).output().unwrap();
        assert!(!started.status.success());
        let before = std::fs::read_to_string(repo.join("a.txt")).unwrap();
        assert!(before.contains("<<<<<<<"), "{before}");
        assert_eq!(crate::remote::conflict(&repo).map(|c| c.operation), Some("rebase".into()));

        let refused = merge(&wt, None).unwrap_err().to_string();
        assert!(refused.contains("rebase") || refused.contains("リベース"), "{refused}");
        assert_eq!(crate::remote::conflict(&repo).map(|c| c.operation), Some("rebase".into()));
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), before);
    }

    #[test]
    fn discard_goes_back_to_base() {
        let (_repo, wt) = setup("discard");
        std::fs::write(wt.path.join("a.txt"), "changed\n").unwrap();
        commit(&wt, "c").unwrap();
        std::fs::write(wt.path.join("b.txt"), "untracked\n").unwrap();
        discard(&wt).unwrap();
        assert_eq!(std::fs::read_to_string(wt.path.join("a.txt")).unwrap(), "one\n");
        assert!(!wt.path.join("b.txt").exists());
        let st = status(&wt).unwrap();
        assert!(!st.dirty && st.commits == 0);
    }

    #[test]
    fn a_session_merges_into_its_start_branch_only_when_that_is_checked_out() {
        let (repo, wt) = setup("base-merge");
        let wt = Worktree { base_branch: Some("main".into()), ..wt };
        std::fs::write(wt.path.join("a.txt"), "one\ntwo\n").unwrap();
        commit(&wt, "two").unwrap();
        g(&repo, &["checkout", "-q", "-b", "elsewhere"]);
        let st = status(&wt).unwrap();
        assert_eq!((st.target.as_deref(), st.checked_out.as_deref()), (Some("main"), Some("elsewhere")));
        let refused = merge(&wt, None).unwrap_err().to_string();
        assert!(refused.contains("elsewhere") && refused.contains("main"), "{refused}");
        assert_eq!(std::fs::read_to_string(repo.join("a.txt")).unwrap(), "one\n");
        g(&repo, &["checkout", "-q", "main"]);
        assert_eq!(merge(&wt, None).unwrap(), "main");
        assert!(status(&wt).unwrap().merged);
    }
}
