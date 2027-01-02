//! Reviews: a reviewer that reads each turn's diff, a review of one candidate, and the verdict that compares the runs
//! started from one prompt

use std::path::Path;
use std::sync::atomic::Ordering;

use plyfold_store::{NewSession, SessionRecord};
use plyfold_worktree::Diff;

use crate::launch::Resume;
use crate::{Category, CoreError, Engine, EngineEvent};

impl Engine {
    /// After a turn that ended normally: a reviewed session sends its diff to the reviewer; a reviewer that finished
    /// sends the review that waited on it
    pub(crate) async fn after_turn(&self, id: &str, text: &str) {
        let Ok(rec) = self.inner.store.get_session(id) else { return };
        let (main, instruction) = if rec.review && !rec.chat {
            let Some(main) = rec.side_of.clone() else { return };
            let waiting = self.inner.reviews.lock().unwrap().get_mut(&main).is_some_and(|s| std::mem::take(&mut s.pending));
            if !waiting {
                return;
            }
            (main, None)
        } else if rec.side_of.is_none() && !rec.chat && rec.reviewer.is_some() {
            (rec.id.clone(), Some(text))
        } else {
            return;
        };
        if let Err(e) = self.review(&main, instruction, false).await {
            self.inner.notice(
                &main,
                plyfold_i18n::tr!(
                    "レビューを開始できませんでした: {e}",
                    "Could not start the review: {e}",
                    "无法开始审查：{e}",
                    "No se pudo iniciar la revisión: {e}",
                    "Não foi possível iniciar a revisão: {e}",
                    "Impossible de démarrer la révision : {e}",
                    "리뷰를 시작할 수 없음: {e}",
                    "Не удалось начать процесс обзора: {e}"
                ),
            );
        }
    }

    /// Choose the profile that reviews this session after each turn (None: no review). Turning it off, or changing
    /// it, closes the reviewer that was running
    pub async fn set_reviewer(&self, id: &str, profile: Option<&str>) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let rec = inner.store.get_session(id)?;
        if rec.side_of.is_some() || rec.chat {
            return Err(CoreError::NoWorkspace(id.into()));
        }
        if let Some(p) = profile {
            inner.known_agent(p)?;
        }
        if rec.reviewer.as_deref() != profile {
            for r in self.reviewers_of(id)? {
                self.close_side_chat(&r.id).await?;
            }
            inner.reviews.lock().unwrap().remove(id);
        }
        inner.store.set_reviewer(id, profile)?;
        let rec = inner.store.get_session(id)?;
        inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    fn reviewers_of(&self, id: &str) -> Result<Vec<SessionRecord>, CoreError> {
        Ok(self.inner.store.list_sessions()?.into_iter().filter(|s| s.review && !s.chat && s.side_of.as_deref() == Some(id)).collect())
    }

    /// Send the session's diff to its reviewer (started when needed, read-only). `instruction` is what the latest turn
    /// was asked to do. Without `force`, a diff already reviewed is not sent again. Returns the reviewer's id, or None
    /// when there was nothing to review
    pub async fn review(&self, id: &str, instruction: Option<&str>, force: bool) -> Result<Option<String>, CoreError> {
        let inner = &self.inner;
        let rec = inner.store.get_session(id)?;
        let Some(profile) = rec.reviewer.clone() else { return Ok(None) };
        let diff = self.diff(id)?;
        if diff.patch.trim().is_empty() {
            return Ok(None);
        }
        let hash = {
            use std::hash::{Hash, Hasher};
            let mut h = std::collections::hash_map::DefaultHasher::new();
            diff.patch.hash(&mut h);
            h.finish()
        };
        let instruction = {
            let mut reviews = inner.reviews.lock().unwrap();
            let state = reviews.entry(id.to_string()).or_default();
            if let Some(i) = instruction {
                state.instruction = Some(i.to_string());
            }
            if !force && state.last == Some(hash) {
                return Ok(None);
            }
            state.instruction.clone()
        };

        let reviewer = match self.reviewers_of(id)?.into_iter().next() {
            Some(r) if self.is_running(&r.id) => r.id,
            Some(r) => {
                self.reopen_session(&r.id).await?;
                r.id
            }
            None => self.start_reviewer(&rec, &profile).await?,
        };
        let live = inner.live(&reviewer)?;
        if live.in_turn.load(Ordering::SeqCst) {
            inner.reviews.lock().unwrap().entry(id.to_string()).or_default().pending = true;
            return Ok(Some(reviewer));
        }
        let rules = rec.repo_path.as_deref().map(|repo| inner.repos.get(repo).review).unwrap_or_default();
        self.prompt(&reviewer, &review_prompt(&diff, instruction.as_deref(), Some(&rules), false)).await?;
        inner.reviews.lock().unwrap().entry(id.to_string()).or_default().last = Some(hash);
        Ok(Some(reviewer))
    }

    /// Take a candidate's diff and send it to an independent reviewer in its own chat directory.
    pub async fn comparison_review(&self, id: &str, profile: &str) -> Result<Option<String>, CoreError> {
        let (candidate, revision, diff, instruction) = {
            let _starting = self.reserve_turn_start(id)?;
            let (candidate, wt) = self.comparison_worktree(id)?;
            let (revision, diff) = plyfold_worktree::candidate_review_diff(&wt)?;
            (candidate, revision, diff, self.instructions_of(id).pop())
        };
        if diff.files.is_empty() {
            return Ok(None);
        }
        let rules = candidate.repo_path.as_deref().map(|r| self.inner.repos.get(r).review).unwrap_or_default();
        let title = plyfold_i18n::tr!(
            "候補のレビュー",
            "Candidate review",
            "候选审查",
            "Revisión del candidato",
            "Revisão do candidato",
            "Révision du candidat",
            "후보 리뷰",
            "Ревью кандидата"
        );
        let review = self.start_chat_session(profile, &title, true, Some(id), |_| {}).await?;
        let started = async {
            self.inner.store.save_candidate_review_revision(&review.id, &revision)?;
            self.prompt(&review.id, &review_prompt(&diff, instruction.as_deref(), Some(&rules), true)).await
        };
        if let Err(problem) = started.await {
            let _ = self.close_session(&review.id).await;
            return Err(problem);
        }
        Ok(Some(review.id))
    }

    /// Ask a reviewer which of the runs started together from one prompt to take. It reads every run's diff and the
    /// numbers given in `facts` (session id and a line such as time, tokens and cost), and answers in a session of its
    /// own at the repository. A run is named by its place in `facts`, from 1; runs missing there come after.
    /// Returns that session's id
    pub async fn compare_verdict(&self, group: &str, profile: &str, instruction: &str, facts: &[(String, String)]) -> Result<String, CoreError> {
        let inner = &self.inner;
        let agent = inner.known_agent(profile)?;
        let mut members: Vec<SessionRecord> = inner
            .store
            .list_sessions()?
            .into_iter()
            .filter(|s| s.run_group.as_deref() == Some(group) && s.trashed_at.is_none() && s.side_of.is_none() && !s.review && s.worktree_path.is_some())
            .collect();
        let place = |id: &str| facts.iter().position(|(of, _)| of == id);
        members.sort_by_key(|s| (place(&s.id).unwrap_or(facts.len()), s.created_at));
        if members.len() < 2 {
            return Err(CoreError::NotEnoughRuns);
        }
        let repo = members[0].repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(members[0].id.clone()))?;
        let mut runs = Vec::new();
        let mut next = facts.len();
        for m in &members {
            let diff = self.diff(&m.id)?;
            let at = place(&m.id);
            let index = at.unwrap_or(next);
            next += usize::from(at.is_none());
            runs.push(VerdictRun {
                number: index + 1,
                label: if m.profile == m.agent { m.agent.clone() } else { m.profile.clone() },
                branch: m.branch.clone().unwrap_or_default(),
                facts: at.map(|i| facts[i].1.clone()).unwrap_or_default(),
                diff,
            });
        }
        let rules = inner.repos.get(&repo).review;
        let prompt = verdict_prompt(instruction, &runs, Some(&rules));

        let first = members[0].title.clone();
        let title = plyfold_i18n::tr!(
            "判定: {first}",
            "Verdict: {first}",
            "判定：{first}",
            "Veredicto: {first}",
            "Veredicto: {first}",
            "Verdict : {first}",
            "판단 결과: {first}",
            "Решение: {first}"
        );
        let rec = inner.store.create_session(NewSession { title, profile: profile.to_string(), agent, repo_path: Some(repo.clone()), ..Default::default() })?;
        inner.emit(EngineEvent::SessionCreated { session: rec.clone() });
        self.launch(&rec.id, profile, Path::new(&repo), Resume::New).await?;
        // The verdict only reads: ask the agent for its read-only mode where it has one
        if let Some(mode) = self.side_mode(&rec.id) {
            let _ = self.set_category(&rec.id, Category::Mode, &mode).await;
        }
        self.prompt(&rec.id, &prompt).await?;
        Ok(rec.id)
    }

    async fn start_reviewer(&self, rec: &SessionRecord, profile: &str) -> Result<String, CoreError> {
        let inner = &self.inner;
        let cwd = rec.worktree_path.clone().or(rec.repo_path.clone()).ok_or_else(|| CoreError::NoWorkspace(rec.id.clone()))?;
        let agent = inner.agent_of(profile);
        let r = inner.store.create_session(NewSession {
            title: plyfold_i18n::tr!("レビュー", "Review", "审查", "Revisión", "Revisão", "Révision", "리뷰", "Ревью"),
            profile: profile.to_string(),
            agent,
            repo_path: rec.repo_path.clone(),
            worktree_path: rec.worktree_path.clone(),
            branch: rec.branch.clone(),
            base_ref: rec.base_ref.clone(),
            base_branch: rec.base_branch.clone(),
            side_of: Some(rec.id.clone()),
            chat: false,
            review: true,
            ..Default::default()
        })?;
        inner.emit(EngineEvent::SessionCreated { session: r.clone() });
        if let Err(e) = self.launch(&r.id, profile, Path::new(&cwd), Resume::New).await {
            let _ = self.close_side_chat(&r.id).await;
            return Err(e);
        }
        // Ask the agent itself not to edit too, where it has such a mode; the policy declines edits either way
        if let Some(mode) = self.side_mode(&r.id) {
            let _ = self.set_category(&r.id, Category::Mode, &mode).await;
        }
        Ok(r.id)
    }
}

#[derive(Default)]
pub(crate) struct ReviewState {
    /// Hash of the diff last sent for review (the same diff is not reviewed twice)
    pub(crate) last: Option<u64>,
    /// The instruction behind the latest turn, shown to the reviewer
    pub(crate) instruction: Option<String>,
    /// A turn ended while the reviewer was still answering: review again when it is done
    pub(crate) pending: bool,
}

/// The longest diff sent to a reviewer (it reads files itself for the rest)
pub(crate) const REVIEW_DIFF_MAX: usize = 120_000;

/// The changed files, one `- path (+added -removed)` line each
pub(crate) fn file_list(diff: &Diff) -> String {
    diff.files.iter().map(|f| format!("- {} (+{} -{})", f.path, f.added, f.removed)).collect::<Vec<_>>().join("\n")
}

/// The patch cut to at most `max` bytes on a character boundary, and whether it was cut
pub(crate) fn cut_patch(patch: &str, max: usize) -> (&str, bool) {
    if patch.len() <= max {
        return (patch, false);
    }
    let mut end = max;
    while !patch.is_char_boundary(end) {
        end -= 1;
    }
    (&patch[..end], true)
}

/// Starts the last line of a verdict: the number of the run to take, or `none`. Read by apps/desktop/src/lib/verdict.ts
const VERDICT_LINE: &str = "PLYFOLD-VERDICT:";

/// One run in a comparison, as the verdict reviewer sees it
struct VerdictRun {
    /// Its name in the request and the answer: two runs may have the same profile
    number: usize,
    label: String,
    branch: String,
    facts: String,
    diff: Diff,
}

/// What the verdict reviewer is asked: the shared instruction, then each run's numbers and diff, and the shape of the answer
fn verdict_prompt(instruction: &str, runs: &[VerdictRun], rules: Option<&str>) -> String {
    // Every run gets an equal share of what one review may carry
    let share = (REVIEW_DIFF_MAX / runs.len().max(1)).max(8_000);
    let instruction = Some(instruction.trim()).filter(|i| !i.is_empty()).unwrap_or("—");
    let mut text = plyfold_i18n::tr!(
        "同じ指示を複数のエージェントに並べて実行させました。それぞれの結果を比べ、どれをマージすべきかを判断してください。ファイルの編集や、何かを変えるコマンドの実行はしないでください（ファイルを読むのは構いません）。\n\n共通の指示:\n{instruction}",
        "The same instruction was run side by side on several agents. Compare the results and decide which one to take. Do not edit files or run commands that change anything (reading files is fine).\n\nThe shared instruction:\n{instruction}",
        "同一条指令被并行交给多个智能体执行。请比较各自的结果，判断应采用哪一个。不要编辑文件，也不要运行会更改任何内容的命令（可以读取文件）。\n\n共同的指令：\n{instruction}",
        "La misma instrucción se ejecutó en paralelo en varios agentes. Compara los resultados y decide cuál adoptar. No edites archivos ni ejecutes comandos que cambien algo (leer archivos está bien).\n\nLa instrucción compartida:\n{instruction}",
        "A mesma instrução foi executada em paralelo em vários agentes. Compare os resultados e decida qual adotar. Não edite arquivos nem execute comandos que alterem algo (ler arquivos tudo bem).\n\nA instrução compartilhada:\n{instruction}",
        "La même instruction a été exécutée en parallèle sur plusieurs agents. Comparez les résultats et décidez lequel adopter. Ne modifiez pas de fichiers et n'exécutez pas de commandes qui modifient quoi que ce soit (lire des fichiers est autorisé).\n\nL'instruction partagée :\n{instruction}",
        "같은 지시를 여러 에이전트가 병렬로 실행했습니다. 결과를 비교해 채택할 결과를 정하세요. 파일을 읽어도 되지만 파일을 편집하거나 상태를 변경하는 명령은 실행하지 마세요.\n\n공통 지시:\n{instruction}",
        "Несколько агентов параллельно выполнили одну и ту же инструкцию. Сравните результаты и выберите подходящий. Можно читать файлы, но нельзя редактировать их или выполнять команды, которые меняют состояние.\n\nОбщая инструкция:\n{instruction}"
    );
    if let Some(rules) = rules.map(str::trim).filter(|r| !r.is_empty()) {
        text += &plyfold_i18n::tr!(
            "\n\nこのリポジトリのレビュー方針（判断に使ってください）:\n{rules}",
            "\n\nReview rules for this repository (use them in your judgment):\n{rules}",
            "\n\n此仓库的审查规则（请用于判断）：\n{rules}",
            "\n\nReglas de revisión para este repositorio (úsalas en tu criterio):\n{rules}",
            "\n\nRegras de revisão para este repositório (use-as no seu julgamento):\n{rules}",
            "\n\nRègles de revue pour ce dépôt (utilisez-les dans votre jugement) :\n{rules}",
            "\n\n이 저장소의 리뷰 규칙을 판단에 반영하세요:\n{rules}",
            "\n\nПри оценке учитывайте правила ревью этого репозитория:\n{rules}"
        );
    }
    for run in runs {
        let files = file_list(&run.diff);
        let (patch, cut) = cut_patch(&run.diff.patch, share);
        text += &format!(
            "\n\n## {} {}: {}",
            plyfold_i18n::tr!("実行", "Run", "运行", "Ejecución", "Execução", "Exécution", "실행", "Запуск"),
            run.number,
            run.label
        );
        if !run.branch.is_empty() {
            text += &format!(" ({})", run.branch);
        }
        if !run.facts.is_empty() {
            text += &format!("\n{}", run.facts);
        }
        text += &format!("\n\n{files}\n\n~~~~diff\n{patch}\n~~~~");
        if cut {
            text += &plyfold_i18n::tr!(
                "\n（差分が長いので途中で切りました。残りは作業ディレクトリのファイルを読んで確かめてください）",
                "\n(The diff is long and was cut here; read the files in the worktree for the rest)",
                "\n（差异过长，已在此截断；其余部分请读取工作文件夹中的文件）",
                "\n(El diff es largo y se cortó aquí; lee los archivos en el worktree para ver el resto)",
                "\n(O diff é longo e foi cortado aqui; leia os arquivos no worktree para ver o restante)",
                "\n(Le diff est long et a été tronqué ici ; lisez les fichiers dans le worktree pour la suite)",
                "\n변경 사항은 길이가 길어 여기에 잘려 있습니다. 나머지 내용은 worktree에 있는 파일들을 확인해보세요.",
                "\n(Дополнение длинное, поэтому его сокращено здесь. Необходимо прочитать файлы в worktree для получения полного текста.)"
            );
        }
    }
    text += &plyfold_i18n::tr!(
        "\n\n実行は番号で呼んでください。どの実行を採用するかと、その理由を、正しさ、指示への沿い方、変更の小ささ、リスクの順に短く述べてください。他の実行でマージする価値のある部分や、どれも採用できない場合はその理由も添えてください。\n\n最後の行には、採用する実行の番号を使って `{VERDICT_LINE} <番号>` とだけ書いてください。どれも採用しない場合は `{VERDICT_LINE} none` とします。この行は翻訳しないでください。",
        "\n\nCall the runs by their numbers. Say which run to take, then give the reasons briefly: correctness, how well it follows the instruction, how small the change is, and risks. Mention anything worth taking from the others, or say why none should be taken.\n\nEnd with a last line that holds only `{VERDICT_LINE} <number>`, with the number of the run to take, or `{VERDICT_LINE} none` if none should be taken. Do not translate that line.",
        "\n\n请用编号称呼各个运行。说明应采用哪个运行，然后简要说明理由：正确性、对指令的贴合度、改动是否精简、风险。如果其他运行中有值得采纳的部分，或都不应采用，请一并说明。\n\n最后一行只写 `{VERDICT_LINE} <编号>`，填入要采用的运行的编号；如果都不应采用，则写 `{VERDICT_LINE} none`。不要翻译这一行。",
        "\n\nLlama a las ejecuciones por su número. Di qué ejecución adoptar y luego expón brevemente los motivos: corrección, qué tan bien sigue la instrucción, qué tan pequeño es el cambio y riesgos. Menciona cualquier cosa que valga la pena tomar de las otras ejecuciones o explica por qué no debería adoptarse ninguna.\n\nTermina con una última línea que contenga solo `{VERDICT_LINE} <número>`, con el número de la ejecución que se debe adoptar, o `{VERDICT_LINE} none` si no debería adoptarse ninguna. No traduzcas esa línea.",
        "\n\nChame as execuções pelo número. Diga qual execução adotar e depois dê os motivos brevemente: correção, o quanto segue a instrução, o quão pequena é a alteração e os riscos. Mencione qualquer coisa que valha a pena aproveitar das outras execuções ou diga por que nenhuma deve ser adotada.\n\nTermine com uma última linha contendo apenas `{VERDICT_LINE} <número>`, com o número da execução a adotar, ou `{VERDICT_LINE} none` se nenhuma deve ser adotada. Não traduza essa linha.",
        "\n\nDésignez les exécutions par leur numéro. Dites quelle exécution adopter, puis donnez brièvement les raisons : exactitude, respect de l'instruction, taille réduite du changement et risques. Mentionnez tout ce qui mérite d'être repris des autres exécutions, ou expliquez pourquoi aucune ne devrait être adoptée.\n\nTerminez par une dernière ligne contenant uniquement `{VERDICT_LINE} <numéro>`, avec le numéro de l'exécution à adopter, ou `{VERDICT_LINE} none` si aucune ne devrait l'être. Ne traduisez pas cette ligne.",
        "\n\n각 실행은 번호로 부르세요. 어느 실행을 채택할지 말하고 정확성, 지시 준수, 변경 범위, 위험을 기준으로 이유를 짧게 설명하세요. 다른 실행에서 가져올 만한 부분이 있거나 어느 것도 채택할 수 없다면 그 이유도 알려 주세요.\n\n마지막 줄에는 채택할 실행의 번호를 넣어 `{VERDICT_LINE} <번호>`만 쓰세요. 어느 것도 채택하지 않으면 `{VERDICT_LINE} none`이라고 쓰세요. 이 줄은 번역하지 마세요.",
        "\n\nНазывайте запуски по номерам. Укажите, какой запуск выбрать, и кратко объясните выбор с учётом корректности, выполнения инструкции, размера изменений и рисков. Укажите, что стоит взять из других вариантов, или объясните, почему ни один не подходит.\n\nВ последней строке напишите только `{VERDICT_LINE} <номер>` с номером выбранного запуска или `{VERDICT_LINE} none`, если не подходит ни один. Не переводите эту строку."
    );
    text
}

/// What a reviewer is asked: the instruction behind the turn, the files changed and the diff, and the shape of the answer
fn review_prompt(diff: &Diff, instruction: Option<&str>, rules: Option<&str>, snapshot_only: bool) -> String {
    let files = file_list(diff);
    let (patch, cut) = cut_patch(&diff.patch, REVIEW_DIFF_MAX);
    let instruction = instruction.map(str::trim).filter(|i| !i.is_empty()).unwrap_or("—");
    let mut text = plyfold_i18n::tr!(
        "次の候補の差分をレビューしてください。ファイルの編集や、何かを変えるコマンドの実行はしないでください。\n\nそのエージェントが受けた最後の指示:\n{instruction}\n\n変更のあったファイル:\n{files}\n\nベースとの差分:\n~~~~diff\n{patch}\n~~~~",
        "Review the candidate changes below. Do not edit files or run commands that change anything.\n\nThe last instruction that agent was given:\n{instruction}\n\nFiles changed:\n{files}\n\nDiff against the base:\n~~~~diff\n{patch}\n~~~~",
        "请审查以下候选的更改。不要编辑文件，也不要运行会更改任何内容的命令。\n\n该智能体收到的最后一条指令：\n{instruction}\n\n有更改的文件：\n{files}\n\n与基准的差异：\n~~~~diff\n{patch}\n~~~~",
        "Revisa los cambios candidatos a continuación. No edites archivos ni ejecutes comandos que cambien algo.\n\nLa última instrucción que recibió ese agente:\n{instruction}\n\nArchivos modificados:\n{files}\n\nDiff respecto a la base:\n~~~~diff\n{patch}\n~~~~",
        "Revise as alterações candidatas abaixo. Não edite arquivos nem execute comandos que alterem algo.\n\nA última instrução dada a esse agente:\n{instruction}\n\nArquivos alterados:\n{files}\n\nDiff em relação à base:\n~~~~diff\n{patch}\n~~~~",
        "Examinez les modifications candidates ci-dessous. Ne modifiez pas de fichiers et n'exécutez pas de commandes qui modifient quoi que ce soit.\n\nLa dernière instruction donnée à cet agent :\n{instruction}\n\nFichiers modifiés :\n{files}\n\nDiff par rapport à la base :\n~~~~diff\n{patch}\n~~~~",
        "아래 후보의 변경 사항을 검토하세요. 파일을 편집하거나 상태를 변경하는 명령은 실행하지 마세요.\n\n에이전트에게 마지막으로 전달된 지시:\n{instruction}\n\n변경된 파일:\n{files}\n\n기준과의 차이:\n~~~~diff\n{patch}\n~~~~",
        "Проверьте изменения кандидата ниже. Не редактируйте файлы и не выполняйте команды, которые меняют состояние.\n\nПоследняя инструкция для агента:\n{instruction}\n\nИзменённые файлы:\n{files}\n\nРазница с базовой версией:\n~~~~diff\n{patch}\n~~~~"
    );
    if cut && snapshot_only {
        text += &plyfold_i18n::tr!(
            "\n\n（差分は一部のみです。提示された範囲でレビューしてください）",
            "\n\n(The diff is partial. Review the changes shown here.)",
            "\n\n（差异仅展示了一部分，请审查此处所示的更改。）",
            "\n\n(El diff es parcial. Revisa los cambios que se muestran aquí.)",
            "\n\n(O diff é parcial. Revise as alterações mostradas aqui.)",
            "\n\n(Le diff est partiel. Examinez les modifications présentées ici.)",
            "\n\n(변경 사항의 일부만 표시했습니다. 표시된 범위를 검토하세요.)",
            "\n\n(Показана часть изменений. Проверьте их в указанном объёме.)"
        );
    } else if cut {
        text += &plyfold_i18n::tr!(
            "\n\n（差分が長いので途中で切りました。残りはファイルを読んで確かめてください）",
            "\n\n(The diff is long and was cut here; read the files for the rest)",
            "\n\n（差异过长，已在此截断；其余部分请直接读取文件）",
            "\n\n(El diff es largo y se cortó aquí; lee los archivos para ver el resto)",
            "\n\n(O diff é longo e foi cortado aqui; leia os arquivos para ver o restante)",
            "\n\n(Le diff est long et a été tronqué ici ; lisez les fichiers pour la suite)",
            "\n\n(변경 사항이 길어 일부만 표시했습니다. 나머지는 파일에서 확인하세요.)",
            "\n\n(Список изменений обрезан. Остальную часть проверьте по файлам.)"
        );
    }
    if let Some(rules) = rules.map(str::trim).filter(|r| !r.is_empty()) {
        text += &plyfold_i18n::tr!(
            "\n\nこのリポジトリのレビュー方針（これに沿って確かめてください）:\n{rules}",
            "\n\nReview rules for this repository (check against these):\n{rules}",
            "\n\n此仓库的审查规则（请据此检查）：\n{rules}",
            "\n\nReglas de revisión para este repositorio (comprueba según estas reglas):\n{rules}",
            "\n\nRegras de revisão para este repositório (verifique conforme estas regras):\n{rules}",
            "\n\nRègles de revue pour ce dépôt (vérifiez par rapport à celles-ci) :\n{rules}",
            "\n\n이 리포지엄의 검토 규칙 (이 규칙들을 참고하여 검토해야 합니다):\n{rules}",
            "\n\nПравила проверки для этого репозитория (согласуйте с этими правилами):\n{rules}"
        );
    }
    // The answers for "nothing is wrong" are read by apps/desktop/src/lib/verdict.ts
    text += &plyfold_i18n::tr!(
        "\n\n問題を重いものから順に、1 件ずつ「パス:行 — 問題 — 直し方」の形で挙げてください。この会話の前のレビューで挙げたものは、まだ直っていないときだけ挙げます。問題がなければ「指摘なし」とだけ答えてください。",
        "\n\nList the problems, most severe first, one per line as `path:line — problem — fix`. Mention a problem from an earlier review in this conversation only if it is still not fixed. If nothing is wrong, answer only \"No findings\".",
        "\n\n请按严重程度从高到低逐条列出问题，每条一行，格式为「路径:行 — 问题 — 修复方法」。本对话中之前审查已提出的问题，仅在仍未修复时再列出。如果没有问题，只回答「没有发现问题」。",
        "\n\nEnumera los problemas, del más grave al menos grave, uno por línea como `ruta:línea — problema — solución`. Menciona un problema de una revisión anterior de esta conversación solo si sigue sin corregirse. Si no hay nada mal, responde solo \"Sin hallazgos\".",
        "\n\nListe os problemas, do mais grave ao menos grave, um por linha como `caminho:linha — problema — correção`. Mencione um problema de uma revisão anterior nesta conversa apenas se ainda não tiver sido corrigido. Se não houver nada errado, responda apenas \"Sem apontamentos\".",
        "\n\nListez les problèmes, du plus grave au moins grave, un par ligne au format `chemin:ligne — problème — correction`. Mentionnez un problème d'une revue précédente de cette conversation uniquement s'il n'est toujours pas corrigé. Si rien ne pose problème, répondez uniquement \"Aucun problème\".",
        "\n\n문제마다 한 줄씩, 심각한 순서대로 ‘경로:줄 — 문제 — 수정 방법’ 형식으로 나열하세요. 이 대화의 앞선 리뷰에서 이미 지적한 문제는 아직 해결되지 않았을 때만 포함하세요. 문제가 없으면 ‘지적 사항 없음’이라고만 답하세요.",
        "\n\nПеречислите проблемы по убыванию серьёзности, по одной на строку в формате «путь:строка — проблема — исправление». Замечания из предыдущего ревью в этом разговоре повторяйте, только если проблема осталась. Если проблем нет, ответьте только «Замечаний нет»."
    );
    text
}

#[cfg(test)]
mod tests {
    use super::{VerdictRun, review_prompt, verdict_prompt};
    use plyfold_worktree::Diff;

    #[test]
    fn the_verdict_request_carries_every_run() {
        let run = |number: usize, label: &str, patch: &str| VerdictRun {
            number,
            label: label.into(),
            branch: format!("plyfold/{label}"),
            facts: "time 3s".into(),
            diff: Diff { files: vec![], patch: patch.into() },
        };
        let text = verdict_prompt("add a flag", &[run(1, "claude", "+a"), run(2, "claude", "+c"), run(4, "codex", "+b")], Some("Check tests"));
        for needle in ["add a flag", " 1: claude", " 2: claude", " 4: codex", "`PLYFOLD-VERDICT: none`", "plyfold/codex", "time 3s", "+a", "+b", "Check tests"]
        {
            assert!(text.contains(needle), "missing {needle}");
        }
    }

    #[test]
    fn repository_review_rules_go_into_the_review_request() {
        let diff = Diff { files: vec![], patch: "+x".into() };
        assert!(review_prompt(&diff, None, Some("Check SQL for injection"), false).contains("Check SQL for injection"));
        assert!(!review_prompt(&diff, None, Some("  "), false).contains("injection"));
        assert_eq!(review_prompt(&diff, None, None, false), review_prompt(&diff, None, Some(""), false));
    }
}
