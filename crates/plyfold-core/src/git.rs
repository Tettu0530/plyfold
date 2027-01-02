//! Git in a session's workspace: its diffs, history and branches, commits, merges, pull requests and the worktree's
//! lifecycle

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use plyfold_store::{SessionRecord, SessionStatus};
use plyfold_worktree::{Diff, DiffStats, Worktree};

use crate::turn::turn_dir;
use crate::{CoreError, Engine, EngineEvent, Inner, NoticeLevel};

/// Which changes a diff covers
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DiffView {
    /// Everything since the session's base, committed or not
    All,
    /// Staged and unstaged changes since HEAD
    Working,
    /// The candidate's changes on its own branch
    Session,
    /// Commits on HEAD since it left this branch (a full ref)
    Branch(String),
    /// What one turn changed: the folder's trees before and after it, as the session's log noted them
    Turn { before: String, after: String },
}

impl Engine {
    /// The changes since the base commit for a worktree session. A session working in the repository itself shows its
    /// uncommitted changes (against HEAD); committing, merging and discarding stay with worktree sessions
    pub fn diff(&self, id: &str) -> Result<Diff, CoreError> {
        Ok(plyfold_worktree::diff(&self.diff_worktree(id)?)?)
    }

    pub fn diff_stats(&self, id: &str, working_only: bool) -> Result<DiffStats, CoreError> {
        if working_only {
            let (_, dir) = self.git_workspace(id)?;
            return Ok(plyfold_worktree::working_diff_stats(&dir)?);
        }
        Ok(plyfold_worktree::diff_stats(&self.diff_worktree(id)?)?)
    }

    /// A conversation, a side chat and a session in a workflow's empty folder
    fn without_repo(&self, rec: &SessionRecord) -> bool {
        rec.chat || rec.side_of.is_some() || rec.repo_path.as_deref().is_some_and(|dir| self.inner.is_own_folder(Path::new(dir)))
    }

    fn diff_worktree(&self, id: &str) -> Result<Worktree, CoreError> {
        let rec = self.reconcile_workspace(id)?;
        // Their folder is not a repository, and git would walk up from it to whatever repository contains it
        if self.without_repo(&rec) {
            return Err(CoreError::NoWorkspace(id.into()));
        }
        Ok(match worktree_of(&rec) {
            Some(wt) => wt,
            None => {
                let dir = PathBuf::from(rec.repo_path.as_deref().ok_or_else(|| CoreError::NoWorkspace(id.into()))?);
                let head = plyfold_worktree::head(&dir).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
                Worktree { repo: dir.clone(), path: dir, branch: String::new(), base: head, base_branch: None }
            }
        })
    }

    /// The session's record, after checking that its worktree still exists. One removed outside Plyfold (by hand, or by
    /// an agent running `git worktree remove`) would leave every Git action failing on a missing folder; the session
    /// then continues in the original repository, as after a cleanup, and the UI is told
    pub(crate) fn reconcile_workspace(&self, id: &str) -> Result<SessionRecord, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        if !rec.chat
            && let Some(repo) = rec.repo_path.as_deref().map(Path::new).filter(|repo| !self.inner.is_own_folder(repo))
        {
            self.check_repo(repo)?;
        }
        let Some(wt) = rec.worktree_path.as_deref() else { return Ok(rec) };
        if Path::new(wt).exists() {
            return Ok(rec);
        }
        // Removed through git (git worktree remove, or Plyfold's cleanup): continue in the repository. A folder that
        // vanished while git still lists it (deleted from inside, by the agent for one) is not taken as permission to
        // work in the repository itself
        if let Some(repo) = rec.repo_path.as_deref()
            && plyfold_worktree::is_registered(Path::new(repo), Path::new(wt))
        {
            return Err(plyfold_worktree::WorktreeError::Op(plyfold_i18n::tr!(
                "worktree {wt} のフォルダーは存在しませんが、Git には登録されています。元のリポジトリで続行するには、リポジトリで git worktree prune を実行してから、セッションを再度開いてください",
                "The folder of the worktree {wt} is gone, but git still lists it. To continue in the original repository, run git worktree prune in it and open the session again",
                "worktree {wt} 的文件夹不存在，但 git 中仍有登记。若要在原仓库中继续，请在仓库中运行 git worktree prune 后重新打开会话",
                "La carpeta del worktree {wt} ya no existe, pero git todavía la registra. Para continuar en el repositorio original, ejecuta git worktree prune en él y vuelve a abrir la sesión",
                "A pasta do worktree {wt} desapareceu, mas o git ainda a lista. Para continuar no repositório original, execute git worktree prune nele e abra a sessão novamente",
                "Le dossier du worktree {wt} n'existe plus, mais git le référence toujours. Pour continuer dans le dépôt d'origine, exécutez git worktree prune dedans puis rouvrez la session", "worktree {wt}의 폴더는 사라졌지만, git에서는 여전히 그 폴더가 목록에 표시됩니다. 원래의 리포지터리에서 작업을 계속 진행하려면, git worktree prune 명령을 실행하고 세션을 다시 열어주세요.", "Папка worktree {wt} исчезла, но git все еще указывает на нее. Чтобы продолжить работу в оригинальном репозитории, выполните команду git worktree prune и снова откройте сеанс."
            ))
            .into());
        }
        self.inner.store.set_workspace(id, rec.repo_path.as_deref(), None, None, None)?;
        self.inner.notice(
            id,
            plyfold_i18n::tr!(
                "worktree {wt} が見つからないため、元のリポジトリで続行します",
                "The worktree {wt} is gone, so this session continues in the original repository",
                "找不到 worktree {wt}，此会话将在原仓库中继续",
                "El worktree {wt} ya no existe, por lo que esta sesión continúa en el repositorio original",
                "O worktree {wt} desapareceu, portanto esta sessão continua no repositório original",
                "Le worktree {wt} n'existe plus ; cette session continue donc dans le dépôt d'origine",
                "worktree {wt}이 사라졌으므로, 이 세션은 원래의 리포지터리에서 계속 진행됩니다.",
                "Репозиторий {wt} больше нет, поэтому сеанс продолжается в оригинальном репозитории."
            ),
        );
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    pub(crate) fn idle_worktree(&self, id: &str) -> Result<Worktree, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        if matches!(rec.status, SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled | SessionStatus::Starting) {
            return Err(CoreError::Busy(id.into()));
        }
        let wt = worktree_of(&rec).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        self.check_repo(&wt.repo)?;
        Ok(wt)
    }

    /// The session's working directory, verifying a managed worktree before running Git in it.
    pub(crate) fn git_workspace(&self, id: &str) -> Result<(SessionRecord, PathBuf), CoreError> {
        let rec = self.reconcile_workspace(id)?;
        // As with diff: a conversation's folder is not a repository, and git would find the one around it
        if self.without_repo(&rec) {
            return Err(CoreError::NoWorkspace(id.into()));
        }
        if let Some(wt) = worktree_of(&rec) {
            plyfold_worktree::verify(&wt)?;
            return Ok((rec, wt.path));
        }
        let dir = PathBuf::from(rec.repo_path.as_deref().ok_or_else(|| CoreError::NoWorkspace(id.into()))?);
        Ok((rec, dir))
    }

    /// The working directory and its comparison branch.
    fn git_dir(&self, id: &str) -> Result<(PathBuf, Option<String>), CoreError> {
        let (rec, dir) = self.git_workspace(id)?;
        let base = match worktree_of(&rec) {
            // The branch the session started from ("origin/main"): ahead and behind say how far the work is from it.
            // Sessions from before it was kept compare with what the original repository has checked out
            Some(wt) => wt.base_branch.clone().or_else(|| plyfold_worktree::ops::checked_out(&wt)),
            None => plyfold_worktree::remote::remote_default(&dir),
        };
        Ok((dir, base))
    }

    pub fn git_history(&self, id: &str) -> Result<plyfold_worktree::history::History, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::history::history(&dir)?)
    }

    pub fn working_diff(&self, id: &str) -> Result<Diff, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::working_diff(&dir)?)
    }

    pub fn candidate_diff_snapshot(&self, id: &str) -> Result<(String, Diff), CoreError> {
        let record = self.reconcile_workspace(id)?;
        let wt = worktree_of(&record).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        Ok(plyfold_worktree::candidate_review_diff(&wt)?)
    }

    /// A diff as the Git pane shows it: which changes, and how they are read
    pub fn view_diff(&self, id: &str, scope: DiffView, options: plyfold_worktree::DiffOptions) -> Result<Diff, CoreError> {
        match scope {
            DiffView::All => Ok(plyfold_worktree::diff_with(&self.diff_worktree(id)?, options)?),
            DiffView::Working => {
                let (_, dir) = self.git_workspace(id)?;
                Ok(plyfold_worktree::working_diff_with(&dir, options)?)
            }
            DiffView::Session => {
                let record = self.reconcile_workspace(id)?;
                let wt = worktree_of(&record).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
                Ok(plyfold_worktree::candidate_diff_with(&wt, options)?)
            }
            DiffView::Branch(target) => {
                let (_, dir) = self.git_workspace(id)?;
                Ok(plyfold_worktree::branch_diff_with(&dir, &target, options)?)
            }
            DiffView::Turn { before, after } => {
                let dir = turn_dir(&self.inner, id).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
                self.verify_folder(&dir)?;
                Ok(plyfold_worktree::turns::changes(&dir, &before, &after, true, options)?)
            }
        }
    }

    pub fn diff_branches(&self, id: &str) -> Result<(Option<String>, Vec<plyfold_worktree::history::Branch>), CoreError> {
        let (dir, base) = self.git_dir(id)?;
        Ok((base, plyfold_worktree::history::branches(&dir)?))
    }

    pub fn git_checkout(&self, id: &str, target: plyfold_worktree::history::Checkout) -> Result<(), CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        self.with_idle_git_workspace(id, &dir, || plyfold_worktree::history::checkout(&dir, target))
    }

    /// Run a change to a checkout only while no session is working in it and no other change to it is running
    fn with_idle_git_workspace<T>(&self, id: &str, dir: &Path, operation: impl FnOnce() -> Result<T, plyfold_worktree::WorktreeError>) -> Result<T, CoreError> {
        struct CheckoutGuard<'a> {
            set: &'a Mutex<HashSet<PathBuf>>,
            root: PathBuf,
        }
        impl Drop for CheckoutGuard<'_> {
            fn drop(&mut self) {
                self.set.lock().unwrap().remove(&self.root);
            }
        }
        let root = plyfold_worktree::repo_root(dir)?;
        let root = root.canonicalize().unwrap_or(root);
        let _guard = {
            let mut checkouts = self.inner.checkouts.lock().unwrap();
            if checkouts.contains(&root)
                || self.inner.store.list_sessions()?.iter().any(|record| {
                    matches!(record.status, SessionStatus::Starting | SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled)
                        && session_in_workspace(record, &root)
                })
            {
                return Err(CoreError::Busy(id.into()));
            }
            checkouts.insert(root.clone());
            CheckoutGuard { set: &self.inner.checkouts, root }
        };
        operation().map_err(Into::into)
    }

    pub fn git_info(&self, id: &str) -> Result<plyfold_worktree::remote::GitInfo, CoreError> {
        let (dir, base) = self.git_dir(id)?;
        Ok(plyfold_worktree::remote::info(&dir, base.as_deref())?)
    }

    /// Read the checkout that the session was opened from, without changing its workspace.
    pub fn git_original_info(&self, id: &str) -> Result<plyfold_worktree::remote::GitInfo, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        let dir = rec.repo_path.as_deref().filter(|_| !rec.chat && rec.side_of.is_none()).map(Path::new).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        self.check_repo(dir)?;
        let base = plyfold_worktree::remote::remote_default(dir);
        Ok(plyfold_worktree::remote::info(dir, base.as_deref())?)
    }

    pub fn git_fetch(&self, id: &str) -> Result<(), CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::remote::fetch(&dir)?)
    }

    /// Whether a PR can be opened from the session's folder with gh (installed, an origin, signed in to its host)
    pub fn gh_status(&self, id: &str) -> Result<plyfold_worktree::remote::GhStatus, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::remote::gh_status(&dir))
    }

    /// Fails unless the session's folder still has the branch checked out that the person was shown
    pub fn git_still_on(&self, id: &str, shown: &str) -> Result<(), CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::remote::still_on(&dir, shown)?)
    }

    pub fn git_push(&self, id: &str) -> Result<String, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        let upstream = plyfold_worktree::remote::push(&dir)?;
        Ok(self.pushed(id, upstream))
    }

    /// Push for someone who sees the folder from afar: only the branch they were shown, and not mid-turn
    pub fn git_push_shown(&self, id: &str, shown: &str) -> Result<String, CoreError> {
        use plyfold_worktree::remote;
        let (_, dir) = self.git_workspace(id)?;
        let upstream = self.with_idle_git_workspace(id, &dir, || remote::still_on(&dir, shown).and_then(|()| remote::push(&dir)))?;
        Ok(self.pushed(id, upstream))
    }

    fn pushed(&self, id: &str, upstream: String) -> String {
        self.inner.notice_at(
            NoticeLevel::Push,
            id,
            plyfold_i18n::tr!(
                "{upstream} に push しました",
                "Pushed to {upstream}",
                "已推送到 {upstream}",
                "Se hizo push a {upstream}",
                "Push feito para {upstream}",
                "Push effectué vers {upstream}",
                "{upstream}에 push했습니다",
                "Отправлено в {upstream}"
            ),
        );
        upstream
    }

    /// Pull (fast-forward only). Not mid-turn: it changes files under the agent
    pub fn git_pull(&self, id: &str) -> Result<(), CoreError> {
        let rec = self.inner.store.get_session(id)?;
        if matches!(rec.status, SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled | SessionStatus::Starting) {
            return Err(CoreError::Busy(id.into()));
        }
        let (_, dir) = self.git_workspace(id)?;
        plyfold_worktree::remote::pull(&dir)?;
        self.inner.notice_at(
            NoticeLevel::Pull,
            id,
            plyfold_i18n::tr!(
                "リモートの新しいコミットを pull しました",
                "Pulled the new commits from the remote",
                "已拉取远程的新提交",
                "Se hizo pull de los nuevos commits del remoto",
                "Pull feito dos novos commits do remoto",
                "Pull des nouveaux commits depuis le dépôt distant effectué",
                "원격 저장소에서 새 커밋을 가져왔습니다",
                "Новые коммиты получены из удалённого репозитория"
            ),
        );
        Ok(())
    }

    /// Sync a branch that both this checkout and the remote moved on: pull with rebase, then push. In a session's own
    /// worktree a conflict is left in place to be resolved (by the agent, or by hand) and returned; in the repository
    /// folder itself, the person's own checkout, it is aborted so the folder is as it was. Not mid-turn,
    /// and only on the branch `shown`, where the person was asked about one
    pub fn git_sync(&self, id: &str, shown: Option<&str>) -> Result<SyncOutcome, CoreError> {
        use plyfold_worktree::remote::{self, OnConflict};
        let (rec, dir) = self.git_workspace(id)?;
        let on_conflict = if rec.worktree_path.is_some() { OnConflict::Keep } else { OnConflict::Abort };
        // The push too: a turn that starts in between could commit more
        let done = self.with_idle_git_workspace(id, &dir, || {
            shown.map_or(Ok(()), |shown| remote::still_on(&dir, shown))?;
            Ok(match remote::pull_rebase(&dir, on_conflict)? {
                Some(stopped) => Err(stopped),
                None => Ok(remote::push(&dir)?),
            })
        })?;
        let upstream = match done {
            Ok(upstream) => upstream,
            Err(stopped) => {
                let count = stopped.conflict.files.len();
                self.inner.notice_warn(
                    id,
                    plyfold_i18n::tr!(
                        "リモートの変更との競合により、リベースが停止しています（{count} ファイル）",
                        "The rebase stopped on conflicts with the remote's changes ({count} files)",
                        "变基因与远程的更改冲突而停止（{count} 个文件）",
                        "El rebase se detuvo por conflictos con los cambios del remoto ({count} archivos)",
                        "O rebase parou por conflitos com as alterações do remoto ({count} arquivos)",
                        "Le rebase s'est arrêté sur des conflits avec les modifications du dépôt distant ({count} fichiers)",
                        "원격의 변경 사항과 충돌하여 리베이스가 멈췄습니다({count}개 파일)",
                        "Перебазирование остановилось из-за конфликтов с удалёнными изменениями (файлов: {count})"
                    ),
                );
                return Ok(SyncOutcome { pushed: None, stopped: Some(stopped) });
            }
        };
        self.inner.notice_at(
            NoticeLevel::Push,
            id,
            plyfold_i18n::tr!(
                "リモートの変更にリベースし、{upstream} に push しました",
                "Brought in the remote's changes and pushed to {upstream}",
                "已合入远程的更改并推送到 {upstream}",
                "Se incorporaron los cambios del remoto y se hizo push a {upstream}",
                "As alterações do remoto foram incorporadas e o push foi feito para {upstream}",
                "Modifications du dépôt distant intégrées et push effectué vers {upstream}",
                "원격의 변경 사항을 반영하고 {upstream}에 push했습니다",
                "Изменения из удалённого репозитория получены, ветка отправлена в {upstream}"
            ),
        );
        Ok(SyncOutcome { pushed: Some(upstream), stopped: None })
    }

    /// Abort the merge or rebase that stopped in the session's folder, putting it back as it was. Not mid-turn
    pub fn git_abort(&self, id: &str) -> Result<(), CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        self.with_idle_git_workspace(id, &dir, || plyfold_worktree::remote::abort(&dir))?;
        self.inner.notice(
            id,
            plyfold_i18n::tr!(
                "中止し、元の状態に戻しました",
                "Aborted, and put back as it was",
                "已中止并恢复原状",
                "Se canceló y se dejó como estaba",
                "Cancelado, e tudo voltou ao estado anterior",
                "Annulé, et remis dans l'état d'avant",
                "중단하고 원래대로 되돌렸습니다",
                "Отменено, всё возвращено как было"
            ),
        );
        Ok(())
    }

    /// Ask the session's agent for a commit message for its uncommitted changes, in a turn kept out of the transcript.
    /// Refused while a turn runs
    pub async fn commit_message(&self, id: &str) -> Result<String, CoreError> {
        let engine = self.clone();
        let owned = id.to_string();
        let (diff, recent) = tokio::task::spawn_blocking(move || -> Result<_, CoreError> {
            let (_, dir) = engine.git_workspace(&owned)?;
            Ok((plyfold_worktree::working_diff(&dir)?, plyfold_worktree::remote::recent_subjects(&dir, 5)))
        })
        .await
        .map_err(std::io::Error::other)??;
        if diff.files.is_empty() {
            return Err(plyfold_worktree::WorktreeError::Op(plyfold_i18n::tr!(
                "コミットする変更がありません",
                "No changes to commit",
                "没有可提交的更改",
                "No hay cambios para hacer commit",
                "Não há alterações para fazer commit",
                "Aucune modification à committer",
                "커밋할 변경 사항이 없습니다",
                "Нет изменений для коммита"
            ))
            .into());
        }
        let answer = self.quiet_answer(id, &commit_message_prompt(&diff, &recent), COMMIT_MESSAGE_WAIT).await?.ok_or_else(|| {
            plyfold_worktree::WorktreeError::Op(plyfold_i18n::tr!(
                "エージェントが {} 秒以内にコミットメッセージを返しませんでした",
                "The agent did not answer with a commit message within {} seconds",
                "智能体未在 {} 秒内给出提交信息",
                "El agente no respondió con un mensaje de commit en {} segundos",
                "O agente não respondeu com uma mensagem de commit em {} segundos",
                "L'agent n'a pas proposé de message de commit en {} secondes",
                "에이전트가 {}초 안에 커밋 메시지를 답하지 않았습니다",
                "Агент не прислал сообщение коммита за {} сек.",
                COMMIT_MESSAGE_WAIT.as_secs()
            ))
        })?;
        let message = clean_commit_message(&answer);
        if message.is_empty() {
            return Err(plyfold_worktree::WorktreeError::Op(plyfold_i18n::tr!(
                "エージェントの応答からコミットメッセージを取得できませんでした",
                "Could not find a commit message in the agent's answer",
                "无法从智能体的回答中读出提交信息",
                "No se encontró un mensaje de commit en la respuesta del agente",
                "Não foi possível encontrar uma mensagem de commit na resposta do agente",
                "Aucun message de commit trouvé dans la réponse de l'agent",
                "에이전트의 답변에서 커밋 메시지를 찾지 못했습니다",
                "В ответе агента не найдено сообщение коммита"
            ))
            .into());
        }
        Ok(message)
    }

    pub fn pull_request(&self, id: &str) -> Result<Option<plyfold_worktree::remote::PullRequest>, CoreError> {
        let (rec, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::remote::pull_request(&dir, rec.linked_pr.as_deref())?)
    }

    /// Link the pull request the person names (its number or address, in the session's repository) in place of the one of
    /// the session's branch. None goes back to that one
    pub fn link_pull_request(&self, id: &str, reference: Option<&str>) -> Result<SessionRecord, CoreError> {
        let url = match reference {
            Some(text) => {
                let (_, dir) = self.git_workspace(id)?;
                Some(plyfold_worktree::pr::find(&dir, text)?.url)
            }
            None => None,
        };
        self.set_linked_pr(id, url.as_deref())
    }

    fn set_linked_pr(&self, id: &str, url: Option<&str>) -> Result<SessionRecord, CoreError> {
        self.inner.store.set_linked_pr(id, url)?;
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    /// The end of the log of a failed job of GitHub Actions. `pr` is the address of the pull request it ran for
    pub fn check_log(&self, id: &str, pr: &str, job: u64) -> Result<plyfold_worktree::pr::CheckLog, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::pr::check_log(&dir, pr, job)?)
    }

    /// What reviewers and others wrote on a pull request
    pub fn pr_feedback(&self, id: &str, pr: &str) -> Result<plyfold_worktree::pr::Feedback, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::pr::feedback(&dir, pr)?)
    }

    pub fn worktree_status(&self, id: &str) -> Result<plyfold_worktree::WtStatus, CoreError> {
        let rec = self.reconcile_workspace(id)?;
        let wt = worktree_of(&rec).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        Ok(plyfold_worktree::ops::status(&wt)?)
    }

    /// Rename the session's branch while it exists only on this machine (not pushed, so no pull request either). The
    /// records of every session on that worktree follow. Not mid-turn. Returns the new name
    pub fn rename_branch(&self, id: &str, name: &str) -> Result<String, CoreError> {
        let wt = self.idle_worktree(id)?;
        let renamed = self.with_idle_git_workspace(id, &wt.path, || plyfold_worktree::start::rename_branch(&wt, name))?;
        if renamed != wt.branch {
            self.inner.store.rename_branch(&wt.path.display().to_string(), &wt.branch, &renamed)?;
            for other in self.inner.store.list_sessions()? {
                if other.worktree_path.as_deref() == Some(&*wt.path.display().to_string()) {
                    self.inner.emit(EngineEvent::WorkspaceChanged { session: other });
                }
            }
            let from = &wt.branch;
            self.inner.notice(
                id,
                plyfold_i18n::tr!(
                    "ブランチ名を {from} から {renamed} に変更しました",
                    "Renamed the branch {from} to {renamed}",
                    "已将分支 {from} 重命名为 {renamed}",
                    "Se cambió el nombre de la rama {from} a {renamed}",
                    "A branch {from} foi renomeada para {renamed}",
                    "Branche {from} renommée en {renamed}",
                    "브랜치 이름을 {from}에서 {renamed}(으)로 바꿨습니다",
                    "Ветка {from} переименована в {renamed}"
                ),
            );
        }
        Ok(renamed)
    }

    /// Commit every change in the working tree (not allowed mid-turn)
    pub fn commit(&self, id: &str, message: &str) -> Result<String, CoreError> {
        self.commit_paths(id, message, None)
    }

    /// Commit the changes to the given files only (relative to the checkout), or all of them with None
    pub fn commit_paths(&self, id: &str, message: &str, paths: Option<&[String]>) -> Result<String, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        let hash = if rec.worktree_path.is_some() {
            let wt = self.idle_worktree(id)?;
            plyfold_worktree::verify(&wt)?;
            self.with_idle_git_workspace(id, &wt.path, || plyfold_worktree::ops::commit_paths(&wt.path, message, paths))?
        } else {
            // A session working in the repository itself commits there once nothing is running in it
            let (_, dir) = self.git_workspace(id)?;
            self.with_idle_git_workspace(id, &dir, || plyfold_worktree::ops::commit_paths(&dir, message, paths))?
        };
        self.inner.notice_at(
            NoticeLevel::Commit,
            id,
            plyfold_i18n::tr!(
                "コミットしました: {hash} {}",
                "Committed: {hash} {}",
                "已提交：{hash} {}",
                "Commit realizado: {hash} {}",
                "Commit feito: {hash} {}",
                "Commit effectué : {hash} {}",
                "커밋했습니다: {hash} {}",
                "Создан коммит {hash} {}",
                message.lines().next().unwrap_or("")
            ),
        );
        Ok(hash)
    }

    /// Merge into the branch the session started from (or, for sessions from before that was kept, the branch checked out
    /// in the original repository). Refused when the original repository has another branch checked out
    /// (or is not `shown`, the target the person was asked about)
    pub fn merge(&self, id: &str, shown: Option<&str>) -> Result<String, CoreError> {
        let wt = self.idle_worktree(id)?;
        let target = plyfold_worktree::ops::merge(&wt, shown)?;
        self.inner.notice_at(
            NoticeLevel::Merge,
            id,
            plyfold_i18n::tr!(
                "{} を {target} にマージしました",
                "Merged {} into {target}",
                "已将 {} 合并到 {target}",
                "Se fusionó {} en {target}",
                "Mesclado {} em {target}",
                "Fusion de {} dans {target} effectuée",
                "{0}을 {target}과 결합했습니다",
                "Слияние {0} в {target}",
                wt.branch
            ),
        );
        Ok(target)
    }

    /// Push the branch and open a PR with the given title and body (the session's title and a default body when
    /// absent). Returns its URL
    pub fn create_pr_with(&self, id: &str, title: Option<String>, body: Option<String>) -> Result<String, CoreError> {
        let wt = self.idle_worktree(id)?;
        let title = match title {
            Some(t) => t,
            None => self.inner.store.get_session(id)?.title,
        };
        let url = plyfold_worktree::ops::create_pr(&wt, &title, body.as_deref())?;
        // The branch has a pull request of its own now. It exists whatever becomes of the link
        if self.inner.store.get_session(id).is_ok_and(|rec| rec.linked_pr.is_some()) {
            let _ = self.set_linked_pr(id, None);
        }
        self.inner.notice_at(
            NoticeLevel::PullRequest,
            id,
            plyfold_i18n::tr!(
                "PR を作成しました: {url}",
                "Created a PR: {url}",
                "已创建 PR：{url}",
                "Se creó un PR: {url}",
                "PR criado: {url}",
                "PR créée : {url}",
                "PR 생성됨: {url}",
                "Создан PR: {url}"
            ),
        );
        Ok(url)
    }

    pub fn open_in_editor(&self, id: &str, prefer: &str) -> Result<String, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::ops::open_path_in_editor(&dir, prefer)?)
    }

    /// Cleanup after merging: stop the agent and delete the worktree and branch. The record stays; reopening runs in the original repository.
    /// Returns whether the worktree was actually removed. It is kept, and this session stays on it, while another session still uses it
    pub async fn cleanup_worktree(&self, id: &str) -> Result<bool, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        let wt = worktree_of(&rec).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        let others = rec.worktree_path.as_deref().map(|path| sessions_sharing_worktree(&self.inner, id, path)).transpose()?.unwrap_or_default();
        self.close_session(id).await?;
        if !others.is_empty() {
            self.inner.notice(
                id,
                plyfold_i18n::tr!(
                    "別のセッションが同じ worktree を使用しているため、worktree とブランチは保持しました",
                    "Kept the worktree and branch, because another session still uses them",
                    "另一个会话仍在使用同一 worktree，因此保留了 worktree 和分支",
                    "Se conservaron el worktree y la rama porque otra sesión aún los usa",
                    "O worktree e a branch foram mantidos porque outra sessão ainda os usa",
                    "Le worktree et la branche ont été conservés car une autre session les utilise encore",
                    "작업 트리와 브랜치를 유지했습니다. 다른 세션에서 여전히 이를 사용하고 있기 때문입니다.",
                    "Были сохранены worktree и branch, так как другая сессия все еще использует их."
                ),
            );
            return Ok(false);
        }
        self.check_repo(&wt.repo)?;
        let kept = self.inner.worktrees.remove(&wt, true)?;
        self.inner.store.set_workspace(id, rec.repo_path.as_deref(), None, None, None)?;
        if let Some(kept) = kept {
            self.inner.notice_warn(id, kept_branch_notice(&kept));
            return Ok(true);
        }
        self.inner.notice(
            id,
            plyfold_i18n::tr!(
                "worktree とブランチ {} を削除しました",
                "Removed the worktree and branch {}",
                "已清理 worktree 和分支 {}",
                "Se eliminaron el worktree y la rama {}",
                "Worktree e branch {} removidos",
                "Worktree et branche {} supprimés",
                "worktree와 branch {0}을 제거했습니다",
                "Удалено worktree и ветка {0}",
                wt.branch
            ),
        );
        Ok(true)
    }

    /// Reset the working tree to the base commit. Refused while another session uses the same worktree, so its files are not wiped
    pub fn discard(&self, id: &str) -> Result<(), CoreError> {
        let rec = self.inner.store.get_session(id)?;
        if let Some(path) = rec.worktree_path.as_deref()
            && !sessions_sharing_worktree(&self.inner, id, path)?.is_empty()
        {
            return Err(CoreError::SharedWorktree);
        }
        let wt = self.idle_worktree(id)?;
        plyfold_worktree::ops::discard(&wt)?;
        self.inner.notice(
            id,
            plyfold_i18n::tr!(
                "変更を破棄して、{} に戻しました",
                "Discarded the changes and reset to {}",
                "已放弃更改，并恢复到 {}",
                "Se descartaron los cambios y se restableció a {}",
                "Alterações descartadas e redefinido para {}",
                "Modifications annulées et réinitialisation à {}",
                "변경 사항을 취소하고 {0}으로 재설정합니다",
                "Отброшенные изменения, сброс на значение {0}",
                &wt.base[..wt.base.len().min(7)]
            ),
        );
        Ok(())
    }
}

/// What a sync did: pushed (to this upstream), or stopped on conflicts left in the worktree
#[derive(Debug, Clone, serde::Serialize)]
pub struct SyncOutcome {
    pub pushed: Option<String>,
    pub stopped: Option<plyfold_worktree::remote::Stopped>,
}

/// How long the agent has to answer with a commit message (it reads the whole diff)
const COMMIT_MESSAGE_WAIT: std::time::Duration = std::time::Duration::from_secs(120);

/// The diff put in the prompt is cut at this many bytes
const MAX_PROMPT_PATCH: usize = 48 * 1024;

/// The hidden prompt asking the agent for a commit message: the changed files, the patch (cut when long) and the
/// latest commit subjects, so the message can follow the repository's style and language
fn commit_message_prompt(diff: &Diff, recent: &[String]) -> String {
    let mut patch = diff.patch.as_str();
    let mut cut = false;
    if patch.len() > MAX_PROMPT_PATCH {
        let mut end = MAX_PROMPT_PATCH;
        while !patch.is_char_boundary(end) {
            end -= 1;
        }
        patch = &patch[..end];
        cut = true;
    }
    let files: Vec<String> = diff.files.iter().map(|f| format!("- {} (+{} -{})", f.path, f.added, f.removed)).collect();
    let mut text = String::from(
        "Write a git commit message for the uncommitted changes below. Reply with only the commit message: no explanation, no \
         quotes, no code fence. Use a short subject line, and a body after a blank line only when the change needs one. Do not \
         run any commands or edit any files.\n",
    );
    if !recent.is_empty() {
        text.push_str("\nFollow the style and language of the repository's recent commit subjects:\n");
        for subject in recent {
            text.push_str(&format!("- {subject}\n"));
        }
    }
    text.push_str(&format!("\nChanged files:\n{}\n\nDiff{}:\n{patch}", files.join("\n"), if cut { " (cut short)" } else { "" }));
    text
}

/// The commit message in the agent's answer: without a code fence or quotes around it, trimmed
fn clean_commit_message(answer: &str) -> String {
    let mut lines: Vec<&str> = answer.trim().lines().collect();
    if lines.first().is_some_and(|l| l.trim_start().starts_with("```")) {
        lines.remove(0);
        if let Some(end) = lines.iter().rposition(|l| l.trim_start().starts_with("```")) {
            lines.truncate(end);
        }
    }
    let text = lines.join("\n");
    let text = text.trim();
    let unquoted = ['"', '\'', '`'].iter().find_map(|q| text.strip_prefix(*q).and_then(|t| t.strip_suffix(*q))).filter(|t| !t.contains('\n'));
    unquoted.unwrap_or(text).trim().to_string()
}

/// Other sessions whose worktree is this directory. A store error is returned rather than treated as "nobody",
/// which would otherwise delete a worktree that is still in use
pub(crate) fn sessions_sharing_worktree(inner: &Inner, id: &str, worktree_path: &str) -> Result<Vec<String>, CoreError> {
    Ok(inner
        .store
        .list_sessions()?
        .into_iter()
        .filter(|s| s.id != id && s.side_of.is_none() && s.worktree_path.as_deref() == Some(worktree_path))
        .map(|s| s.id)
        .collect())
}

/// Says that the worktree was removed but its branch was kept, because it holds commits found nowhere else
pub(crate) fn kept_branch_notice(kept: &plyfold_worktree::KeptBranch) -> String {
    let (branch, count, against) = (&kept.branch, kept.commits, &kept.against);
    plyfold_i18n::tr!(
        "worktree は削除しましたが、ブランチ {branch} には {against} に含まれないコミットが {count} 件あるため、保持しました。不要な場合は git branch -D {branch} で削除できます",
        "Removed the worktree, but kept the branch {branch}: {against} does not have {count} of its commits. If you no longer need them, delete it with git branch -D {branch}",
        "已删除 worktree，但保留了分支 {branch}：它有 {count} 个 {against} 中没有的提交。如果不再需要，可以用 git branch -D {branch} 删除",
        "Se eliminó el worktree, pero se conservó la rama {branch}: {against} no tiene {count} de sus commits. Si ya no los necesitas, elimínala con git branch -D {branch}",
        "O worktree foi removido, mas a branch {branch} foi mantida: {against} não tem {count} de seus commits. Se não precisar mais deles, exclua-a com git branch -D {branch}",
        "Le worktree a été supprimé, mais la branche {branch} a été conservée : {against} n'a pas {count} de ses commits. Si vous n'en avez plus besoin, supprimez-la avec git branch -D {branch}",
        "worktree는 삭제했지만 브랜치 {branch}에는 {against}에 없는 커밋이 {count}개 있어 남겨 두었습니다. 필요 없으면 git branch -D {branch}로 삭제할 수 있습니다",
        "Worktree удалён, но ветка {branch} сохранена: в {against} нет её коммитов ({count}). Если они больше не нужны, удалите её командой git branch -D {branch}"
    )
}

pub(crate) fn worktree_of(rec: &SessionRecord) -> Option<Worktree> {
    Some(Worktree {
        repo: PathBuf::from(rec.repo_path.as_ref()?),
        path: PathBuf::from(rec.worktree_path.as_ref()?),
        branch: rec.branch.clone()?,
        base: rec.base_ref.clone()?,
        base_branch: rec.base_branch.clone(),
    })
}

impl Engine {
    /// Refuse a folder in a session's worktree whose `.git` is no longer the repository's (see plyfold_worktree::verify),
    /// and one in a repository that is not trusted, before git reads the files there. Any other folder passes
    pub fn verify_folder(&self, dir: &Path) -> Result<(), CoreError> {
        verify_folder(&self.inner, dir)
    }
}

pub(crate) fn verify_worktree_folder(inner: &Inner, dir: &Path) -> Result<(), CoreError> {
    let sessions = inner.store.list_worktree_sessions()?;
    let owner = sessions.iter().find(|r| r.worktree_path.as_deref().is_some_and(|path| dir.starts_with(path)));
    if let Some(wt) = owner.and_then(worktree_of) {
        plyfold_worktree::verify(&wt)?;
    }
    Ok(())
}

pub(crate) fn verify_folder(inner: &Inner, dir: &Path) -> Result<(), CoreError> {
    verify_worktree_folder(inner, dir)?;
    inner.check_repo(dir)
}

pub(crate) fn session_in_workspace(rec: &SessionRecord, root: &Path) -> bool {
    if rec.chat {
        return false;
    }
    let Some(dir) = rec.worktree_path.as_deref().or(rec.repo_path.as_deref()) else { return false };
    let Ok(canonical) = Path::new(dir).canonicalize() else { return false };
    canonical == root
        || (canonical.starts_with(root)
            && plyfold_worktree::repo_root(Path::new(dir)).ok().and_then(|top| top.canonicalize().ok()).is_some_and(|top| top == root))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_commit_message_out_of_an_answer() {
        assert_eq!(clean_commit_message("  Fix the login form\n"), "Fix the login form");
        assert_eq!(clean_commit_message("\"Fix the login form\""), "Fix the login form");
        assert_eq!(clean_commit_message("```text\nFix the form\n\nIt sent twice.\n```\n"), "Fix the form\n\nIt sent twice.");
        assert_eq!(clean_commit_message("```\nAdd a\n```"), "Add a");
        // Quotes are only taken off a one-line message
        assert_eq!(clean_commit_message("\"a\nb\""), "\"a\nb\"");
        assert_eq!(clean_commit_message("   "), "");
    }

    #[test]
    fn commit_message_prompt_lists_files_and_cuts_a_long_patch() {
        let diff = Diff {
            files: vec![plyfold_worktree::FileStat { path: "src/a.rs".into(), added: 3, removed: 1, untracked: false, binary: false }],
            patch: "あ".repeat(MAX_PROMPT_PATCH),
        };
        let prompt = commit_message_prompt(&diff, &["Fix the build".into()]);
        assert!(prompt.contains("- src/a.rs (+3 -1)"));
        assert!(prompt.contains("- Fix the build"));
        assert!(prompt.contains("(cut short)"));
        assert!(prompt.len() < MAX_PROMPT_PATCH + 2048);
        let short = commit_message_prompt(&Diff { files: diff.files.clone(), patch: "+x\n".into() }, &[]);
        assert!(!short.contains("cut short") && !short.contains("recent commit"));
    }
}
