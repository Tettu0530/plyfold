//! Per-repository setup declared in the repository itself: `.worktreeinclude` (untracked files copied into a new
//! worktree) and the `setup` commands of `.plyfold.yaml`.
//!
//! The commands come with the repository, so they never run silently: the first time (and whenever the list
//! changes) the session shows them and waits for the person to allow or skip them. An allowed list is remembered per
//! repository in `<state dir>/setup-approvals.json`, by a fingerprint of the commands. A failed or skipped setup does
//! not hold the session back; it says what happened and how to run it again.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::launch::session_port;
use crate::{CoreError, Engine, EngineEvent, Inner, PermissionChoice, Waiting, repos};

/// How the question about setup commands is named among the permissions that wait (`Engine::waiting`), before the
/// fingerprint of what is asked
const QUESTION: &str = "plyfold-setup-";
pub(crate) const ALLOW: &str = "allow";

/// The id the question about these commands has in `Engine::waiting`
pub fn question_id(commands: &[String]) -> String {
    format!("{QUESTION}{}", fingerprint(commands))
}

pub(crate) fn is_question(permission: &str) -> bool {
    permission.starts_with(QUESTION)
}

/// Where a session's repository setup stands (shown above its message box)
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SetupProgress {
    /// Waiting for the person to allow the commands of `.plyfold.yaml` for this repository
    Asking {
        commands: Vec<String>,
        /// The pull request the worktree has the files of, when its author may not write to the repository. The answer
        /// is for this session only
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pull: Option<u64>,
    },
    /// Running `commands[current]`
    Running {
        commands: Vec<String>,
        current: usize,
    },
    Done {
        commands: Vec<String>,
        seconds: u64,
    },
    /// `commands[failed]` failed (or ran past the time limit); the ones after it did not run
    Failed {
        commands: Vec<String>,
        failed: usize,
        output: String,
        timed_out: bool,
    },
    /// The person chose not to run them this time
    Skipped {
        commands: Vec<String>,
    },
}

/// A stable fingerprint of a list of commands (what an approval is for)
pub(crate) fn fingerprint(commands: &[String]) -> String {
    let mut hash = Sha256::new();
    for c in commands {
        hash.update(c.as_bytes());
        hash.update([0]);
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// The key a repository's approval is kept under: its resolved path when it has one
fn repo_key(repo: &Path) -> String {
    std::fs::canonicalize(repo).unwrap_or_else(|_| repo.to_path_buf()).display().to_string()
}

/// Approved setup commands per repository, in `<state dir>/setup-approvals.json`
pub(crate) struct Approvals {
    path: PathBuf,
}

impl Approvals {
    pub(crate) fn new(state_dir: &Path) -> Self {
        Self { path: state_dir.join("setup-approvals.json") }
    }

    fn all(&self) -> BTreeMap<String, String> {
        std::fs::read_to_string(&self.path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
    }

    pub(crate) fn allowed(&self, repo: &Path, commands: &[String]) -> bool {
        self.all().get(&repo_key(repo)).is_some_and(|f| *f == fingerprint(commands))
    }

    pub(crate) fn allow(&self, repo: &Path, commands: &[String]) -> std::io::Result<()> {
        let mut all = self.all();
        all.insert(repo_key(repo), fingerprint(commands));
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let tmp = self.path.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(&all).map_err(std::io::Error::other)?)?;
        std::fs::rename(tmp, &self.path)
    }
}

/// A session waiting for the person's answer about its repository's setup commands
pub(crate) struct PendingSetup {
    repo: String,
    fingerprint: String,
    /// The commit of a pull request the commands would run on
    pull: Option<String>,
    answer: tokio::sync::oneshot::Sender<bool>,
}

/// "To run it again, choose Rerun setup in the session menu."
fn rerun_hint() -> String {
    plyfold_i18n::tr!(
        "セッションメニューの「セットアップを再実行」で再試行できます。",
        "To run it again, choose Rerun setup in the session menu.",
        "可在会话菜单中选择“重新运行准备”再次运行。",
        "Para volver a ejecutarla, elige Volver a ejecutar la preparación en el menú de la sesión.",
        "Para executá-la de novo, escolha Executar preparação de novo no menu da sessão.",
        "Pour la relancer, choisissez Relancer la préparation dans le menu de la session.",
        "세션 메뉴에서 준비 다시 실행을 선택하면 다시 실행할 수 있습니다.",
        "Чтобы запустить её снова, выберите «Повторить подготовку» в меню сессии."
    )
}

impl Inner {
    fn set_setup(&self, id: &str, progress: Option<SetupProgress>) {
        {
            let mut all = self.setups.lock().unwrap();
            match &progress {
                Some(p) => all.insert(id.to_string(), p.clone()),
                None => all.remove(id),
            };
        }
        self.emit(EngineEvent::Setup { session_id: id.to_string(), progress });
    }

    /// Show the commands in the session and wait for the person's answer. `pull`: the number and the commit of the pull
    /// request they would run on
    async fn ask_setup(&self, id: &str, repo: &Path, commands: &[String], pull: Option<(u64, String)>) -> bool {
        let (tx, rx) = tokio::sync::oneshot::channel();
        let (pull, commit) = pull.unzip();
        let pending = PendingSetup { repo: repo_key(repo), fingerprint: fingerprint(commands), pull: commit, answer: tx };
        self.setup_answers.lock().unwrap().insert(id.to_string(), pending);
        self.set_setup(id, Some(SetupProgress::Asking { commands: commands.to_vec(), pull }));
        rx.await.unwrap_or(false)
    }

    /// The pull request from a fork whose files the session's worktree has, and the commit it started from
    fn pull_of(&self, id: &str) -> Option<(u64, String)> {
        let rec = self.store.get_session(id).ok()?;
        let number = plyfold_worktree::github::pull_number(Path::new(rec.repo_path.as_ref()?), rec.base_branch.as_ref()?)?;
        Some((number, rec.base_ref.unwrap_or_default()))
    }

    /// Copy the untracked files `.worktreeinclude` lists from the repository folder into the new worktree
    pub(crate) fn copy_included(&self, id: &str, repo: &Path, worktree: &Path) {
        match plyfold_worktree::include::copy_included(repo, worktree) {
            Ok(done) => {
                if !done.copied.is_empty() {
                    self.notice_ok(
                        id,
                        plyfold_i18n::tr!(
                            "worktree にコピーしました（.worktreeinclude）: {}",
                            "Copied into the worktree (.worktreeinclude): {}",
                            "已复制到 worktree（.worktreeinclude）：{}",
                            "Copiado en el worktree (.worktreeinclude): {}",
                            "Copiado para o worktree (.worktreeinclude): {}",
                            "Copié dans le worktree (.worktreeinclude) : {}",
                            "worktree에 복사했습니다(.worktreeinclude): {}",
                            "Скопировано в worktree (.worktreeinclude): {}",
                            done.copied.join(", ")
                        ),
                    );
                }
                for p in done.failed {
                    self.notice_warn(
                        id,
                        plyfold_i18n::tr!(
                            "コピーできませんでした: {p}",
                            "Could not copy: {p}",
                            "无法复制：{p}",
                            "No se pudo copiar: {p}",
                            "Não foi possível copiar: {p}",
                            "Impossible de copier : {p}",
                            "복사할 수 없습니다: {p}",
                            "Не удалось скопировать: {p}"
                        ),
                    );
                }
            }
            Err(e) => self.notice_warn(
                id,
                plyfold_i18n::tr!(
                    ".worktreeinclude のファイルをコピーできません: {e}",
                    "Cannot copy the files in .worktreeinclude: {e}",
                    "无法复制 .worktreeinclude 中的文件：{e}",
                    "No se pueden copiar los archivos de .worktreeinclude: {e}",
                    "Não é possível copiar os arquivos de .worktreeinclude: {e}",
                    "Impossible de copier les fichiers de .worktreeinclude : {e}",
                    ".worktreeinclude의 파일을 복사할 수 없습니다: {e}",
                    "Не удалось скопировать файлы из .worktreeinclude: {e}"
                ),
            ),
        }
    }

    /// The setup commands of the repository's `.plyfold.yaml`, telling the session when the file cannot be read
    fn setup_commands(&self, id: &str, repo: &Path) -> Vec<String> {
        match plyfold_worktree::config::load(repo) {
            None => Vec::new(),
            Some(Err(e)) => {
                self.notice_warn(
                    id,
                    plyfold_i18n::tr!(
                        ".plyfold.yaml を読み取れないため、セットアップコマンドは実行されていません: {e}",
                        "Cannot read .plyfold.yaml, so its setup commands did not run: {e}",
                        "无法读取 .plyfold.yaml，因此未运行其中的准备命令：{e}",
                        "No se puede leer .plyfold.yaml, así que sus comandos de preparación no se ejecutaron: {e}",
                        "Não é possível ler .plyfold.yaml, então os comandos de preparação não foram executados: {e}",
                        "Impossible de lire .plyfold.yaml, ses commandes de préparation n'ont donc pas été lancées : {e}",
                        ".plyfold.yaml을 읽을 수 없어 준비 명령을 실행하지 않았습니다: {e}",
                        "Не удалось прочитать .plyfold.yaml, поэтому команды подготовки не запускались: {e}"
                    ),
                );
                Vec::new()
            }
            Some(Ok(parsed)) => {
                if !parsed.warnings.is_empty() {
                    let w = parsed.warnings.join("; ");
                    self.notice_warn(
                        id,
                        plyfold_i18n::tr!(
                            ".plyfold.yaml の次の行は無視されます: {w}",
                            "These lines of .plyfold.yaml are not used: {w}",
                            ".plyfold.yaml 中的以下行未被使用：{w}",
                            "Estas líneas de .plyfold.yaml no se usan: {w}",
                            "Estas linhas de .plyfold.yaml não são usadas: {w}",
                            "Ces lignes de .plyfold.yaml ne sont pas utilisées : {w}",
                            ".plyfold.yaml의 다음 줄은 사용되지 않습니다: {w}",
                            "Эти строки .plyfold.yaml не используются: {w}"
                        ),
                    );
                }
                parsed.config.setup
            }
        }
    }
}

impl Engine {
    /// Prepare a new worktree with the commands saved in Plyfold's settings (`script`), then the repository's own. They
    /// run what the worktree holds, so on a pull request from a fork all of them wait for the person each time, also
    /// those allowed for the repository
    pub(crate) async fn set_up_worktree(&self, id: &str, repo: &Path, worktree: &Path, script: &str) {
        let inner = &self.inner;
        let Some(pull) = inner.pull_of(id) else {
            self.run_settings_script(id, repo, worktree, script).await;
            return self.run_repo_setup(id, repo, worktree).await;
        };
        let own = inner.setup_commands(id, repo);
        let commands: Vec<String> = (!script.is_empty()).then(|| script.to_string()).into_iter().chain(own.iter().cloned()).collect();
        if commands.is_empty() {
            return;
        }
        let number = pull.0;
        // A workflow's or a delegated session has nobody watching it
        let watched = !inner.workflow_access.lock().unwrap().contains_key(id);
        if !watched || !inner.ask_setup(id, repo, &commands, Some(pull)).await {
            inner.set_setup(id, watched.then_some(SetupProgress::Skipped { commands }));
            inner.notice(
                id,
                plyfold_i18n::tr!(
                    "プルリクエスト #{number} のファイルに対するセットアップコマンドは実行されていません。",
                    "The setup commands did not run on the files of pull request #{number}.",
                    "未对拉取请求 #{number} 的文件运行准备命令。",
                    "Los comandos de preparación no se ejecutaron con los archivos del pull request #{number}.",
                    "Os comandos de preparação não foram executados com os arquivos do pull request #{number}.",
                    "Les commandes de préparation n'ont pas été lancées sur les fichiers de la pull request #{number}.",
                    "풀 리퀘스트 #{number}의 파일에 대해 준비 명령을 실행하지 않았습니다.",
                    "Команды подготовки не запускались с файлами запроса на слияние #{number}."
                ),
            );
            return;
        }
        inner.set_setup(id, None);
        self.run_settings_script(id, repo, worktree, script).await;
        if !own.is_empty() {
            self.run_setup_commands(id, repo, worktree, own).await;
        }
    }

    /// Run the setup commands of the repository's `.plyfold.yaml` in the session's worktree, asking the person first
    /// when this list has not been allowed for the repository. Returns once they ran, failed or were skipped
    async fn run_repo_setup(&self, id: &str, repo: &Path, worktree: &Path) {
        let inner = &self.inner;
        let commands = inner.setup_commands(id, repo);
        if commands.is_empty() {
            return;
        }
        if !inner.approvals.allowed(repo, &commands) {
            // A workflow's or a delegated session has nobody watching it: it does not wait for an answer
            if inner.workflow_access.lock().unwrap().contains_key(id) {
                inner.notice_warn(
                    id,
                    plyfold_i18n::tr!(
                        "このリポジトリでは .plyfold.yaml のセットアップコマンドが許可されていないため、実行されていません。自分で開始したセッションで、内容を確認して許可できます。",
                        "The setup commands in .plyfold.yaml are not allowed for this repository yet, so they did not run. Review and allow them in a session you start yourself.",
                        ".plyfold.yaml 中的准备命令尚未在此仓库中获得允许，因此未运行。可在你自己启动的会话中查看并允许。",
                        "Los comandos de preparación de .plyfold.yaml aún no están permitidos en este repositorio, así que no se ejecutaron. Revísalos y permítelos en una sesión que inicies tú.",
                        "Os comandos de preparação de .plyfold.yaml ainda não foram permitidos neste repositório, então não foram executados. Revise e permita-os em uma sessão iniciada por você.",
                        "Les commandes de préparation de .plyfold.yaml ne sont pas encore autorisées pour ce dépôt, elles n'ont donc pas été lancées. Vérifiez-les et autorisez-les dans une session que vous démarrez vous-même.",
                        ".plyfold.yaml의 준비 명령이 이 저장소에서 아직 허용되지 않아 실행하지 않았습니다. 직접 시작한 세션에서 확인하고 허용할 수 있습니다.",
                        "Команды подготовки из .plyfold.yaml ещё не разрешены для этого репозитория, поэтому не запускались. Проверьте и разрешите их в сессии, которую вы запустите сами."
                    ),
                );
                return;
            }
            if !inner.ask_setup(id, repo, &commands, None).await {
                inner.set_setup(id, Some(SetupProgress::Skipped { commands }));
                inner.notice(
                    id,
                    format!(
                        "{} {}",
                        plyfold_i18n::tr!(
                            ".plyfold.yaml のセットアップコマンドをスキップしました。",
                            "Skipped the setup commands in .plyfold.yaml.",
                            "已跳过 .plyfold.yaml 中的准备命令。",
                            "Se omitieron los comandos de preparación de .plyfold.yaml.",
                            "Os comandos de preparação de .plyfold.yaml foram ignorados.",
                            "Commandes de préparation de .plyfold.yaml ignorées.",
                            ".plyfold.yaml의 준비 명령을 건너뛰었습니다.",
                            "Команды подготовки из .plyfold.yaml пропущены."
                        ),
                        rerun_hint()
                    ),
                );
                return;
            }
        }
        self.run_setup_commands(id, repo, worktree, commands).await;
    }

    async fn run_setup_commands(&self, id: &str, repo: &Path, worktree: &Path, commands: Vec<String>) {
        let inner = &self.inner;
        let started = Instant::now();
        let port = session_port(inner, id).ok().flatten();
        for (i, command) in commands.iter().enumerate() {
            inner.set_setup(id, Some(SetupProgress::Running { commands: commands.clone(), current: i }));
            let log = inner.data_dir.join("setup-logs").join(format!("{id}-{}.log", i + 1));
            let (script, wt, repo) = (command.clone(), worktree.to_path_buf(), repo.to_path_buf());
            let run = tokio::task::spawn_blocking(move || repos::run_setup(&script, &wt, &repo, port, &log)).await;
            let (output, timed_out) = match run {
                Ok(Ok(r)) if r.ok => continue,
                Ok(Ok(r)) => (r.tail, r.timed_out),
                Ok(Err(e)) => (e.to_string(), false),
                Err(e) => (e.to_string(), false),
            };
            let (step, total) = (i + 1, commands.len());
            let what = if timed_out {
                plyfold_i18n::tr!(
                    "セットアップコマンド {step}/{total} が 15 分以内に完了しなかったため、停止しました: {command}",
                    "Stopped setup command {step} of {total} after 15 minutes: {command}",
                    "准备命令 {step}/{total} 15 分钟内未完成，已停止：{command}",
                    "Se detuvo el comando de preparación {step} de {total} después de 15 minutos: {command}",
                    "O comando de preparação {step} de {total} foi interrompido após 15 minutos: {command}",
                    "Commande de préparation {step} sur {total} arrêtée après 15 minutes : {command}",
                    "준비 명령 {step}/{total}이(가) 15분 안에 끝나지 않아 중단했습니다: {command}",
                    "Команда подготовки {step} из {total} остановлена через 15 минут: {command}"
                )
            } else {
                plyfold_i18n::tr!(
                    "セットアップコマンド {step}/{total} が失敗しました: {command}",
                    "Setup command {step} of {total} failed: {command}",
                    "准备命令 {step}/{total} 失败：{command}",
                    "Falló el comando de preparación {step} de {total}: {command}",
                    "O comando de preparação {step} de {total} falhou: {command}",
                    "La commande de préparation {step} sur {total} a échoué : {command}",
                    "준비 명령 {step}/{total}이(가) 실패했습니다: {command}",
                    "Команда подготовки {step} из {total} завершилась с ошибкой: {command}"
                )
            };
            let carry_on = plyfold_i18n::tr!(
                "セッションは引き続き使用できます。",
                "The session carries on without it.",
                "会话可以照常使用。",
                "La sesión sigue sin ella.",
                "A sessão continua sem ela.",
                "La session continue sans elle.",
                "세션은 그대로 사용할 수 있습니다.",
                "Сессия продолжает работу без неё."
            );
            let tail = output.trim();
            let body = if tail.is_empty() { String::new() } else { format!("\n{tail}") };
            inner.notice_warn(id, format!("{what}{body}\n{carry_on} {}", rerun_hint()));
            inner.set_setup(id, Some(SetupProgress::Failed { commands, failed: i, output, timed_out }));
            return;
        }
        let seconds = started.elapsed().as_secs();
        inner.notice_ok(
            id,
            plyfold_i18n::tr!(
                ".plyfold.yaml のセットアップコマンドが完了しました（{seconds} 秒）",
                "The setup commands in .plyfold.yaml finished ({seconds} s)",
                ".plyfold.yaml 中的准备命令已完成（{seconds} 秒）",
                "Los comandos de preparación de .plyfold.yaml terminaron ({seconds} s)",
                "Os comandos de preparação de .plyfold.yaml terminaram ({seconds} s)",
                "Les commandes de préparation de .plyfold.yaml sont terminées ({seconds} s)",
                ".plyfold.yaml의 준비 명령이 끝났습니다({seconds}초)",
                "Команды подготовки из .plyfold.yaml завершены ({seconds} с)"
            ),
        );
        inner.set_setup(id, Some(SetupProgress::Done { commands, seconds }));
    }

    /// Answer a session's question about its repository's setup commands. Allowing remembers the list for the
    /// repository (not on a pull request) and lets every other session waiting on the same question go ahead too
    pub fn answer_setup(&self, id: &str, allow: bool) -> Result<(), CoreError> {
        let inner = &self.inner;
        let mut pending = inner.setup_answers.lock().unwrap();
        let Some(asked) = pending.remove(id) else {
            return Err(CoreError::SessionMessage(plyfold_i18n::tr!(
                "このセッションには、確認待ちのセットアップコマンドがありません",
                "This session is not waiting for an answer about setup commands",
                "此会话没有在等待准备命令的确认",
                "Esta sesión no espera una respuesta sobre comandos de preparación",
                "Esta sessão não está aguardando resposta sobre comandos de preparação",
                "Cette session n'attend pas de réponse sur des commandes de préparation",
                "이 세션은 준비 명령에 대한 답을 기다리고 있지 않습니다",
                "Эта сессия не ждёт ответа о командах подготовки"
            )));
        };
        if !allow {
            let _ = asked.answer.send(false);
            return Ok(());
        }
        // The list is remembered only when the file still says what the person was shown; this run goes ahead either way
        let remembered = match inner.store.get_session(id).ok().and_then(|s| s.repo_path) {
            Some(repo) if asked.pull.is_none() => match plyfold_worktree::config::load(Path::new(&repo)) {
                Some(Ok(parsed)) if fingerprint(&parsed.config.setup) == asked.fingerprint => inner.approvals.allow(Path::new(&repo), &parsed.config.setup),
                _ => Ok(()),
            },
            _ => Ok(()),
        };
        let same = |p: &PendingSetup| p.repo == asked.repo && p.fingerprint == asked.fingerprint && p.pull == asked.pull;
        let same: Vec<String> = pending.iter().filter(|(_, p)| same(p)).map(|(k, _)| k.clone()).collect();
        let _ = asked.answer.send(true);
        for other in same {
            if let Some(p) = pending.remove(&other) {
                let _ = p.answer.send(true);
            }
        }
        remembered.map_err(|e| CoreError::SessionMessage(e.to_string()))
    }

    /// The questions about setup commands as permissions, for who answers those without the session's window: a phone
    pub(crate) fn waiting_setups(&self) -> Vec<Waiting> {
        let asked: Vec<String> = self.inner.setup_answers.lock().unwrap().keys().cloned().collect();
        let setups = self.inner.setups.lock().unwrap();
        let waiting = asked.into_iter().filter_map(|session_id| {
            let Some(SetupProgress::Asking { commands, pull }) = setups.get(&session_id) else { return None };
            let title = match pull {
                Some(number) => plyfold_i18n::tr!(
                    "プルリクエスト #{number} のファイルで、セットアップコマンドを実行しますか？",
                    "Run the setup commands on pull request #{number}?",
                    "要对拉取请求 #{number} 的文件运行准备命令吗？",
                    "¿Ejecutar los comandos de preparación con el pull request #{number}?",
                    "Executar os comandos de preparação no pull request #{number}?",
                    "Lancer les commandes de préparation sur la pull request #{number} ?",
                    "풀 리퀘스트 #{number}의 파일로 준비 명령을 실행할까요?",
                    "Запустить команды подготовки для запроса на слияние #{number}?"
                ),
                None => plyfold_i18n::tr!(
                    "このリポジトリの .plyfold.yaml が、セットアップコマンドの実行を要求しています",
                    "This repository's .plyfold.yaml asks to run setup commands",
                    "此仓库的 .plyfold.yaml 请求运行准备命令",
                    "El .plyfold.yaml de este repositorio pide ejecutar comandos de preparación",
                    "O .plyfold.yaml deste repositório pede para executar comandos de preparação",
                    "Le .plyfold.yaml de ce dépôt demande à lancer des commandes de préparation",
                    "이 저장소의 .plyfold.yaml이 준비 명령 실행을 요청합니다",
                    ".plyfold.yaml этого репозитория просит запустить команды подготовки"
                ),
            };
            let option = |id: &str, kind: &str| PermissionChoice { option_id: id.into(), name: id.into(), kind: kind.into() };
            Some(Waiting {
                id: question_id(commands),
                session_id,
                kind: "permission",
                title,
                tool_call: Some(serde_json::json!({ "kind": "execute", "rawInput": { "command": commands.join("\n") } })),
                options: vec![option(ALLOW, "allow_once"), option("skip", "reject_once")],
                schema: None,
            })
        });
        waiting.collect()
    }

    /// Answer the question `waiting` named, for this session and this time only: the list is not remembered
    pub(crate) fn answer_setup_once(&self, id: &str, question: &str, allow: bool) -> Result<(), CoreError> {
        let mut pending = self.inner.setup_answers.lock().unwrap();
        // Another list may be asked about since
        if pending.get(id).is_none_or(|p| format!("{QUESTION}{}", p.fingerprint) != question) {
            return Err(CoreError::UnknownPermission(question.into()));
        }
        if let Some(asked) = pending.remove(id) {
            let _ = asked.answer.send(allow);
        }
        Ok(())
    }

    /// Where the session's repository setup stands, when it has one in this run of the app
    pub fn setup_progress(&self, id: &str) -> Option<SetupProgress> {
        self.inner.setups.lock().unwrap().get(id).cloned()
    }

    /// Run the repository's setup commands in the session's worktree again (in the background). Asks first when the
    /// list is not allowed for the repository
    pub fn rerun_setup(&self, id: &str) -> Result<(), CoreError> {
        let inner = &self.inner;
        if inner.setup_answers.lock().unwrap().contains_key(id) || matches!(inner.setups.lock().unwrap().get(id), Some(SetupProgress::Running { .. })) {
            return Ok(());
        }
        let session = inner.store.get_session(id)?;
        let (Some(repo), Some(worktree)) = (session.repo_path, session.worktree_path) else {
            return Err(CoreError::SessionMessage(plyfold_i18n::tr!(
                "このセッションには、セットアップ対象の worktree がありません",
                "This session has no worktree to set up",
                "此会话没有需要准备的 worktree",
                "Esta sesión no tiene un worktree que preparar",
                "Esta sessão não tem um worktree para preparar",
                "Cette session n'a pas de worktree à préparer",
                "이 세션에는 준비할 worktree가 없습니다",
                "У этой сессии нет worktree для подготовки"
            )));
        };
        let has_commands = matches!(plyfold_worktree::config::load(Path::new(&repo)), Some(Ok(p)) if !p.config.setup.is_empty());
        if !has_commands {
            return Err(CoreError::SessionMessage(plyfold_i18n::tr!(
                "このリポジトリの .plyfold.yaml にはセットアップコマンドがありません",
                "This repository's .plyfold.yaml lists no setup commands",
                "此仓库的 .plyfold.yaml 中没有准备命令",
                "El .plyfold.yaml de este repositorio no tiene comandos de preparación",
                "O .plyfold.yaml deste repositório não tem comandos de preparação",
                "Le .plyfold.yaml de ce dépôt ne contient aucune commande de préparation",
                "이 저장소의 .plyfold.yaml에는 준비 명령이 없습니다",
                "В .plyfold.yaml этого репозитория нет команд подготовки"
            )));
        }
        let engine = self.clone();
        let id = id.to_string();
        // A pull request's asks for all of its commands again
        let script = if inner.pull_of(&id).is_some() { inner.repos.get(&repo).setup } else { String::new() };
        tokio::spawn(async move { engine.set_up_worktree(&id, Path::new(&repo), Path::new(&worktree), script.trim()).await });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn approvals_follow_the_exact_list() {
        let state = tempfile::tempdir().unwrap();
        let repo = tempfile::tempdir().unwrap();
        let approvals = Approvals::new(state.path());
        let list = vec!["npm ci".to_string(), "make".to_string()];
        assert!(!approvals.allowed(repo.path(), &list));
        approvals.allow(repo.path(), &list).unwrap();
        assert!(approvals.allowed(repo.path(), &list));
        // A changed, reordered or longer list is asked about again
        assert!(!approvals.allowed(repo.path(), &["make".to_string(), "npm ci".to_string()]));
        assert!(!approvals.allowed(repo.path(), &["npm ci".to_string(), "make".to_string(), "rm -rf x".to_string()]));
        assert!(!approvals.allowed(repo.path(), &["npm cimake".to_string()]));
        // Another repository is not covered
        let other = tempfile::tempdir().unwrap();
        assert!(!approvals.allowed(other.path(), &list));
    }

    #[test]
    fn progress_serializes_with_its_state() {
        let json = serde_json::to_value(SetupProgress::Running { commands: vec!["a".into()], current: 0 }).unwrap();
        assert_eq!(json, serde_json::json!({ "state": "running", "commands": ["a"], "current": 0 }));
    }
}
