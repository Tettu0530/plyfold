//! The engine's error type

use plyfold_acp::AcpError;
use plyfold_profile::ProfileError;
use plyfold_store::StoreError;
use plyfold_worktree::WorktreeError;

use crate::Category;

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error(transparent)]
    Store(#[from] StoreError),
    #[error(transparent)]
    Profile(#[from] ProfileError),
    #[error(transparent)]
    Worktree(#[from] WorktreeError),
    #[error(transparent)]
    Acp(#[from] AcpError),
    #[error(transparent)]
    Io(#[from] std::io::Error),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "日次集計の開始時刻を特定できません: {}",
            "Cannot determine the start of the day for usage limits: {}",
            "无法确定用量上限的每日开始时间：{}",
            "No se puede determinar el inicio del día para los límites de uso: {}",
            "Não é possível determinar o início do dia para os limites de uso: {}",
            "Impossible de déterminer le début de la journée pour les limites d'utilisation : {}", "사용 제한의 시작일을 결정할 수 없습니다: {0}", "Не возможно определить начальный день для установления лимитов использования: {0}",
            .0
        )
    )]
    DailyUsageTime(#[from] jiff::Error),
    #[error("{0}")]
    DailyLimit(String),
    /// An agent that is downloaded when first needed could not be got ready
    #[error("{0}")]
    Provision(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "この質問の受付は終了しました",
            "This question has closed",
            "此问题已关闭",
            "Esta pregunta se ha cerrado",
            "Esta pergunta foi encerrada",
            "Cette question est fermée", "이 질문은 종료되었습니다", "Этот вопрос уже закрыт"
        )
    )]
    FormClosed,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "質問にある選択肢を選択してください",
            "Select an option from the question",
            "请选择问题中的一个选项",
            "Selecciona una opción de la pregunta",
            "Selecione uma opção da pergunta",
            "Sélectionnez une option de la question", "질문 중 하나를 선택하세요", "Выберите вариант из списка вопросов:"
        )
    )]
    InvalidFormChoice,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "サイドチャットとレビューのモードは変更できません（ワークスペースの編集を防ぐため）",
            "The mode of a side chat or reviewer cannot be changed (it keeps workspace files from being edited)",
            "侧边对话和审查会话的模式不能更改（以防编辑工作区文件）",
            "No se puede cambiar el modo de un chat lateral o revisor (evita que se editen los archivos del espacio de trabajo)",
            "Não é possível alterar o modo de um chat lateral ou revisor (evita a edição de arquivos do espaço de trabalho)",
            "Impossible de changer le mode d'un chat latéral ou d'un réviseur (empêche la modification des fichiers de l'espace de travail)", "측면 채팅 또는 검토자의 모드는 변경할 수 없습니다(워크스페이스 파일이 수정되지 않도록 보호됩니다).", "Режим боковой переписки или работы с рецензентом не может быть изменен (это предотвращает редактирование файлов рабочей области)."
        )
    )]
    ModeLocked,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "セッション {} のエージェントは実行されていません",
            "The agent for session {} is not running",
            "会话 {} 的智能体未在运行",
            "El agente de la sesión {} no está en ejecución",
            "O agente da sessão {} não está em execução",
            "L'agent de la session {} n'est pas en cours d'exécution", "세션 {0}의 에이전트가 실행 중이 아닙니다", "Агент для сессии {0} не работает",
            .0
        )
    )]
    NotRunning(String),
    #[error("{0}")]
    Plugin(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "セッション {} のエージェントはすでに実行中です",
            "The agent for session {} is already running",
            "会话 {} 的智能体已在运行",
            "El agente de la sesión {} ya está en ejecución",
            "O agente da sessão {} já está em execução",
            "L'agent de la session {} est déjà en cours d'exécution", "세션 {0}의 에이전트는 이미 실행 중입니다", "Агент для сессии {0} уже работает",
            .0
        )
    )]
    AlreadyRunning(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "セッション {} はターンの実行中です",
            "Session {} is in the middle of a turn",
            "会话 {} 的轮次尚未结束",
            "La sesión {} está en medio de un turno",
            "A sessão {} está no meio de um turno",
            "La session {} est au milieu d'un tour", "세션 {}에서 턴이 진행 중입니다", "В сеансе {} уже выполняется ход",
            .0
        )
    )]
    Busy(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "権限確認 {} が見つかりません（回答済みか、ターンが終了しています）",
            "Permission request {} not found (already answered, or the turn has ended)",
            "找不到权限请求 {}（已答复，或轮次已结束）",
            "No se encontró la solicitud de permiso {} (ya respondida o el turno terminó)",
            "Solicitação de permissão {} não encontrada (já respondida ou o turno terminou)",
            "Demande d'autorisation {} introuvable (déjà traitée ou le tour est terminé)", "요청된 권한 {0}이 발견되지 않았습니다. (이미 답변되었거나, 턴이 종료된 경우입니다.)", "Запрос на разрешение не найден: {0} (уже ответен или сеанс уже завершен).",
            .0
        )
    )]
    UnknownPermission(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "このサブエージェントは停止できません",
            "This subagent does not support cancellation",
            "此子智能体不支持停止",
            "Este subagente no admite la cancelación",
            "Este subagente não suporta cancelamento",
            "Ce sous-agent ne prend pas en charge l'annulation", "이 서브에이전트는 중지할 수 없습니다", "Этот субагент нельзя остановить"
        )
    )]
    SubagentCancelUnsupported,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "このコマンドをバックグラウンドに移動できませんでした。すでに終了しているか、移動に対応していないコマンドです",
            "This command could not be moved to the background. It has already ended, or it is of a kind that cannot be moved",
            "无法将此命令移到后台。它已经结束，或属于不能移动的类型",
            "No se pudo pasar este comando a segundo plano. Ya terminó o es de un tipo que no se puede mover",
            "Não foi possível passar este comando para segundo plano. Ele já terminou ou é de um tipo que não pode ser movido",
            "Impossible de passer cette commande en arrière-plan. Elle est déjà terminée ou ne peut pas être déplacée",
            "이 명령을 백그라운드로 옮기지 못했습니다. 이미 끝났거나 옮길 수 없는 명령입니다",
            "Не удалось перевести команду в фон. Она уже завершилась или её нельзя перевести"
        )
    )]
    NotBackgrounded,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "セッション {} にはワークスペースがありません",
            "Session {} has no workspace",
            "会话 {} 没有工作区",
            "La sesión {} no tiene espacio de trabajo",
            "A sessão {} não tem espaço de trabalho",
            "La session {} n'a pas d'espace de travail", "세션 {}에 작업 공간이 없습니다", "В сеансе {} нет рабочей области",
            .0
        )
    )]
    NoWorkspace(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "このセッションの作業ディレクトリは変更できません。変更できるのは、worktree を使用せず、フォルダーで直接作業するセッションのみです",
            "This session's folder cannot be changed. Only a session working in a folder directly, without a worktree, can move",
            "无法更改此会话的文件夹。只有不使用 worktree、直接在文件夹中工作的会话才能移动",
            "No se puede cambiar la carpeta de esta sesión. Solo puede moverse una sesión que trabaja directamente en una carpeta, sin worktree",
            "A pasta desta sessão não pode ser alterada. Só uma sessão que trabalha diretamente numa pasta, sem worktree, pode mudar",
            "Le dossier de cette session ne peut pas être changé. Seule une session qui travaille directement dans un dossier, sans worktree, peut se déplacer",
            "이 세션의 폴더는 바꿀 수 없습니다. worktree 없이 폴더에서 바로 작업하는 세션만 옮길 수 있습니다",
            "Папку этого сеанса нельзя изменить. Переместить можно только сеанс, который работает прямо в папке, без worktree"
        )
    )]
    FolderFixed,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "このエージェントは会話の再読み込み（session/load）に対応していないため、作業ディレクトリを変更できません",
            "This agent cannot reopen a conversation (no session/load), so its folder cannot be changed",
            "此智能体无法重新打开对话（不支持 session/load），因此无法更改其文件夹",
            "Este agente no puede reabrir una conversación (sin session/load), así que no se puede cambiar su carpeta",
            "Este agente não consegue reabrir uma conversa (sem session/load), então a pasta não pode ser alterada",
            "Cet agent ne peut pas rouvrir une conversation (pas de session/load), donc son dossier ne peut pas être changé",
            "이 에이전트는 대화를 다시 열 수 없어서(session/load 없음) 폴더를 바꿀 수 없습니다",
            "Этот агент не умеет заново открывать разговор (нет session/load), поэтому его папку нельзя изменить"
        )
    )]
    CannotReload,
    /// Suspending now would lose something (see Engine::suspend_session)
    #[error("{0}")]
    CannotSuspend(crate::SuspendBlock),
    /// Restarting the agent now would lose something (see Engine::restart_session)
    #[error("{}", crate::lifecycle::restart_refusal(.0))]
    CannotRestart(crate::SuspendBlock),
    /// The context cannot be reset now (see Engine::reset_context)
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "実行中の処理、回答待ちの項目、またはバックグラウンドの処理があるため、コンテキストをリセットできません。完了を待つか、停止してから再試行してください",
            "Cannot reset the context while the session is working, waiting for an answer or has work in the background. Wait for it to end or stop it, then try again",
            "会话正在工作、等待答复或有后台任务，无法重置上下文。请等待其结束或先停止，然后重试",
            "No se puede restablecer el contexto mientras la sesión trabaja, espera una respuesta o tiene tareas en segundo plano. Espera a que termine o detenla e inténtalo de nuevo",
            "Não é possível redefinir o contexto enquanto a sessão trabalha, aguarda uma resposta ou tem tarefas em segundo plano. Aguarde terminar ou pare-a e tente novamente",
            "Impossible de réinitialiser le contexte pendant que la session travaille, attend une réponse ou a des tâches en arrière-plan. Attendez la fin ou arrêtez-la, puis réessayez",
            "세션이 작업 중이거나 답변을 기다리거나 백그라운드 작업이 있어 컨텍스트를 초기화할 수 없습니다. 끝날 때까지 기다리거나 중지한 뒤 다시 시도하세요",
            "Нельзя сбросить контекст, пока сеанс работает, ждёт ответа или выполняет фоновые задачи. Дождитесь окончания или остановите его и повторите"
        )
    )]
    CannotReset,
    /// The agent did not write a handoff note (see Engine::write_handoff)
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "引き継ぎメモを取得できませんでした。会話は変更されていません",
            "No handoff note came back. The conversation is unchanged",
            "未收到交接说明。对话保持不变",
            "No se recibió ninguna nota de traspaso. La conversación no ha cambiado",
            "Nenhuma nota de passagem foi recebida. A conversa não mudou",
            "Aucune note de passation reçue. La conversation est inchangée",
            "인계 메모를 받지 못했습니다. 대화는 그대로입니다",
            "Заметка для передачи не получена. Разговор не изменился"
        )
    )]
    NoHandoff,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "フォルダー {} が見つかりません",
            "The folder {} does not exist",
            "找不到文件夹 {}",
            "La carpeta {} no existe",
            "A pasta {} não existe",
            "Le dossier {} n'existe pas",
            "폴더 {0}을(를) 찾을 수 없습니다",
            "Папка {0} не найдена",
            .0
        )
    )]
    NoFolder(String),
    /// The repository names programs for git to run, and the person has not trusted it (see trust)
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "{} の Git 設定により、このコンピューターでプログラムが実行されます。使用するには、このコンピューターの Plyfold で新しいセッションのフォルダーとして選択し、信頼してください",
            "The Git settings of {} run programs on this computer. To use it, choose it as the folder of a new session in Plyfold on this computer and trust it",
            "{} 的 Git 设置会在这台电脑上运行程序。要使用它，请在这台电脑的 Plyfold 中将其选为新会话的文件夹并信任它",
            "La configuración de Git de {} ejecuta programas en este equipo. Para usarlo, elígelo como carpeta de una sesión nueva en Plyfold en este equipo y confía en él",
            "As configurações do Git de {} executam programas neste computador. Para usá-lo, escolha-o como pasta de uma nova sessão no Plyfold neste computador e confie nele",
            "Les réglages Git de {} exécutent des programmes sur cet ordinateur. Pour l'utiliser, choisissez-le comme dossier d'une nouvelle session dans Plyfold sur cet ordinateur et faites-lui confiance",
            "{}의 Git 설정은 이 컴퓨터에서 프로그램을 실행합니다. 사용하려면 이 컴퓨터의 Plyfold에서 새 세션의 폴더로 선택하고 신뢰하세요",
            "Настройки Git в {} запускают программы на этом компьютере. Чтобы использовать этот репозиторий, выберите его как папку нового сеанса в Plyfold на этом компьютере и подтвердите доверие",
            .0
        )
    )]
    UntrustedRepo(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "比較可能な実行が 2 件以上必要です",
            "There are not two runs to compare",
            "没有两个可比较的运行",
            "No hay dos ejecuciones para comparar",
            "Não há duas execuções para comparar",
            "Il n'y a pas deux exécutions à comparer", "비교할 두 개의 실행은 없습니다", "Есть только одна возможность сравнения"
        )
    )]
    NotEnoughRuns,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "このエージェントには {:?} の設定項目がありません",
            "This agent has no {:?} option",
            "此智能体没有 {:?} 设置项",
            "Este agente no tiene la opción {:?}",
            "Este agente não tem a opção {:?}",
            "Cet agent n'a pas l'option {:?}", "이 에이전트에는 {0:?} 옵션이 없습니다", "Этот агент не имеет опции {0:?}",
            .0
        )
    )]
    NoSuchOption(Category),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "添付ファイルを読み取れません: {}",
            "Cannot read the attachment: {}",
            "无法读取附件：{}",
            "No se puede leer el archivo adjunto: {}",
            "Não é possível ler o anexo: {}",
            "Impossible de lire la pièce jointe : {}", "첨부 파일을 읽을 수 없습니다: {0}", "Невозможно прочитать приложение: {0}",
            .0
        )
    )]
    Attachment(String),
    #[error("{0}")]
    SessionMessage(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "このエージェントはフォークに対応していません",
            "This agent cannot fork a session",
            "此智能体不支持分叉会话",
            "Este agente no puede bifurcar una sesión",
            "Este agente não pode bifurcar uma sessão",
            "Cet agent ne peut pas bifurquer une session", "이 에이전트는 세션을 포크할 수 없습니다", "Этот агент не может отсоединяться от сессии"
        )
    )]
    ForkUnsupported,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "セッション {} には引き継げる会話がありません",
            "Session {} has no conversation to fork",
            "会话 {} 没有可分叉的对话",
            "La sesión {} no tiene conversación para bifurcar",
            "A sessão {} não tem conversa para bifurcar",
            "La session {} n'a pas de conversation à bifurquer", "세션 {}에 분기할 대화가 없습니다", "В сеансе {} нет разговора для ответвления",
            .0
        )
    )]
    NoConversation(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "セッション {} のワークスペースでエージェントが実行中です。停止してからフォークするか、新しい worktree にフォークしてください",
            "An agent is running in session {}'s workspace. Stop it and fork again, or fork into a new worktree",
            "会话 {} 的工作区里有智能体在运行。请先停止再分叉，或在新 worktree 中分叉",
            "Hay un agente ejecutándose en el espacio de trabajo de la sesión {}. Detenlo y vuelve a bifurcar, o bifurca en un nuevo worktree",
            "Há um agente em execução no espaço de trabalho da sessão {}. Pare-o e bifurque novamente, ou bifurque em um novo worktree",
            "Un agent est en cours d'exécution dans l'espace de travail de la session {}. Arrêtez-le et bifurquez à nouveau, ou bifurquez dans un nouveau worktree", "세션 {0}의 작업 공간에서 에이전트가 실행 중입니다. 해당 에이전트를 중단시키고, 새로운 worktree로 포크하세요.", "Агент работает в рабочей области сессии {0}. Необходимо остановить его и снова выделиться в новую worktree.",
            .0
        )
    )]
    SharedWorkspace(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "この worktree は別のセッションでも使用されています。そのセッションを削除するまで、変更は破棄できません",
            "Another session still uses this worktree, so these changes cannot be discarded yet",
            "另一个会话仍在使用此 worktree，因此现在不能放弃这些更改",
            "Otra sesión todavía usa este worktree, por lo que estos cambios aún no se pueden descartar",
            "Outra sessão ainda usa este worktree, portanto essas alterações ainda não podem ser descartadas",
            "Une autre session utilise encore ce worktree, ces modifications ne peuvent donc pas encore être annulées", "또 다른 세션에서는 여전히 이 worktree를 사용하고 있으므로, 이러한 변경 사항들은 아직 삭제할 수 없습니다.", "Ещё одна сессия всё ещё использует этот worktree, поэтому эти изменения пока нельзя отменить."
        )
    )]
    SharedWorktree,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "このエージェントは会話の一覧表示に対応していません",
            "This agent cannot list its conversations",
            "此智能体不支持列出会话",
            "Este agente no puede listar sus conversaciones",
            "Este agente não pode listar suas conversas",
            "Cet agent ne peut pas lister ses conversations", "이 에이전트는 자신의 대화 내용을 목록으로 표시할 수 없습니다", "Этот агент не может просматривать свои собственные разговоры"
        )
    )]
    ListUnsupported,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "このエージェントは既存の会話を開けません",
            "This agent cannot open an existing conversation",
            "此智能体无法打开已有对话",
            "Este agente no puede abrir una conversación existente",
            "Este agente não pode abrir uma conversa existente",
            "Cet agent ne peut pas ouvrir une conversation existante", "이 에이전트는 기존의 대화를 열 수 없습니다", "Этот агент не может открывать уже существующий разговор"
        )
    )]
    CannotResume,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "エージェント側に、この会話の記録がありません",
            "The agent has no record of this conversation",
            "智能体端没有此对话的记录",
            "El agente no tiene registro de esta conversación",
            "O agente não tem registro desta conversa",
            "L'agent n'a aucune trace de cette conversation", "이 대화에 대한 에이전트의 기록은 없습니다", "Агент не имеет записей о данной беседе"
        )
    )]
    ConversationMissing,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "この会話はすでに Plyfold に存在します",
            "This conversation is already in Plyfold",
            "此对话已在 Plyfold 中",
            "Esta conversación ya está en Plyfold",
            "Esta conversa já está no Plyfold",
            "Cette conversation est déjà dans Plyfold", "이 대화는 이미 Plyfold 형식으로 저장되어 있습니다", "Эта конференция уже находится в состоянии Plyfold"
        )
    )]
    AlreadyInPlyfold,
    /// Claude Code keeps the conversation running in its background, so a second process cannot take it over
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "この会話は、Claude Code のバックグラウンドで実行中のため引き継げません。`claude attach {0}` で開くか、`claude stop {0}` で停止してから、再試行してください",
            "This conversation is running in Claude Code's background, so it cannot be continued here. Open it with `claude attach {0}` or stop it with `claude stop {0}`, then try again",
            "此对话正在 Claude Code 的后台运行，无法在此继续。请用 `claude attach {0}` 打开，或用 `claude stop {0}` 停止后再试",
            "Esta conversación se está ejecutando en segundo plano en Claude Code, por lo que no puede continuar aquí. Ábrela con `claude attach {0}` o detenla con `claude stop {0}`, e inténtalo de nuevo",
            "Esta conversa está em execução em segundo plano no Claude Code, portanto não pode continuar aqui. Abra-a com `claude attach {0}` ou pare-a com `claude stop {0}` e tente novamente",
            "Cette conversation est en cours d'exécution en arrière-plan dans Claude Code et ne peut donc pas être poursuivie ici. Ouvrez-la avec `claude attach {0}` ou arrêtez-la avec `claude stop {0}`, puis réessayez", "이 대화는 Claude Code의 배경에서 실행되고 있으므로, 여기서 계속 진행할 수 없습니다. `claude attach {0}` 명령어로 이 대화를 열거나, `claude stop {0}` 명령어로 중단시킨 후 다시 시도해 주세요.", "Эта конференция происходит в фоновом режиме в Claude Code, поэтому её нельзя продолжить здесь. Откройте её с помощью команды `claude attach {0}`, или остановите её с помощью команды `claude stop {0}`. Затем попробуйте снова.",
            .0
        )
    )]
    ConversationRunning(String),
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "ファイルを巻き戻せるのは、worktree を使用するセッションのみです",
            "Files can only be rewound in a worktree session",
            "只有 worktree 会话才能回退文件",
            "Solo se pueden rebobinar los archivos en una sesión con worktree",
            "Só é possível voltar os arquivos numa sessão com worktree",
            "Seuls les fichiers d'une session avec worktree peuvent être rembobinés",
            "worktree 세션에서만 파일을 되돌릴 수 있습니다",
            "Откатить файлы можно только в сеансе с worktree"
        )
    )]
    RewindNeedsWorktree,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "セッション {} のワークスペースでエージェントが実行中です。停止してから巻き戻してください",
            "An agent is running in session {}'s workspace. Stop it, then rewind again",
            "会话 {} 的工作区里有智能体在运行。请先停止，再回退",
            "Hay un agente ejecutándose en el espacio de trabajo de la sesión {}. Detenlo y vuelve a rebobinar",
            "Há um agente em execução no espaço de trabalho da sessão {}. Pare-o e volte novamente",
            "Un agent est en cours d'exécution dans l'espace de travail de la session {}. Arrêtez-le, puis rembobinez à nouveau",
            "세션 {}의 작업 공간에서 에이전트가 실행 중입니다. 중지한 뒤 다시 되돌리세요",
            "В рабочей области сеанса {} работает агент. Остановите его и повторите откат",
            .0
        )
    )]
    RewindSharedWorkspace(String),
}

/// The id in "That session is running in the background (a2a3006e)", when the agent's error says so
pub(crate) fn background_session(error: &str) -> Option<String> {
    let rest = error.split("running in the background").nth(1)?;
    let id = rest.trim_start().strip_prefix('(').and_then(|r| r.split(')').next()).unwrap_or_default();
    Some(id.to_string())
}

#[cfg(test)]
mod tests {
    use super::background_session;

    #[test]
    fn reads_the_id_of_a_session_running_in_the_background() {
        let msg = "Internal error: Error: That session is running in the background (a2a3006e). Run `claude attach a2a3006e` to open it";
        assert_eq!(background_session(msg).as_deref(), Some("a2a3006e"));
        assert_eq!(background_session("That session is running in the background").as_deref(), Some(""));
        assert_eq!(background_session("Resource not found"), None);
    }
}
