//! Starting sessions: in a repository (with a worktree of its own, set up from the repository's settings), as an
//! everyday conversation, and reopening or moving one

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use plyfold_store::{NewSession, SessionRecord};
use serde_json::Value;

use crate::launch::{Resume, session_port, stop_agent};
use crate::options::{chat_mode, read_only_mode};
use crate::{Category, CoreError, Engine, EngineEvent, plugins, repos};

#[derive(Debug, Clone, Default)]
pub struct StartSession {
    /// Profile name or agent name
    pub profile: String,
    pub title: String,
    /// Repository (or directory) to work in
    pub repo: PathBuf,
    /// If true, create a dedicated worktree for the session (repo must be a git repository)
    pub worktree: bool,
    /// The branch the worktree starts from ("main", "origin/main"). None: the remote's default branch, else the branch
    /// checked out in the repository (see plyfold_worktree::start)
    pub base: Option<String>,
    /// What the worktree's branch is named after (the first prompt). None: the title
    pub branch_hint: Option<String>,
    /// The session whose agent asked for this one (see [`SessionRecord::delegate_of`]). Part of the record from the start,
    /// so nothing lists the new session as one of its own, not even for a moment
    pub delegate_of: Option<String>,
}

/// A commit a worktree starts from instead of a branch: what the asking session has checked out, or another session's work
pub(crate) struct StartCommit {
    pub commit: String,
    /// The branch the work is merged into (see [`SessionRecord::base_branch`])
    pub base_branch: Option<String>,
    /// Run the setup on it. Not when neither that session nor the new one may run commands: the setup runs what the
    /// files say
    pub set_up: bool,
}

impl Engine {
    pub async fn start_session(&self, req: StartSession) -> Result<SessionRecord, CoreError> {
        self.start_session_with_created(req, |_| {}).await
    }

    pub async fn start_session_with_created(&self, req: StartSession, created: impl FnOnce(&SessionRecord) + Send) -> Result<SessionRecord, CoreError> {
        self.admit_repo_async(&req.repo).await?;
        self.start_session_from(req, None, created).await
    }

    /// A session whose worktree starts from `base` instead of a start branch (see [`StartSession::base`]).
    /// Agents start sessions here: unlike `start_session`, it trusts no repository
    pub(crate) async fn start_session_from(
        &self,
        req: StartSession,
        base: Option<StartCommit>,
        created: impl FnOnce(&SessionRecord) + Send,
    ) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        self.check_repo_async(&req.repo).await?;
        let agent = inner.agent_of(&req.profile);
        let name_from = req.branch_hint.clone().unwrap_or_else(|| req.title.clone());
        let start_branch = req.base.clone();
        let set_up = base.as_ref().is_none_or(|from| from.set_up);
        let rec = inner.store.create_session(NewSession {
            title: req.title,
            profile: req.profile.clone(),
            agent,
            delegate_of: req.delegate_of,
            ..Default::default()
        })?;
        inner.emit(EngineEvent::SessionCreated { session: rec.clone() });
        created(&rec);

        // `git worktree add` can take a while in a large repository: off the async workers
        let prepared: Result<PathBuf, CoreError> = {
            let (inner, repo, id, worktree) = (inner.clone(), req.repo.clone(), rec.id.clone(), req.worktree);
            tokio::task::spawn_blocking(move || {
                if worktree {
                    // From a commit (a session another one asked for), or from a start branch, fetched first
                    let wt = match base {
                        Some(from) => inner.worktrees.create_at(&repo, &id, &from.commit, &name_from, from.base_branch)?,
                        None => inner.worktrees.create_session(&repo, &id, &plyfold_worktree::start::SessionStart { base: start_branch, name_from })?,
                    };
                    inner.store.set_base_branch(&id, wt.base_branch.as_deref())?;
                    inner.store.set_workspace(
                        &id,
                        Some(&wt.repo.display().to_string()),
                        Some(&wt.path.display().to_string()),
                        Some(&wt.branch),
                        Some(&wt.base),
                    )?;
                    Ok(wt.path)
                } else {
                    inner.store.set_workspace(&id, Some(&repo.display().to_string()), None, None, None)?;
                    Ok(repo)
                }
            })
            .await
            .unwrap_or_else(|e| Err(CoreError::SessionMessage(e.to_string())))
        };
        let cwd = match prepared {
            Ok(c) => c,
            Err(e) => {
                inner.workspace_failed(&rec.id, &e);
                return Err(e);
            }
        };
        // SessionCreated went out before the workspace was set: send the record again with its repository and worktree
        inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(&rec.id)? });
        if req.worktree
            && let Some(repo) = inner.store.get_session(&rec.id)?.repo_path
        {
            self.prepare_worktree(&rec.id, Path::new(&repo), &cwd, set_up).await;
        }
        self.apply_default_reviewer(&rec.id).await;
        self.launch(&rec.id, &req.profile, &cwd, Resume::New).await?;
        self.spawn_hooks(&rec.id, plugins::HookEvent::SessionCreated, Value::Null);
        Ok(inner.store.get_session(&rec.id)?)
    }

    /// Where a session that `asker` starts in `repo` begins: at the commit `asker` has checked out, in its worktree or in
    /// the repository's folder. Without an asker here (another computer's), at the folder's. Nothing is fetched. None
    /// without a commit. `runs_commands`: whether the new session may run commands
    pub(crate) async fn start_commit(&self, repo: &str, asker: Option<&SessionRecord>, runs_commands: bool) -> Result<Option<StartCommit>, CoreError> {
        let repo = PathBuf::from(repo);
        self.check_repo_async(&repo).await?;
        // A worktree that was removed leaves the repository's folder
        let theirs = asker.and_then(crate::git::worktree_of).filter(|wt| wt.path.exists());
        tokio::task::spawn_blocking(move || {
            let Some(wt) = theirs else {
                let base_branch = plyfold_worktree::current_branch(&repo);
                return Ok(plyfold_worktree::head(&repo).map(|commit| StartCommit { commit, base_branch, set_up: true }));
            };
            plyfold_worktree::verify(&wt)?;
            let Some(commit) = plyfold_worktree::head(&wt.path) else { return Ok(None) };
            // The setup runs what the files say: files an agent committed are run only for a session that may run commands
            let known = commit == wt.base || plyfold_worktree::start::default_base(&repo).is_some_and(|b| plyfold_worktree::start::holds(&repo, &b, &commit));
            Ok(Some(StartCommit { commit, base_branch: wt.base_branch, set_up: runs_commands || known }))
        })
        .await
        .unwrap_or_else(|e| Err(CoreError::SessionMessage(e.to_string())))
    }

    /// A repository can name the profile that reviews its sessions from the start (the Repositories screen)
    async fn apply_default_reviewer(&self, id: &str) {
        let inner = &self.inner;
        let Ok(rec) = inner.store.get_session(id) else { return };
        let Some(repo) = rec.repo_path.as_deref() else { return };
        let reviewer = inner.repos.get(repo).reviewer;
        let reviewer = reviewer.trim();
        if reviewer.is_empty() || rec.chat || rec.review || rec.side_of.is_some() {
            return;
        }
        if let Err(e) = self.set_reviewer(id, Some(reviewer)).await {
            inner.notice_err(
                id,
                plyfold_i18n::tr!(
                    "このリポジトリの既定のレビュアーを設定できません: {e}",
                    "Cannot set this repository's default reviewer: {e}",
                    "无法设置此仓库的默认审阅者：{e}",
                    "No se puede establecer el revisor predeterminado de este repositorio: {e}",
                    "Não é possível definir o revisor padrão deste repositório: {e}",
                    "Impossible de définir le réviseur par défaut de ce dépôt : {e}",
                    "이 리포지셔리의 기본 검토자를 설정할 수 없습니다: {e}",
                    "Не возможно установить обычного ревизора для этого репозитория: {e}"
                ),
            );
        }
    }

    /// A new worktree gets the repository's untracked files it needs (the Repositories screen, and `.worktreeinclude`)
    /// and, with `set_up`, runs its setup script and the setup commands of `.plyfold.yaml`, before the agent starts. Problems are
    /// reported in the conversation; the session starts anyway
    async fn prepare_worktree(&self, id: &str, repo: &Path, worktree: &Path, set_up: bool) {
        let inner = &self.inner;
        let settings = inner.repos.get(&repo.display().to_string());
        if !settings.copy.is_empty() {
            let (done, problems) = repos::copy_files(repo, worktree, &settings.copy);
            if !done.is_empty() {
                inner.notice_ok(
                    id,
                    plyfold_i18n::tr!(
                        "worktree にコピーしました: {}",
                        "Copied into the worktree: {}",
                        "已复制到 worktree：{}",
                        "Copiado en el worktree: {}",
                        "Copiado para o worktree: {}",
                        "Copié dans le worktree : {}",
                        "worktree에 복사된 내용: {0}",
                        "Передана в worktree: {0}",
                        done.join(", ")
                    ),
                );
            }
            for p in problems {
                inner.notice_warn(
                    id,
                    plyfold_i18n::tr!(
                        "コピーできませんでした: {p}",
                        "Could not copy: {p}",
                        "无法复制：{p}",
                        "No se pudo copiar: {p}",
                        "Não foi possível copiar: {p}",
                        "Impossible de copier : {p}",
                        "복사할 수 없습니다: {p}",
                        "Невозможно копировать: {p}"
                    ),
                );
            }
        }
        inner.copy_included(id, repo, worktree);
        if set_up {
            self.set_up_worktree(id, repo, worktree, settings.setup.trim()).await;
        }
    }

    /// The setup script saved in Plyfold's settings for the repository (the Repositories screen)
    pub(crate) async fn run_settings_script(&self, id: &str, repo: &Path, worktree: &Path, script: &str) {
        let inner = &self.inner;
        if script.is_empty() {
            return;
        }
        let script = script.to_string();
        inner.notice(
            id,
            plyfold_i18n::tr!(
                "セットアップスクリプトを実行しています",
                "Running the setup script",
                "正在运行准备脚本",
                "Ejecutando el script de configuración",
                "Executando o script de configuração",
                "Exécution du script de configuration",
                "설치 스크립트 실행",
                "Запуск скрипты установки"
            ),
        );
        let log = inner.data_dir.join("setup-logs").join(format!("{id}.log"));
        let (wt, repo) = (worktree.to_path_buf(), repo.to_path_buf());
        let port = session_port(inner, id).ok().flatten();
        let run = tokio::task::spawn_blocking(move || repos::run_setup(&script, &wt, &repo, port, &log)).await;
        let note = match run {
            Ok(Ok(r)) if r.ok => plyfold_i18n::tr!(
                "セットアップスクリプトが完了しました（{} 秒）",
                "The setup script finished ({} s)",
                "准备脚本已完成（{} 秒）",
                "El script de configuración terminó ({} s)",
                "O script de configuração terminou ({} s)",
                "Le script de configuration s'est terminé ({} s)",
                "설치 스크립트가 완료되었습니다 ({0} 초)",
                "Скрипт настройки завершен (время: {0} с)",
                r.elapsed.as_secs()
            ),
            Ok(Ok(r)) if r.timed_out => plyfold_i18n::tr!(
                "セットアップスクリプトが 15 分以内に完了しなかったため、停止しました。出力の末尾:\n{}",
                "Stopped the setup script after 15 minutes. Last output:\n{}",
                "准备脚本 15 分钟内未完成，已停止。最后的输出：\n{}",
                "Se detuvo el script de configuración después de 15 minutos. Última salida:\n{}",
                "O script de configuração foi interrompido após 15 minutos. Última saída:\n{}",
                "Le script de configuration a été arrêté après 15 minutes. Dernière sortie :\n{}",
                "설정 스크립트가 15분을 넘겨 중단했습니다. 마지막 출력:\n{}",
                "Скрипт настройки остановлен через 15 минут. Последний вывод:\n{}",
                r.tail
            ),
            Ok(Ok(r)) => plyfold_i18n::tr!(
                "セットアップスクリプトが失敗しました。出力の末尾:\n{}",
                "The setup script failed. Last output:\n{}",
                "准备脚本失败。最后的输出：\n{}",
                "El script de configuración falló. Última salida:\n{}",
                "O script de configuração falhou. Última saída:\n{}",
                "Le script de configuration a échoué. Dernière sortie :\n{}",
                "설정 스크립트가 실패했습니다. 마지막 출력:\n{}",
                "Не удалось выполнить скрипт настройки. Последний вывод:\n{}",
                r.tail
            ),
            Ok(Err(e)) => plyfold_i18n::tr!(
                "セットアップスクリプトを実行できません: {e}",
                "Cannot run the setup script: {e}",
                "无法运行准备脚本：{e}",
                "No se puede ejecutar el script de configuración: {e}",
                "Não é possível executar o script de configuração: {e}",
                "Impossible d'exécuter le script de configuration : {e}",
                "설치 스크립트를 실행할 수 없습니다: {e}",
                "Невозможно запустить скрипт установки: {e}"
            ),
            Err(e) => plyfold_i18n::tr!(
                "セットアップスクリプトを実行できません: {e}",
                "Cannot run the setup script: {e}",
                "无法运行准备脚本：{e}",
                "No se puede ejecutar el script de configuración: {e}",
                "Não é possível executar o script de configuração: {e}",
                "Impossible d'exécuter le script de configuration : {e}",
                "설치 스크립트를 실행할 수 없습니다: {e}",
                "Невозможно запустить скрипт установки: {e}"
            ),
        };
        inner.notice(id, note);
    }

    /// Settings of a repository (empty ones when it has none)
    pub fn repo_settings(&self, repo: &str) -> repos::RepoSettings {
        self.inner.repos.get(repo)
    }

    pub fn set_repo_settings(&self, repo: &str, settings: repos::RepoSettings) -> Result<(), CoreError> {
        Ok(self.inner.repos.set(repo, settings)?)
    }

    /// Repositories Plyfold knows: the ones sessions worked in, and the ones with settings
    pub fn known_repos(&self) -> Result<Vec<String>, CoreError> {
        let mut all: std::collections::BTreeSet<String> = self.inner.repos.all().into_keys().collect();
        for s in self.inner.store.list_sessions()? {
            if !s.chat
                && s.side_of.is_none()
                && let Some(r) = s.repo_path
            {
                all.insert(r);
            }
        }
        Ok(all.into_iter().collect())
    }

    /// An everyday conversation: no repository, but a folder of its own (agents need one to work in), under the data
    /// directory. Plyfold's chat policy answers its permission requests (see Policy::Chat)
    pub async fn start_chat(&self, profile: &str, title: &str) -> Result<SessionRecord, CoreError> {
        self.start_chat_with_created(profile, title, |_| {}).await
    }

    pub async fn start_chat_with_created(&self, profile: &str, title: &str, created: impl FnOnce(&SessionRecord) + Send) -> Result<SessionRecord, CoreError> {
        self.start_chat_session(profile, title, false, None, created).await
    }

    pub(crate) async fn start_chat_session(
        &self,
        profile: &str,
        title: &str,
        review: bool,
        review_of: Option<&str>,
        created: impl FnOnce(&SessionRecord) + Send,
    ) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let agent = inner.agent_of(profile);
        let rec = inner.store.create_session(NewSession {
            title: title.to_string(),
            profile: profile.to_string(),
            agent,
            chat: true,
            review,
            side_of: review_of.map(str::to_owned),
            ..Default::default()
        })?;
        let dir = self.inner.chat_dir(&rec.id);
        if let Err(e) = std::fs::create_dir_all(&dir) {
            inner.store.delete_session(&rec.id)?;
            return Err(CoreError::Io(e));
        }
        inner.store.set_workspace(&rec.id, Some(&dir.display().to_string()), None, None, None)?;
        let rec = inner.store.get_session(&rec.id)?;
        inner.emit(EngineEvent::SessionCreated { session: rec.clone() });
        created(&rec);
        self.launch(&rec.id, profile, &dir, Resume::New).await?;
        // A mode in which the agent asks before acting (so Plyfold's policy answers) or only reads, rather than one that
        // acts on its own (Claude Code's auto, for example)
        let info = self.session_info(&rec.id);
        match info.as_ref().and_then(|info| review.then(|| read_only_mode(info)).flatten().or_else(|| chat_mode(info))) {
            Some(mode) => {
                let _ = self.set_category(&rec.id, Category::Mode, &mode).await;
            }
            // The agent has modes, but none Plyfold knows to ask before acting: its own default may act without asking,
            // and then no request reaches Plyfold's policy
            None if info.is_some_and(|i| !i.modes.is_empty() || i.option(Category::Mode).is_some()) => {
                inner.notice(
                    &rec.id,
                    plyfold_i18n::tr!(
                        "このエージェントには、操作前に確認するモードがありません。会話でも、エージェントが確認なしでファイルの編集やコマンドの実行を行う場合があります",
                        "This agent has no mode Plyfold knows to ask before acting, so even in a conversation it may edit files or run commands without asking",
                        "未找到此智能体在操作前确认的模式，因此即使在对话中，智能体也可能不经确认就编辑文件或执行命令",
                        "Este agente no tiene ningún modo que Plyfold reconozca para preguntar antes de actuar, por lo que incluso en una conversación puede editar archivos o ejecutar comandos sin preguntar",
                        "Este agente não tem nenhum modo que o Plyfold reconheça para perguntar antes de agir, portanto, mesmo em uma conversa, ele pode editar arquivos ou executar comandos sem perguntar",
                        "Cet agent ne dispose d'aucun mode reconnu par Plyfold pour demander avant d'agir ; même dans une conversation, il peut donc modifier des fichiers ou exécuter des commandes sans demander", "이 에이전트는 행동을 취하기 전에 요청을 받는 모드가 없습니다. 따라서 대화 중에도 요청 없이 파일을 편집하거나 명령을 실행할 수 있습니다.", "Этот агент не имеет режима, который позволял бы ему спрашивать разрешение перед выполнением действий. Поэтому даже в процессе разговора он может редактировать файлы или выполнять команды без какого-либо разрешения."
                    ),
                );
            }
            None => {}
        }
        Ok(inner.store.get_session(&rec.id)?)
    }

    /// Restart the agent for a stopped session. If supported, session/load restores the full context
    pub async fn reopen_session(&self, id: &str) -> Result<(), CoreError> {
        if self.is_running(id) {
            return Err(CoreError::AlreadyRunning(id.into()));
        }
        let rec = self.reconcile_workspace(id)?;
        let cwd = rec.worktree_path.clone().or(rec.repo_path.clone()).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        if rec.chat {
            std::fs::create_dir_all(&cwd)?;
        }
        let resume = match rec.acp_session_id {
            Some(session_id) => Resume::Load { session_id, adopted: false },
            None => Resume::New,
        };
        self.launch(id, &rec.profile, Path::new(&cwd), resume).await?;
        if rec.side_of.is_some()
            && let Some(mode) = self.side_mode(id)
        {
            let _ = self.set_category(id, Category::Mode, &mode).await;
        }
        Ok(())
    }

    /// Move a session that works in a folder directly (no worktree) to another folder. Its agent is stopped and the
    /// conversation reopened there with session/load, so the next turn works in the new folder. Refused mid-turn, with
    /// a question or permission open, and for agents that cannot reopen a conversation
    pub async fn change_folder(&self, id: &str, path: &str) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let rec = inner.store.get_session(id)?;
        if rec.chat || rec.side_of.is_some() || rec.worktree_path.is_some() || rec.repo_path.is_none() {
            return Err(CoreError::FolderFixed);
        }
        let dir = plyfold_worktree::plain_canonical(Path::new(path)).filter(|d| d.is_dir()).ok_or_else(|| CoreError::NoFolder(path.into()))?;
        let dir = dir.to_string_lossy().into_owned();
        if rec.repo_path.as_deref() == Some(dir.as_str()) {
            return Ok(rec);
        }
        self.admit_repo_async(Path::new(&dir)).await?;
        let live = inner.live.lock().unwrap().get(id).cloned();
        if let Some(live) = &live {
            if !live.client.supports_load_session() {
                return Err(CoreError::CannotReload);
            }
            if live.in_turn.load(Ordering::SeqCst) || !live.permissions.lock().unwrap().is_empty() || !live.forms.lock().unwrap().is_empty() {
                return Err(CoreError::Busy(id.into()));
            }
        }
        {
            let _turn = self.reserve_turn_start(id)?;
            if let Some(live) = live {
                {
                    let mut map = inner.live.lock().unwrap();
                    if !map.get(id).is_some_and(|current| Arc::ptr_eq(current, &live)) || live.in_turn.load(Ordering::SeqCst) {
                        return Err(CoreError::Busy(id.into()));
                    }
                    map.remove(id);
                }
                stop_agent(inner, id, &live).await;
            }
            inner.store.set_workspace(id, Some(&dir), None, None, None)?;
            // It was a pull request of the folder before
            inner.store.set_linked_pr(id, None)?;
        }
        inner.notice(
            id,
            plyfold_i18n::tr!(
                "作業ディレクトリを {dir} に変更しました",
                "Moved the working folder to {dir}",
                "已将工作文件夹移到 {dir}",
                "Se movió la carpeta de trabajo a {dir}",
                "A pasta de trabalho foi movida para {dir}",
                "Dossier de travail déplacé vers {dir}",
                "작업 폴더를 {dir}(으)로 옮겼습니다",
                "Рабочая папка перемещена в {dir}"
            ),
        );
        self.reopen_session(id).await?;
        Ok(inner.store.get_session(id)?)
    }
}
