//! The Plyfold engine: ties together profiles, worktrees, ACP and the session log
//!
//! The UI (Tauri, etc.) talks only to this engine. State changes are delivered as [`EngineEvent`]s.
//! - A session (the record) and the agent process (the execution) are separate. Stopping the process keeps the record, and `reopen_session` resumes it
//! - Permission requests are forwarded to the UI, and the answer comes back through `respond_permission`
//! - If nothing arrives for a while during a turn, the session becomes `Stalled` (testing turned up agents that never finish)

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

use plyfold_acp::schema::{McpServer, McpServerStdio, SessionUpdate, StateUpdate, SubagentUpdate};
use plyfold_acp::{AcpClient, AcpError, AgentMessage, ClientFeatures, Direction, FrameSink, MaybeUndefined};
use plyfold_profile::{Config, ProfileError, SecretStore};
use plyfold_store::{EventKind, NewSession, SessionRecord, SessionStatus, Store, StoreError};
use plyfold_worktree::{Diff, DiffStats, Worktree, WorktreeError, Worktrees};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{broadcast, mpsc};

pub use plyfold_store::SessionStatus as Status;

pub mod artifact_workspaces;
pub mod attach;
pub mod check;
pub mod compare_summary;
pub mod delegate;
pub mod hooks;
pub use artifact_workspaces::{Migrated, migrate_legacy_artifact_workspaces};
pub use attach::Attachment;
pub use elicitation::{FormAnswer, FormOutcome};
mod daily_limits;
mod elicitation;
pub mod info;
mod limits;
pub mod mailbox;
pub mod plugins;
pub mod quota;
pub mod repos;
pub mod usage;
pub mod workflow;
use info::TurnClock;
pub use info::{Category, Choice, ConfigOption, Cost, LiveTurn, SessionInfo, TokenUsage, TurnStats};
pub use usage::ProfileUsage;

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
            "日次集計の開始時刻を決められません: {}",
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
            "質問にある選択肢を選んでください",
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
            "サイドチャットとレビューのモードは変えられません（ワークスペースの編集を防ぐため）",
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
            "セッション {} のエージェントは動いていません",
            "The agent for session {} is not running",
            "会话 {} 的代理未在运行",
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
            "セッション {} のエージェントはもう動いています",
            "The agent for session {} is already running",
            "会话 {} 的代理已在运行",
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
            "セッション {} はターンの途中です",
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
            "権限確認 {} は見つかりません（すでに返事済みか、ターンが終わっています）",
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
            "此子代理不支持停止",
            "Este subagente no admite la cancelación",
            "Este subagente não suporta cancelamento",
            "Ce sous-agent ne prend pas en charge l'annulation", "이 서브에이전트는 중지할 수 없습니다", "Этот субагент нельзя остановить"
        )
    )]
    SubagentCancelUnsupported,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "セッション {} には作業場所がありません",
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
            "このセッションの作業フォルダは移せません。移せるのは、worktree を使わずフォルダで直接作業しているセッションだけです",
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
            "このエージェントは会話を開き直せない (session/load がない) ので、作業フォルダを移せません",
            "This agent cannot reopen a conversation (no session/load), so its folder cannot be changed",
            "此代理无法重新打开对话（不支持 session/load），因此无法更改其文件夹",
            "Este agente no puede reabrir una conversación (sin session/load), así que no se puede cambiar su carpeta",
            "Este agente não consegue reabrir uma conversa (sem session/load), então a pasta não pode ser alterada",
            "Cet agent ne peut pas rouvrir une conversation (pas de session/load), donc son dossier ne peut pas être changé",
            "이 에이전트는 대화를 다시 열 수 없어서(session/load 없음) 폴더를 바꿀 수 없습니다",
            "Этот агент не умеет заново открывать разговор (нет session/load), поэтому его папку нельзя изменить"
        )
    )]
    CannotReload,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "フォルダ {} が見つかりません",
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
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "比べられる実行が 2 つ以上ありません",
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
            "此代理没有 {:?} 设置项",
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
            "添えたものを読めません: {}",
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
            "このエージェントは分岐に対応していません",
            "This agent cannot fork a session",
            "此代理不支持分叉会话",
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
            "セッション {} の作業場所ではエージェントが動いています。止めてから分岐するか、新しい worktree で分岐してください",
            "An agent is running in session {}'s workspace. Stop it and fork again, or fork into a new worktree",
            "会话 {} 的工作区里有代理在运行。请先停止再分叉，或在新 worktree 中分叉",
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
            "この worktree は別のセッションも使っています。そちらのセッションを消すまで、変更は破棄できません",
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
            "このエージェントは会話の一覧に対応していません",
            "This agent cannot list its conversations",
            "此代理不支持列出会话",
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
            "此代理无法打开已有对话",
            "Este agente no puede abrir una conversación existente",
            "Este agente não pode abrir uma conversa existente",
            "Cet agent ne peut pas ouvrir une conversation existante", "이 에이전트는 기존의 대화를 열 수 없습니다", "Этот агент не может открывать уже существующий разговор"
        )
    )]
    CannotResume,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "エージェントの側にこの会話の記録がありません",
            "The agent has no record of this conversation",
            "代理端没有此对话的记录",
            "El agente no tiene registro de esta conversación",
            "O agente não tem registro desta conversa",
            "L'agent n'a aucune trace de cette conversation", "이 대화에 대한 에이전트의 기록은 없습니다", "Агент не имеет записей о данной беседе"
        )
    )]
    ConversationMissing,
    #[error(
        "{}",
        plyfold_i18n::tr!(
            "この会話はもう Plyfold にあります",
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
            "この会話は、Claude Code のバックグラウンドで実行中のため引き継げません。`claude attach {0}` で開くか、`claude stop {0}` で止めてから、もう一度試してください",
            "This conversation is running in Claude Code's background, so it cannot be continued here. Open it with `claude attach {0}` or stop it with `claude stop {0}`, then try again",
            "此对话正在 Claude Code 的后台运行，无法在此继续。请用 `claude attach {0}` 打开，或用 `claude stop {0}` 停止后再试",
            "Esta conversación se está ejecutando en segundo plano en Claude Code, por lo que no puede continuar aquí. Ábrela con `claude attach {0}` o detenla con `claude stop {0}`, e inténtalo de nuevo",
            "Esta conversa está em execução em segundo plano no Claude Code, portanto não pode continuar aqui. Abra-a com `claude attach {0}` ou pare-a com `claude stop {0}` e tente novamente",
            "Cette conversation est en cours d'exécution en arrière-plan dans Claude Code et ne peut donc pas être poursuivie ici. Ouvrez-la avec `claude attach {0}` ou arrêtez-la avec `claude stop {0}`, puis réessayez", "이 대화는 Claude Code의 배경에서 실행되고 있으므로, 여기서 계속 진행할 수 없습니다. `claude attach {0}` 명령어로 이 대화를 열거나, `claude stop {0}` 명령어로 중단시킨 후 다시 시도해 주세요.", "Эта конференция происходит в фоновом режиме в Claude Code, поэтому её нельзя продолжить здесь. Откройте её с помощью команды `claude attach {0}`, или остановите её с помощью команды `claude stop {0}`. Затем попробуйте снова.",
            .0
        )
    )]
    ConversationRunning(String),
}

/// The id in "That session is running in the background (a2a3006e)", when the agent's error says so
fn background_session(error: &str) -> Option<String> {
    let rest = error.split("running in the background").nth(1)?;
    let id = rest.trim_start().strip_prefix('(').and_then(|r| r.split(')').next()).unwrap_or_default();
    Some(id.to_string())
}

#[derive(Debug, Clone, Serialize)]
pub struct PermissionChoice {
    pub option_id: String,
    pub name: String,
    /// allow_once / allow_always / reject_once / reject_always
    pub kind: String,
}

/// How Plyfold handles safe automatic permission approvals in conversations and side chats.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalMode {
    /// Ask via the permission prompt for every operation (default; side chats still decline workspace edits).
    #[default]
    Ask,
    /// Automatically allow safe operations (chat: chat folder, artifacts, web/skills;
    /// side chat: workspace reads, artifacts, read-only inspection commands), asking for the rest.
    Auto,
}

/// Gets an agent ready the first time a session needs it (the desktop app downloads built-in agents that are binaries)
pub trait AgentProvisioner: Send + Sync {
    /// The name of the agent to download for this profile, if it is not there yet
    fn pending(&self, config: &Config, profile: &str) -> Option<String>;
    /// Download it. Returns the config to use from now on
    fn install(&self, profile: &str) -> Result<Config, String>;
}

/// How a notice is shown: plain, as something that went well, as a caution, or as a failure
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeLevel {
    Info,
    Success,
    Warning,
    Error,
    /// Something that went well, with its own icon
    Commit,
    Merge,
    Push,
    Pull,
    PullRequest,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum SubagentState {
    Running,
    Waiting,
    Idle,
    RequiresAction,
    #[default]
    Unknown,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct SubagentInfo {
    pub id: String,
    pub title: Option<String>,
    pub description: Option<String>,
    pub can_cancel: bool,
    pub state: SubagentState,
    pub stop_reason: Option<String>,
    pub cwd: Option<String>,
    pub model: Option<String>,
    pub mode: Option<String>,
    #[serde(default)]
    pub handed_back: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum EngineEvent {
    SessionCreated {
        session: SessionRecord,
    },
    Status {
        session_id: String,
        status: SessionStatus,
    },
    /// The `update` part of session/update (raw JSON; the UI renders each kind)
    Update {
        session_id: String,
        update: Value,
    },
    /// Child subagent metadata or lifecycle state changed
    SubagentUpdated {
        session_id: String,
        subagent: SubagentInfo,
    },
    /// A `session/update` emitted by a child subagent (routed O(1) by child session ID)
    SubagentUpdate {
        session_id: String,
        subagent_id: String,
        update: Value,
    },
    PermissionRequested {
        session_id: String,
        permission_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent_id: Option<String>,
        title: String,
        tool_call: Value,
        options: Vec<PermissionChoice>,
    },
    PermissionResolved {
        session_id: String,
        permission_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent_id: Option<String>,
        option_id: Option<String>,
    },
    FormRequested {
        session_id: String,
        form_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
        message: String,
        schema: Value,
    },
    FormResolved {
        session_id: String,
        form_id: String,
        outcome: FormOutcome,
    },
    TurnEnded {
        session_id: String,
        stop_reason: Option<String>,
        error: Option<String>,
        limited: bool,
    },
    /// A message from another session is waiting for this session to finish what it is doing
    MailWaiting {
        session_id: String,
        mail: mailbox::PendingMail,
    },
    /// A waiting message was delivered, dropped or gave up
    MailResolved {
        session_id: String,
        mail_id: String,
    },
    /// This session's agent wants to send a message to a session it chose; the person allows or declines it
    MailAsk {
        session_id: String,
        ask: mailbox::MailAsk,
    },
    /// The person answered, or the request expired
    MailAskResolved {
        session_id: String,
        ask_id: String,
    },
    /// Something to tell the user (launch failures, no response, reopen results, etc.)
    Notice {
        session_id: String,
        message: String,
        /// `info`, `success`, `warning` or `error`
        level: NoticeLevel,
    },
    /// The running turn's clock (time taken, first-text time, estimated speed), every 0.5 s while text streams. Small
    /// on purpose: the full info (Info) goes out only when something in it changes
    LiveTurn {
        session_id: String,
        live: info::LiveTurn,
    },
    /// Config options and usage (sent in full when they change)
    Info {
        session_id: String,
        info: Box<SessionInfo>,
    },
    /// The session was renamed to a title the agent set
    Renamed {
        session_id: String,
        title: String,
    },
    /// A turn hit a rate or usage limit with no fallback to move to: the session is sent its prompt again with the
    /// same key at `at` (ms). `at: None` when that is no longer planned (sent, cancelled, or given up)
    ResumeScheduled {
        session_id: String,
        at: Option<i64>,
    },
    /// Where the session works changed outside the usual actions (its worktree folder was removed, so it continues in
    /// the original repository)
    WorkspaceChanged {
        session: SessionRecord,
    },
    /// A Superweave workflow was requested or changed (the script only while it waits to be allowed)
    Workflow {
        /// Shared: every listener (the window, sessions waiting on a turn) gets the same record without copying it
        workflow: Arc<plyfold_store::WorkflowRecord>,
    },
    /// A plugin hook asked for a notification about the session
    PluginNotify {
        session_id: String,
        plugin: String,
        title: String,
        body: String,
    },
    /// Conversation / side-chat approval mode changed (Auto vs Ask)
    ApprovalMode {
        session_id: String,
        mode: ApprovalMode,
    },
}

/// How long a session stays in the trash before it is deleted at the next start
/// How often idle sessions are checked for suspension
const SUSPEND_SWEEP: Duration = Duration::from_secs(30);
/// How often a running app asks SQLite to refresh its planner statistics
const OPTIMIZE_EVERY: Duration = Duration::from_secs(4 * 3600);

const TRASH_KEEP_MS: i64 = 30 * 24 * 60 * 60 * 1000;

pub struct EngineOptions {
    /// Config and profiles (each profile's own config directory lives under it)
    pub state_dir: PathBuf,
    /// Sessions: the database, worktrees, conversation folders and attachments. None: the same as state_dir.
    /// A development build keeps these apart so it never mixes its sessions with the installed app's
    pub data_dir: Option<PathBuf>,
    pub config: Config,
    pub secrets: Arc<dyn SecretStore>,
    /// Mark the session Stalled if nothing arrives for this long during a turn
    pub stall_after: Duration,
}

/// How the agent session is opened
enum Resume {
    New,
    /// session/load. Falls back to a new session when the agent has no record.
    /// `adopted` keeps the resent history as the transcript, and a failed load does not start a blank session.
    Load {
        session_id: String,
        adopted: bool,
    },
    /// session/fork. No fallback: a blank session would drop the conversation
    Fork(String),
}

/// A conversation the CLI already has, and Plyfold does not
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CliSession {
    pub acp_session_id: String,
    pub title: Option<String>,
    pub updated_at: Option<String>,
}

pub struct StartSession {
    /// Profile name or agent name
    pub profile: String,
    pub title: String,
    /// Repository (or directory) to work in
    pub repo: PathBuf,
    /// If true, create a dedicated worktree for the session (repo must be a git repository)
    pub worktree: bool,
}

/// A permission request the user has not answered yet
struct Pending {
    /// JSON-RPC request ID
    request_id: Value,
    /// Child ACP session ID when this permission request originated from a subagent
    subagent_id: Option<String>,
    /// The option that allows it once (or the first that allows), if the agent offered one
    allow: Option<String>,
    /// The `allow_once` option if `ApprovalMode::Auto` would have allowed this request
    auto_allow_once: Option<String>,
    /// The tool call's kind (edit, execute, fetch…)
    kind: Option<String>,
}

struct SubagentEntry {
    info: SubagentInfo,
    /// Latest wire-level child session ID (may include `:generation:<N>` suffix for cancel routing)
    wire_id: String,
    /// Active background/monitor async task IDs running inside this subagent
    active_tasks: HashSet<String>,
    /// Tool call IDs of `SubagentHandback` calls in flight or completed
    handback_tool_ids: HashSet<String>,
}

impl SubagentEntry {
    fn new(canonical_id: String, wire_id: String) -> Self {
        Self { info: SubagentInfo { id: canonical_id, ..SubagentInfo::default() }, wire_id, active_tasks: HashSet::new(), handback_tool_ids: HashSet::new() }
    }
}

struct Live {
    client: AcpClient,
    antigravity: bool,
    acp_sid: Mutex<String>,
    /// canonical child ACP session_id → latest subagent state & routing metadata (O(1) routing)
    subagents: Mutex<HashMap<String, SubagentEntry>>,
    /// permission_id → the request waiting for an answer
    permissions: Mutex<HashMap<String, Pending>>,
    forms: Mutex<HashMap<String, elicitation::PendingForm>>,
    last_activity: Mutex<Instant>,
    watchdog_changed: tokio::sync::Notify,
    in_turn: AtomicBool,
    /// Where the current turn's prompt is: 0 not sent yet (the folder is being read), 1 sent, 2 cancelled before it
    /// was sent. A cancel that comes before the prompt is sent ends the turn instead of reaching an idle agent
    prompt_stage: Mutex<u8>,
    /// Accepted follow-ups and the acknowledgement currently being awaited for this turn.
    turn_followups: tokio::sync::Mutex<Vec<(String, Vec<Attachment>)>>,
    stalled: AtomicBool,
    closing: AtomicBool,
    /// Number of AgentMessages the pump has finished processing (compared against a barrier)
    processed: AtomicU64,
    progress: tokio::sync::Notify,
    info: Mutex<SessionInfo>,
    clock: Mutex<Option<TurnClock>>,
    last_live_emit: Mutex<Instant>,
    /// True while session/load is resending the conversation history. Those updates are recorded and still update
    /// SessionInfo, but are not sent to the UI: it already has the conversation from the event log, and showing the
    /// resend would duplicate it and push the message being sent above the earlier output
    replaying: AtomicBool,
    /// False while launch() is opening the session and restoring saved model/effort. While false, pump still applies
    /// updates to live.info, but defers emitting EngineEvent::Info and writing back to SQLite so agent startup
    /// defaults (e.g. Claude Code resetting to Opus on session/load) never clobber saved choices or infoCache
    ready: AtomicBool,
    /// Saved (model, effort) still waiting to be applied if the agent did not provide configOptions during launch
    pending_restore: Mutex<(Option<String>, Option<String>)>,
    /// The start of this turn's answer, to tell a rate or usage limit reported as a message (see hit_limit)
    turn_text: Mutex<String>,
    /// A turn the agent started on its own (Claude Code, woken by a background task or an event), by the async task
    /// that stands for it. While it runs the session works like in a prompted turn
    autonomous_turn: Mutex<Option<String>>,
    /// Background tasks of the main agent (async tasks other than turns) that have not ended. Stopping the agent
    /// would end them, so the session is not suspended while any run
    tasks: Mutex<HashSet<String>>,
    /// The kind and tool name each tool call was announced with, by toolCallId. Some agents (Claude Code) leave
    /// both out of the permission request that follows, and the approval policies need them
    tool_calls: Mutex<HashMap<String, Announced>>,
    /// Permission policy for this session kind
    policy: Policy,
    /// The mailbox token handed to this agent; released when the agent stops
    mailbox_token: Mutex<Option<String>>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Policy {
    /// Normal repository coding session
    Coding,
    /// Everyday conversation (chat folder + artifacts auto-allowed in Auto mode; commands/external ask)
    Chat,
    /// Interactive side chat (workspace reads and artifacts auto-allowed in Auto mode;
    /// other commands ask; workspace edits declined to avoid racing with the main session)
    SideChat,
    /// Background automatic reviewer (non-interactive; declines all permission requests)
    DeclineAll,
}

impl Policy {
    fn of(rec: &SessionRecord) -> Self {
        if rec.review {
            Policy::DeclineAll
        } else if rec.side_of.is_some() {
            Policy::SideChat
        } else if rec.chat {
            Policy::Chat
        } else {
            Policy::Coding
        }
    }

    fn locks_mode(self) -> bool {
        !matches!(self, Policy::Coding)
    }
}

impl Live {
    /// Wait until the pump has processed every AgentMessage up to the barrier (with a safety timeout)
    async fn wait_processed(&self, barrier: u64) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let notified = self.progress.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.processed.load(Ordering::SeqCst) >= barrier || Instant::now() >= deadline {
                return;
            }
            let _ = tokio::time::timeout(Duration::from_millis(200), notified).await;
        }
    }

    fn touch(&self) {
        *self.last_activity.lock().unwrap() = Instant::now();
    }
    fn sid(&self) -> String {
        self.acp_sid.lock().unwrap().clone()
    }
}

struct Inner {
    store: Store,
    /// Replaced when profiles are edited from the UI (running sessions are unaffected)
    config: RwLock<Config>,
    provisioner: RwLock<Option<Arc<dyn AgentProvisioner>>>,
    provisioning: tokio::sync::Mutex<()>,
    artifact_mcp: RwLock<Option<McpServerStdio>>,
    mailbox: RwLock<Option<mailbox::Mailbox>>,
    secrets: Arc<dyn SecretStore>,
    state_dir: PathBuf,
    /// Where sessions are kept (see EngineOptions::data_dir)
    data_dir: PathBuf,
    /// Settings per repository (worktree setup, permission rules)
    repos: repos::Repos,
    worktrees: Worktrees,
    live: Mutex<HashMap<String, Arc<Live>>>,
    /// One prompt admission per session, including while its fallback is starting.
    starting_turns: Mutex<HashSet<String>>,
    /// Workspaces changing branch. A prompt reserves its turn under the same lock.
    checkouts: Mutex<HashSet<PathBuf>>,
    tx: broadcast::Sender<EngineEvent>,
    stall_after_ms: AtomicU64,
    /// Stop the agent of a session left idle this long (0: never); its next prompt reopens it
    suspend_after_ms: AtomicU64,
    /// Ask the person before an agent sends a message to another session it chose itself (Settings)
    ask_session_messages: AtomicBool,
    perm_seq: AtomicU64,
    form_support: AtomicBool,
    background_task_support: AtomicBool,
    subagent_support: AtomicBool,
    /// Per reviewed session: what was last reviewed, and a review waiting for the reviewer to finish its turn
    reviews: Mutex<HashMap<String, ReviewState>>,
    /// Send a prompt again when the limit it hit lifts (Settings → Sessions)
    resume_after_limit: AtomicBool,
    /// Per session: the prompt waiting for a limit to lift
    resumes: Mutex<HashMap<String, PendingResume>>,
    resume_seq: AtomicU64,
    /// Per session: Auto (default) vs Ask approval policy for everyday chats and side chats
    approval_modes: Mutex<HashMap<String, ApprovalMode>>,
    /// Superweave workflows allowed and still running
    workflows: workflow::Registry,
    /// Tool calls counted so far, by session (Superweave's activity)
    tool_tallies: Mutex<HashMap<String, plyfold_store::ToolTally>>,
    /// A delegated session's last answer, by session, with the log position it was read at (see delegate::full_answer)
    answers: Mutex<HashMap<String, delegate::CachedAnswer>>,
    /// Sessions a running workflow started: what they may do, and the workflow. Plyfold answers their tool requests
    workflow_access: Mutex<HashMap<String, (plyfold_store::Access, String)>>,
    /// Sessions whose running turn a plugin hook started: its end runs no turn_end hooks
    hook_prompts: Mutex<HashSet<String>>,
    /// Plugins found for a set of repositories, and when: sessions read them at every turn end
    plugin_cache: Mutex<HashMap<Vec<String>, FoundPlugins>>,
}

/// Plugins found for a set of repositories, and when
type FoundPlugins = (std::time::Instant, Arc<Vec<plugins::PluginInfo>>);

/// How long plugins found stay current, and how many sets of repositories are kept
const PLUGIN_CACHE_FOR: Duration = Duration::from_secs(3);
const PLUGIN_CACHE_KEYS: usize = 64;

struct StartingTurn {
    inner: Arc<Inner>,
    id: String,
}

impl Drop for StartingTurn {
    fn drop(&mut self) {
        self.inner.starting_turns.lock().unwrap().remove(&self.id);
    }
}

/// A prompt to send again when the limit it hit lifts
struct PendingResume {
    text: String,
    attachments: Vec<Attachment>,
    /// How many times this prompt has waited on a limit; past MAX_RESUMES Plyfold stops trying
    attempts: u32,
    /// When it is sent (ms); None while the resumed turn is under way
    at: Option<i64>,
    /// The current wait: a newer one, or a cancel, leaves an older timer with nothing to do
    token: u64,
}

/// Waits on a limit for one prompt before giving up
const MAX_RESUMES: u32 = 6;
/// After the reset time, so the provider has caught up
const RESUME_SLACK_MS: i64 = 30_000;
/// When the message does not say when the limit lifts
const RESUME_GUESS_MS: i64 = 30 * 60_000;
/// A limit per minute that does not say when it lifts
const RESUME_SHORT_MS: i64 = 90_000;

#[derive(Default)]
struct ReviewState {
    /// Hash of the diff last sent for review (the same diff is not reviewed twice)
    last: Option<u64>,
    /// The instruction behind the latest turn, shown to the reviewer
    instruction: Option<String>,
    /// A turn ended while the reviewer was still answering: review again when it is done
    pending: bool,
}

impl Inner {
    fn emit(&self, e: EngineEvent) {
        let _ = self.tx.send(e);
    }

    fn set_status(&self, id: &str, status: SessionStatus) {
        if let Err(e) = self.store.set_status(id, status) {
            tracing::warn!("cannot save state: {e}");
        }
        self.emit(EngineEvent::Status { session_id: id.into(), status });
    }

    fn notice(&self, id: &str, message: impl Into<String>) {
        self.notice_at(NoticeLevel::Info, id, message);
    }

    fn notice_ok(&self, id: &str, message: impl Into<String>) {
        self.notice_at(NoticeLevel::Success, id, message);
    }

    fn notice_warn(&self, id: &str, message: impl Into<String>) {
        self.notice_at(NoticeLevel::Warning, id, message);
    }

    fn notice_err(&self, id: &str, message: impl Into<String>) {
        self.notice_at(NoticeLevel::Error, id, message);
    }

    fn notice_at(&self, level: NoticeLevel, id: &str, message: impl Into<String>) {
        let message = message.into();
        let kind = match level {
            NoticeLevel::Info => EventKind::Note,
            NoticeLevel::Success => EventKind::NoteSuccess,
            NoticeLevel::Warning => EventKind::NoteWarning,
            NoticeLevel::Error => EventKind::NoteError,
            NoticeLevel::Commit => EventKind::NoteCommit,
            NoticeLevel::Merge => EventKind::NoteMerge,
            NoticeLevel::Push => EventKind::NotePush,
            NoticeLevel::Pull => EventKind::NotePull,
            NoticeLevel::PullRequest => EventKind::NotePullRequest,
        };
        let _ = self.store.append_event(id, kind, &message);
        self.emit(EngineEvent::Notice { session_id: id.into(), message, level });
    }

    fn live(&self, id: &str) -> Result<Arc<Live>, CoreError> {
        self.live.lock().unwrap().get(id).cloned().ok_or_else(|| CoreError::NotRunning(id.into()))
    }
}

/// Event-log notes around the history that session/load resends. The UI skips the updates between them
/// when it rebuilds a conversation from the log, and never shows these notes
pub use plyfold_store::{REPLAY_BEGIN, REPLAY_END};

#[derive(Clone)]
pub struct Engine {
    inner: Arc<Inner>,
}

/// Skip resent history while the transcript already has a copy.
struct UnloggedReplay<'a>(&'a AtomicBool);

impl<'a> UnloggedReplay<'a> {
    fn start(flag: &'a AtomicBool) -> Self {
        flag.store(true, Ordering::SeqCst);
        Self(flag)
    }
}

impl Drop for UnloggedReplay<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// A conversation update an agent resends when a session is loaded or forked. The slash-command list is kept:
/// a closed session's history reads its commands from the last one
fn is_resent_update(line: &str) -> bool {
    line.contains("\"session/update\"") && !line.contains("available_commands_update")
}

/// Whether this command-list frame has not been logged on this connection yet. Frames that merely mention the
/// update name in other text are always logged.
fn first_command_list(seen: &Mutex<HashSet<u64>>, line: &str) -> bool {
    use std::hash::{Hash, Hasher};
    let is_list = serde_json::from_str::<Value>(line).is_ok_and(|v| v["params"]["update"]["sessionUpdate"] == "available_commands_update");
    if !is_list {
        return true;
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    line.hash(&mut hasher);
    let mut seen = seen.lock().unwrap();
    // A connection sees a handful of distinct lists (one per subagent at most); the cap only guards a runaway agent
    if seen.len() >= 64 {
        seen.clear();
    }
    seen.insert(hasher.finish())
}

impl Engine {
    pub fn open(opts: EngineOptions) -> Result<Self, CoreError> {
        let data_dir = opts.data_dir.clone().unwrap_or_else(|| opts.state_dir.clone());
        let store = Store::open(&data_dir.join("plyfold.db"))?;
        // A workflow's program does not outlive the app
        store.fail_unfinished_workflows("Plyfold closed before the workflow finished.")?;
        // Sessions that were running in the previous launch no longer have a process, so mark them Closed
        let sessions = store.list_sessions()?;
        let mut closing: Vec<(&str, bool)> = Vec::new();
        for s in &sessions {
            // Automatic reviewers are recreated as needed. Candidate review chats retain their evidence.
            if s.review && !s.chat && s.side_of.is_some() {
                if let Some(acp) = &s.acp_session_id {
                    store.dismiss_conversation(acp)?;
                }
                store.delete_session(&s.id)?;
                continue;
            }
            // Sessions in the trash for 30 days go for good; their worktrees stay, so no work is lost
            if s.trashed_at.is_some_and(|at| plyfold_store::now_ms() - at > TRASH_KEEP_MS) {
                store.delete_session(&s.id)?;
                continue;
            }
            if !matches!(s.status, SessionStatus::Closed | SessionStatus::Error) {
                // A suspended session's log already ends with its stop, which the transcript reads as a close: no
                // event, so its cached transcript pages stay valid
                closing.push((&s.id, s.status != SessionStatus::Suspended));
            }
        }
        // One transaction rather than one per session
        store.set_statuses(&closing, SessionStatus::Closed)?;
        Ok(Self {
            inner: Arc::new(Inner {
                store,
                config: RwLock::new(opts.config),
                provisioner: RwLock::new(None),
                provisioning: tokio::sync::Mutex::new(()),
                artifact_mcp: RwLock::new(None),
                mailbox: RwLock::new(None),
                secrets: opts.secrets,
                worktrees: Worktrees::new(data_dir.join("worktrees")),
                repos: repos::Repos::new(&opts.state_dir),
                state_dir: opts.state_dir,
                data_dir,
                live: Mutex::new(HashMap::new()),
                starting_turns: Mutex::new(HashSet::new()),
                checkouts: Mutex::new(HashSet::new()),
                tx: broadcast::channel(4096).0,
                stall_after_ms: AtomicU64::new(opts.stall_after.as_millis() as u64),
                suspend_after_ms: AtomicU64::new(0),
                ask_session_messages: AtomicBool::new(true),
                perm_seq: AtomicU64::new(0),
                form_support: AtomicBool::new(false),
                background_task_support: AtomicBool::new(false),
                subagent_support: AtomicBool::new(false),
                reviews: Mutex::new(HashMap::new()),
                resume_after_limit: AtomicBool::new(true),
                resumes: Mutex::new(HashMap::new()),
                resume_seq: AtomicU64::new(0),
                approval_modes: Mutex::new(HashMap::new()),
                workflows: Mutex::new(HashMap::new()),
                tool_tallies: Mutex::new(HashMap::new()),
                answers: Mutex::new(HashMap::new()),
                workflow_access: Mutex::new(HashMap::new()),
                hook_prompts: Mutex::new(HashSet::new()),
                plugin_cache: Mutex::new(HashMap::new()),
            }),
        })
    }

    pub fn subscribe(&self) -> broadcast::Receiver<EngineEvent> {
        self.inner.tx.subscribe()
    }

    /// Request lifecycle updates from agents that support the ACP v1 background task extension.
    pub fn enable_background_tasks(&self) {
        self.inner.background_task_support.store(true, Ordering::SeqCst);
    }

    /// Advertise ACP v1 subagent support so child sessions stream updates and permissions independently.
    pub fn enable_subagents(&self) {
        self.inner.subagent_support.store(true, Ordering::SeqCst);
    }

    pub fn store(&self) -> &Store {
        &self.inner.store
    }

    /// The mode a side chat or reviewer runs in. For Claude Code, its default (it asks before acting, and Plyfold
    /// declines workspace edits) with the edit tools removed (see SIDE_SESSION_META), not plan mode, which is for
    /// planning and keeps the agent talking about plans. Otherwise the agent's read-only mode, if it has one
    fn side_mode(&self, id: &str) -> Option<String> {
        let info = self.session_info(id)?;
        let claude = self.inner.live(id).is_ok_and(|live| live.client.init.agent_info.as_ref().is_some_and(|a| is_claude_adapter(&a.name)));
        let has = |mode: &str| match info.option(Category::Mode) {
            Some(o) => o.choices.iter().any(|c| c.value == mode),
            None => info.modes.iter().any(|c| c.value == mode),
        };
        if claude && has("default") { Some("default".to_string()) } else { read_only_mode(&info) }
    }

    /// Connection test (not recorded)
    pub async fn check_profile(&self, profile: &str) -> check::CheckResult {
        let config = self.inner.config.read().unwrap().clone();
        check::check_profile(&config, profile, &self.inner.state_dir, self.inner.secrets.as_ref()).await
    }

    /// What a profile's agent offers now (see check::profile_options)
    pub async fn profile_options(&self, profile: &str) -> Result<SessionInfo, CoreError> {
        let config = self.inner.config.read().unwrap().clone();
        check::profile_options(&config, profile, &self.inner.state_dir, self.inner.secrets.as_ref()).await.map_err(CoreError::Provision)
    }

    fn plugin_approvals_path(&self) -> PathBuf {
        self.inner.state_dir.join("plugin-approvals.json")
    }

    /// The user's plugins and those of these repositories, each with its state (see plugins::discover)
    pub fn list_plugins(&self, repos: &[String]) -> Vec<plugins::PluginInfo> {
        let found = plugins::discover(&self.inner.state_dir, repos, &plugins::Approvals::load(&self.plugin_approvals_path()));
        let mut cache = self.inner.plugin_cache.lock().unwrap();
        if cache.len() >= PLUGIN_CACHE_KEYS {
            cache.clear();
        }
        cache.insert(repos.to_vec(), (std::time::Instant::now(), Arc::new(found.clone())));
        found
    }

    /// The same, found again only after PLUGIN_CACHE_FOR or a change Plyfold made (install, approval, hooks on or
    /// off): discovering reads every plugin's files and hashes them. Reads files, so call it off the async workers
    pub(crate) fn cached_plugins(&self, repos: &[String]) -> Arc<Vec<plugins::PluginInfo>> {
        if let Some((at, found)) = self.inner.plugin_cache.lock().unwrap().get(repos)
            && at.elapsed() < PLUGIN_CACHE_FOR
        {
            return found.clone();
        }
        Arc::new(self.list_plugins(repos))
    }

    /// Plugins changed: find them again next time
    pub(crate) fn forget_plugins(&self) {
        self.inner.plugin_cache.lock().unwrap().clear();
    }

    /// Read a finished check's outcome with the first plugin report that reads its command, if any. The transform
    /// sees the command, its exit code, the end of its output and the report's files in the session's folder
    pub async fn check_report(&self, session: &str, command: &str, exit_code: Option<i32>, output: &str) -> Result<Option<plugins::CheckReport>, CoreError> {
        let record = self.inner.store.get_session(session)?;
        let Some(folder) = record.worktree_path.clone().or_else(|| record.repo_path.clone()) else { return Ok(None) };
        let repos: Vec<String> = record.repo_path.iter().cloned().collect();
        let engine = self.clone();
        let command_owned = command.to_string();
        let found = tokio::task::spawn_blocking(move || {
            let (dir, spec) = plugins::report_for(&engine.cached_plugins(&repos), &command_owned)?;
            let files = plugins::report_files(Path::new(&folder), &spec.files);
            Some((dir, spec, files))
        })
        .await
        .map_err(|e| CoreError::Plugin(e.to_string()))?;
        let Some((dir, spec, files)) = found else { return Ok(None) };
        let input = serde_json::json!({ "command": command, "exit_code": exit_code, "output": output, "files": files });
        let out = plugins::run_transform(&dir, &spec.transform, input).await.map_err(CoreError::Plugin)?;
        plugins::report_from_transform(&spec.name, &out).map(Some).map_err(CoreError::Plugin)
    }

    /// Trust a repository plugin with exactly this content. Any later change to its files asks again
    pub fn approve_plugin(&self, repo: &str, id: &str, hash: &str) -> Result<(), CoreError> {
        let path = self.plugin_approvals_path();
        let mut approvals = plugins::Approvals::load(&path);
        // Only the newest approval per plugin is kept
        approvals.approved.retain(|(r, i, _)| !(r == repo && i == id));
        approvals.approved.insert((repo.to_string(), id.to_string(), hash.to_string()));
        approvals.save(&path)?;
        self.forget_plugins();
        Ok(())
    }

    /// Unpack and check a `.plyfold-plugin` file without installing it. The returned token installs or discards it
    pub fn preview_plugin_package(&self, path: &Path) -> Result<plugins::PackagePreview, CoreError> {
        let mut bytes = [0u8; 12];
        getrandom::fill(&mut bytes).map_err(|e| CoreError::Plugin(e.to_string()))?;
        let token: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let (_, plugin) = plugins::stage_package(&self.inner.state_dir, path, &token).map_err(CoreError::Plugin)?;
        let installed =
            self.list_plugins(&[]).into_iter().find(|p| p.scope == plugins::Scope::User && p.id == plugin.id).map(|p| p.version.unwrap_or_default());
        Ok(plugins::PackagePreview { token, plugin, installed })
    }

    /// Install a package previewed with this token, replacing an installed plugin with the same id
    pub fn install_plugin_package(&self, token: &str, id: &str) -> Result<(), CoreError> {
        if !plugins::valid_name(token) || !plugins::valid_name(id) {
            return Err(CoreError::Plugin("invalid package".into()));
        }
        let staged = self.inner.state_dir.join("plugin-staging").join(token).join("ready").join(id);
        if !staged.is_dir() {
            return Err(CoreError::Plugin("this package is no longer staged; open it again".into()));
        }
        plugins::install_staged(&self.inner.state_dir, &staged).map_err(CoreError::Plugin)?;
        self.forget_plugins();
        Ok(())
    }

    /// Drop a previewed package that will not be installed
    pub fn discard_plugin_package(&self, token: &str) {
        plugins::discard_staged(&self.inner.state_dir, token);
    }

    /// Plugins a session can use: the user's, and its repository's once approved
    fn session_plugins(&self, rec: &SessionRecord) -> Vec<plugins::PluginInfo> {
        let repos: Vec<String> = rec.repo_path.iter().cloned().collect();
        self.cached_plugins(&repos)
            .iter()
            .filter(|p| p.state == plugins::PluginState::Loaded && (p.scope == plugins::Scope::User || p.repo == rec.repo_path))
            .cloned()
            .collect()
    }

    /// Slash commands the session's plugins add, with the plugin's name. The first plugin to declare a name keeps it
    pub fn plugin_commands(&self, id: &str) -> Result<Vec<(plugins::PluginCommand, String)>, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for p in self.session_plugins(&rec) {
            for c in p.commands {
                if seen.insert(c.name.clone()) {
                    out.push((c, p.name.clone()));
                }
            }
        }
        Ok(out)
    }

    /// The prompt a plugin command sends, its template filled in from the session
    pub fn expand_plugin_command(&self, id: &str, command: &str, args: &str) -> Result<String, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        let plugin = self
            .session_plugins(&rec)
            .into_iter()
            .find(|p| p.commands.iter().any(|c| c.name == command))
            .ok_or_else(|| CoreError::Plugin(format!("/{command} is not a command of a loaded plugin")))?;
        let template = plugins::command_template(&plugin, command).map_err(CoreError::Plugin)?;
        let cwd = rec.worktree_path.clone().or(rec.repo_path.clone()).unwrap_or_else(|| self.chat_dir(id).display().to_string());
        let branch = rec.branch.clone().or_else(|| plyfold_worktree::current_branch(Path::new(&cwd))).unwrap_or_default();
        Ok(plugins::expand(&template, &plugins::TemplateValues { args: args.trim(), cwd: &cwd, branch: &branch, profile: &rec.profile }))
    }

    /// Providers the user's own plugins declare (a repository's plugins cannot add one), with their plugin folder
    pub fn providers(&self) -> Vec<(plugins::Provider, PathBuf)> {
        self.cached_plugins(&[])
            .iter()
            .filter(|p| p.state == plugins::PluginState::Loaded && p.scope == plugins::Scope::User)
            .flat_map(|p| {
                let dir = PathBuf::from(&p.dir);
                p.providers.iter().cloned().map(move |pr| (pr, dir.clone()))
            })
            .collect()
    }

    /// A provider and the folder of the plugin that declares it
    fn provider_in(&self, id: &str) -> Result<(plugins::Provider, PathBuf), CoreError> {
        self.providers().into_iter().find(|(p, _)| p.id == id).ok_or_else(|| CoreError::Plugin(format!("No loaded plugin provides \"{id}\"")))
    }

    /// The key a profile connects with, read from the keychain or the environment
    fn profile_key(&self, profile: &str) -> Option<String> {
        let account = {
            let config = self.inner.config.read().unwrap();
            let def = config.profiles.get(profile)?;
            let form = plyfold_profile::edit::describe(profile, def);
            let var = plyfold_profile::edit::key_var(&def.agent, form.auth)?;
            let source = def.keys.get(var)?;
            if let Some(other) = source.strip_prefix("env:") {
                return std::env::var(other).ok().filter(|k| !k.is_empty());
            }
            plyfold_profile::edit::key_account(profile, def)?.1
        };
        // The keychain can wait on the OS (an unlock prompt), so the config lock is released first
        self.inner.secrets.get(&account).ok().filter(|k| !k.is_empty())
    }

    /// `profile_key` on the blocking pool, since the keychain call blocks
    async fn profile_key_off_thread(&self, profile: &str) -> Option<String> {
        let engine = self.clone();
        let profile = profile.to_string();
        tokio::task::spawn_blocking(move || engine.profile_key(&profile)).await.ok().flatten()
    }

    /// A provider's models, read with a key typed in the form or else with a saved profile's key
    pub async fn provider_models(&self, provider: &str, key: Option<String>, profile: Option<&str>) -> Result<Vec<plugins::ProviderModel>, CoreError> {
        let (p, dir) = self.provider_in(provider)?;
        let spec = p.models.ok_or_else(|| CoreError::Plugin(format!("{} lists no models", p.name)))?;
        let key = match (key.filter(|k| !k.trim().is_empty()), profile) {
            (Some(key), _) => Some(key),
            (None, Some(profile)) => self.profile_key_off_thread(profile).await,
            (None, None) => None,
        };
        let key = key.ok_or_else(|| CoreError::Plugin("Enter the key first".into()))?;
        let v = plugins::fetch_json(&spec.url, key.trim()).await.map_err(CoreError::Plugin)?;
        match &spec.transform {
            Some(t) => plugins::run_transform(&dir, t, v).await.and_then(|out| plugins::models_from_transform(&out)).map_err(CoreError::Plugin),
            None => Ok(plugins::read_models(&spec, &v)),
        }
    }

    /// A provider's usage windows for a profile that uses it
    async fn provider_quota(&self, provider: &str, profile: &str) -> quota::QuotaReport {
        let Ok((p, dir)) = self.provider_in(provider) else { return quota::QuotaReport::only(quota::QuotaStatus::Unavailable) };
        let Some(spec) = p.usage else { return quota::QuotaReport::only(quota::QuotaStatus::Unsupported) };
        let Some(key) = self.profile_key_off_thread(profile).await else { return quota::QuotaReport::only(quota::QuotaStatus::SignedOut) };
        let Ok(v) = plugins::fetch_json(&spec.url, &key).await else { return quota::QuotaReport::only(quota::QuotaStatus::Unavailable) };
        match &spec.transform {
            Some(t) => match plugins::run_transform(&dir, t, v).await.and_then(|out| plugins::usage_from_transform(&out)) {
                Ok(report) => report,
                Err(e) => {
                    tracing::warn!("provider {provider}: {e}");
                    quota::QuotaReport::only(quota::QuotaStatus::Unavailable)
                }
            },
            None => plugins::read_usage(&spec, &v),
        }
    }

    /// The subscription's limit windows for a profile, read from its CLI
    pub async fn profile_quota(&self, profile: &str) -> quota::QuotaReport {
        // A plugin provider reports its own windows
        let provider = self.inner.config.read().unwrap().profiles.get(profile).and_then(|p| p.provider.clone());
        if let Some(provider) = provider {
            return self.provider_quota(&provider, profile).await;
        }
        let (agent, home, custom_auth) = {
            let config = self.inner.config.read().unwrap();
            let def = config.profiles.get(profile);
            let agent = def.map(|p| p.agent.clone()).unwrap_or_else(|| profile.to_string());
            let custom_auth = def.is_some_and(|p| {
                !p.keys.is_empty() || config.agents.get(&agent).is_some_and(|a| a.key_envs.iter().any(|key| p.env.contains_key(key) || a.env.contains_key(key)))
            });
            (agent, config.data_dir_of(profile, &self.inner.state_dir), custom_auth)
        };
        if custom_auth {
            return quota::QuotaReport::only(quota::QuotaStatus::Unsupported);
        }
        match agent.as_str() {
            "codex" => quota::read_codex("codex", home.as_deref()).await,
            "claude" => quota::read_claude("claude", home.as_deref()).await,
            "opencode" => quota::read_opencode("opencode", home.as_deref()).await,
            // Standalone agy can use the machine's sign-in even with GEMINI_HOME set.
            "antigravity-acp" if home.is_none() && std::env::var_os("GEMINI_API_KEY").is_none_or(|key| key.is_empty()) => quota::read_antigravity("agy").await,
            _ => quota::QuotaReport::only(quota::QuotaStatus::Unsupported),
        }
    }

    pub fn set_provisioner(&self, provisioner: Arc<dyn AgentProvisioner>) {
        *self.inner.provisioner.write().unwrap() = Some(provisioner);
    }

    /// Replace the profile config (takes effect for the next session launched)
    pub fn set_config(&self, config: Config) {
        *self.inner.config.write().unwrap() = config;
    }

    /// The desktop's bundled server. Each session gets its own persistent artifact workspace.
    pub fn enable_artifact_mcp(&self, server: McpServerStdio) {
        *self.inner.artifact_mcp.write().unwrap() = Some(server);
    }

    pub fn is_running(&self, id: &str) -> bool {
        self.inner.live.lock().unwrap().contains_key(id)
    }

    pub async fn start_session(&self, req: StartSession) -> Result<SessionRecord, CoreError> {
        self.start_session_with_created(req, |_| {}).await
    }

    pub async fn start_session_with_created(&self, req: StartSession, created: impl FnOnce(&SessionRecord) + Send) -> Result<SessionRecord, CoreError> {
        self.start_session_from(req, None, created).await
    }

    /// A session whose worktree starts from `base` (a commit or branch) instead of the repository's HEAD
    pub(crate) async fn start_session_from(
        &self,
        req: StartSession,
        base: Option<String>,
        created: impl FnOnce(&SessionRecord) + Send,
    ) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let agent = inner.config.read().unwrap().profiles.get(&req.profile).map(|p| p.agent.clone()).unwrap_or_else(|| req.profile.clone());
        let rec = inner.store.create_session(NewSession { title: req.title, profile: req.profile.clone(), agent, ..Default::default() })?;
        inner.emit(EngineEvent::SessionCreated { session: rec.clone() });
        created(&rec);

        // `git worktree add` can take a while in a large repository: off the async workers
        let prepared: Result<PathBuf, CoreError> = {
            let (inner, repo, id, worktree) = (inner.clone(), req.repo.clone(), rec.id.clone(), req.worktree);
            tokio::task::spawn_blocking(move || {
                if worktree {
                    let wt = inner.worktrees.create(&repo, &id, base.as_deref())?;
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
                inner.notice_err(
                    &rec.id,
                    plyfold_i18n::tr!(
                        "作業場所を用意できません: {e}",
                        "Cannot prepare the workspace: {e}",
                        "无法准备工作区：{e}",
                        "No se puede preparar el espacio de trabajo: {e}",
                        "Não é possível preparar o espaço de trabalho: {e}",
                        "Impossible de préparer l'espace de travail : {e}",
                        "작업 공간을 준비할 수 없습니다: {e}",
                        "Невозможно подготовить рабочую область: {e}"
                    ),
                );
                inner.set_status(&rec.id, SessionStatus::Error);
                return Err(e);
            }
        };
        // SessionCreated went out before the workspace was set: send the record again with its repository and worktree
        inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(&rec.id)? });
        if req.worktree
            && let Some(repo) = inner.store.get_session(&rec.id)?.repo_path
        {
            self.prepare_worktree(&rec.id, Path::new(&repo), &cwd).await;
        }
        self.apply_default_reviewer(&rec.id).await;
        self.launch(&rec.id, &req.profile, &cwd, Resume::New).await?;
        self.spawn_hooks(&rec.id, plugins::HookEvent::SessionCreated, Value::Null);
        Ok(inner.store.get_session(&rec.id)?)
    }

    /// A repository can name the profile that reviews its sessions from the start (Settings → Repositories)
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
                    "このリポジトリの既定のレビュー担当を設定できません: {e}",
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

    /// A new worktree gets the repository's untracked files it needs and runs its setup script, before the agent
    /// starts. Problems are reported in the conversation; the session starts anyway
    async fn prepare_worktree(&self, id: &str, repo: &Path, worktree: &Path) {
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
        let script = settings.setup.trim().to_string();
        if script.is_empty() {
            return;
        }
        inner.notice(
            id,
            plyfold_i18n::tr!(
                "準備スクリプトを実行しています",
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
                "準備スクリプトが終わりました（{} 秒）",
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
                "準備スクリプトが 15 分で終わらなかったので止めました。最後の出力:\n{}",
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
                "準備スクリプトが失敗しました。最後の出力:\n{}",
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
                "準備スクリプトを実行できません: {e}",
                "Cannot run the setup script: {e}",
                "无法运行准备脚本：{e}",
                "No se puede ejecutar el script de configuración: {e}",
                "Não é possível executar o script de configuração: {e}",
                "Impossible d'exécuter le script de configuration : {e}",
                "설치 스크립트를 실행할 수 없습니다: {e}",
                "Невозможно запустить скрипт установки: {e}"
            ),
            Err(e) => plyfold_i18n::tr!(
                "準備スクリプトを実行できません: {e}",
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

    /// An everyday conversation: no repository, but a folder of its own (agents need one to work in), under the state
    /// directory. The agent may search and read the web; edits and commands are declined
    pub async fn start_chat(&self, profile: &str, title: &str) -> Result<SessionRecord, CoreError> {
        self.start_chat_with_created(profile, title, |_| {}).await
    }

    pub async fn start_chat_with_created(&self, profile: &str, title: &str, created: impl FnOnce(&SessionRecord) + Send) -> Result<SessionRecord, CoreError> {
        self.start_chat_session(profile, title, false, None, created).await
    }

    async fn start_chat_session(
        &self,
        profile: &str,
        title: &str,
        review: bool,
        review_of: Option<&str>,
        created: impl FnOnce(&SessionRecord) + Send,
    ) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let agent = inner.config.read().unwrap().profiles.get(profile).map(|p| p.agent.clone()).unwrap_or_else(|| profile.to_string());
        let rec = inner.store.create_session(NewSession {
            title: title.to_string(),
            profile: profile.to_string(),
            agent,
            chat: true,
            review,
            side_of: review_of.map(str::to_owned),
            ..Default::default()
        })?;
        let dir = self.chat_dir(&rec.id);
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
                        "このエージェントには、操作の前に確認するモードが見つかりませんでした。会話でも、エージェントが確認せずにファイルを編集したりコマンドを実行したりすることがあります",
                        "This agent has no mode Plyfold knows to ask before acting, so even in a conversation it may edit files or run commands without asking",
                        "未找到此代理在操作前确认的模式，因此即使在对话中，代理也可能不经确认就编辑文件或执行命令",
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

    fn chat_dir(&self, id: &str) -> PathBuf {
        self.inner.data_dir.join("chats").join(id)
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
        let dir = std::fs::canonicalize(path).ok().filter(|d| d.is_dir()).ok_or_else(|| CoreError::NoFolder(path.into()))?;
        let dir = dir.to_string_lossy().into_owned();
        if rec.repo_path.as_deref() == Some(dir.as_str()) {
            return Ok(rec);
        }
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
        }
        inner.notice(
            id,
            plyfold_i18n::tr!(
                "作業フォルダを {dir} に移しました",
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

    /// A new session with the source conversation.
    /// `new_worktree` gives it its own worktree (uncommitted files stay in the source).
    /// The same workspace is refused while any agent is running there, so two agents never edit one directory.
    pub async fn fork_session(&self, id: &str, new_worktree: bool) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let src = inner.store.get_session(id)?;
        let acp = src.acp_session_id.clone().ok_or_else(|| CoreError::NoConversation(id.into()))?;
        if src.status == SessionStatus::Starting {
            return Err(CoreError::Busy(id.into()));
        }
        if self.is_running(id) {
            let live = inner.live(id)?;
            if live.in_turn.load(Ordering::SeqCst) {
                return Err(CoreError::Busy(id.into()));
            }
        }
        let repo = src.repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        if !new_worktree {
            let dir = src.worktree_path.clone().unwrap_or_else(|| repo.clone());
            if workspace_in_use(inner, &dir) {
                return Err(CoreError::SharedWorkspace(id.into()));
            }
        }
        let t = src.title.clone();
        let title = plyfold_i18n::tr!(
            "「{t}」の分岐",
            "Fork of {t}",
            "「{t}」的分叉",
            "Bifurcación de {t}",
            "Bifurcação de {t}",
            "Bifurcation de {t}",
            "{t}의 복제본",
            "Реплика {t}:"
        );
        let rec = inner.store.create_session(NewSession {
            title,
            profile: src.profile.clone(),
            agent: src.agent.clone(),
            model: src.model.clone(),
            effort: src.effort.clone(),
            ..Default::default()
        })?;
        inner.store.copy_transcript(id, &rec.id)?;

        let cwd = if new_worktree {
            let at = src.worktree_path.as_deref().unwrap_or(repo.as_str());
            let base = plyfold_worktree::head(Path::new(at)).or(src.base_ref.clone());
            match inner.worktrees.create(Path::new(&repo), &rec.id, base.as_deref()) {
                Ok(wt) => {
                    inner.store.set_workspace(
                        &rec.id,
                        Some(&wt.repo.display().to_string()),
                        Some(&wt.path.display().to_string()),
                        Some(&wt.branch),
                        Some(&wt.base),
                    )?;
                    wt.path
                }
                Err(e) => {
                    inner.notice_err(
                        &rec.id,
                        plyfold_i18n::tr!(
                            "作業場所を用意できません: {e}",
                            "Cannot prepare the workspace: {e}",
                            "无法准备工作区：{e}",
                            "No se puede preparar el espacio de trabajo: {e}",
                            "Não é possível preparar o espaço de trabalho: {e}",
                            "Impossible de préparer l'espace de travail : {e}",
                            "작업 공간을 준비할 수 없습니다: {e}",
                            "Невозможно подготовить рабочую область: {e}"
                        ),
                    );
                    inner.set_status(&rec.id, SessionStatus::Error);
                    inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
                    return Err(e.into());
                }
            }
        } else {
            let cwd = src.worktree_path.clone().unwrap_or_else(|| repo.clone());
            inner.store.set_workspace(&rec.id, Some(&repo), src.worktree_path.as_deref(), src.branch.as_deref(), src.base_ref.as_deref())?;
            PathBuf::from(cwd)
        };
        inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
        self.launch(&rec.id, &src.profile, &cwd, Resume::Fork(acp)).await?;
        let note = if new_worktree {
            plyfold_i18n::tr!(
                "新しい worktree で分岐しました（未コミットの変更は含みません）",
                "Forked into a new worktree (uncommitted changes are not included)",
                "已在新 worktree 中分叉（不含未提交的更改）",
                "Bifurcado en un nuevo worktree (los cambios sin confirmar no están incluidos)",
                "Bifurcado em um novo worktree (alterações não confirmadas não estão incluídas)",
                "Bifurqué dans un nouveau worktree (les modifications non validées ne sont pas incluses)",
                "새로운 worktree로 분기됨 (커밍아웃된 변경사항은 포함되지 않음)",
                "Работа в новом worktree (не включены незавершенные изменения)"
            )
        } else {
            plyfold_i18n::tr!(
                "同じ作業場所で分岐しました",
                "Forked in this workspace",
                "已在同一工作区中分叉",
                "Bifurcado en este espacio de trabajo",
                "Bifurcado neste espaço de trabalho",
                "Bifurqué dans cet espace de travail",
                "이 작업 공간에서는 분기되었습니다",
                "В этой рабочей области происходит деление на несколько ветвей"
            )
        };
        inner.notice(&rec.id, note);
        Ok(inner.store.get_session(&rec.id)?)
    }

    /// Hand the session's work over to another profile (another agent, or another key) in the same workspace.
    /// The session's agent is asked for a summary first when it can answer (skipped after HANDOVER_WAIT); then it is
    /// stopped, and a new session starts there and is sent the instructions so far, the summary and the diff, and asked
    /// to carry on. The old session keeps its record
    pub async fn hand_over(&self, id: &str, profile: &str) -> Result<SessionRecord, CoreError> {
        let r = self.hand_over_inner(id, profile).await;
        // The UI does not wait on this (the note can take minutes), so a failure is told on the session
        if let Err(e) = &r {
            self.inner.notice(
                id,
                plyfold_i18n::tr!(
                    "{profile} に引き継げませんでした: {e}",
                    "Could not hand over to {profile}: {e}",
                    "无法交给 {profile}：{e}",
                    "No se pudo transferir a {profile}: {e}",
                    "Não foi possível transferir para {profile}: {e}",
                    "Impossible de transférer à {profile} : {e}",
                    "{profile}에 인계할 수 없습니다: {e}",
                    "Не удалось передать работу профилю {profile}: {e}"
                ),
            );
        }
        r
    }

    async fn hand_over_inner(&self, id: &str, profile: &str) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let src = inner.store.get_session(id)?;
        if src.side_of.is_some() || src.chat {
            return Err(CoreError::NoWorkspace(id.into()));
        }
        if src.status == SessionStatus::Starting || inner.live(id).is_ok_and(|l| l.in_turn.load(Ordering::SeqCst)) {
            return Err(CoreError::Busy(id.into()));
        }
        let agent = {
            let config = inner.config.read().unwrap();
            if !config.profiles.contains_key(profile) && !config.agents.contains_key(profile) {
                return Err(ProfileError::UnknownTarget(profile.into()).into());
            }
            config.profiles.get(profile).map(|p| p.agent.clone()).unwrap_or_else(|| profile.to_string())
        };
        let repo = src.repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        let cwd = src.worktree_path.clone().unwrap_or_else(|| repo.clone());

        let summary = self.ask_summary(&src).await;
        for side in inner.store.list_sessions()?.into_iter().filter(|s| s.side_of.as_deref() == Some(id)) {
            if side.chat && side.review {
                self.close_session(&side.id).await?;
            } else {
                self.close_side_chat(&side.id).await?;
            }
        }
        self.close_session(id).await?;
        if workspace_in_use(inner, &cwd) {
            return Err(CoreError::SharedWorkspace(id.into()));
        }

        let rec = inner.store.create_session(NewSession {
            title: src.title.clone(),
            profile: profile.to_string(),
            agent,
            repo_path: Some(repo.clone()),
            worktree_path: src.worktree_path.clone(),
            branch: src.branch.clone(),
            base_ref: src.base_ref.clone(),
            ..Default::default()
        })?;
        if let Some(group) = &src.run_group {
            inner.store.set_run_group(&rec.id, Some(group))?;
        }
        inner.emit(EngineEvent::SessionCreated { session: inner.store.get_session(&rec.id)? });
        self.launch(&rec.id, profile, Path::new(&cwd), Resume::New).await?;
        let diff = self.diff(&rec.id).unwrap_or_default();
        let from = src.profile.clone();
        inner.notice_ok(
            &rec.id,
            plyfold_i18n::tr!(
                "{from} から引き継ぎました",
                "Taken over from {from}",
                "已从 {from} 接手",
                "Recibido de {from}",
                "Assumido de {from}",
                "Repris de {from}",
                "{from}에서 가져온 내용입니다",
                "Принято из {from}"
            ),
        );
        inner.notice_ok(
            id,
            plyfold_i18n::tr!(
                "{profile} に引き継ぎました",
                "Handed over to {profile}",
                "已交给 {profile}",
                "Transferido a {profile}",
                "Transferido para {profile}",
                "Transféré à {profile}",
                "{profile}에 인계했습니다",
                "Работа передана профилю {profile}"
            ),
        );
        self.prompt(&rec.id, &handover_prompt(&self.instructions_of(id), summary.as_deref(), &diff)).await?;
        Ok(inner.store.get_session(&rec.id)?)
    }

    /// The session's agent, asked to sum up its work for whoever continues. None when it has no conversation, cannot
    /// be started, or takes longer than HANDOVER_WAIT
    async fn ask_summary(&self, src: &SessionRecord) -> Option<String> {
        src.acp_session_id.as_ref()?;
        if !self.is_running(&src.id) {
            self.reopen_session(&src.id).await.ok()?;
        }
        let mut rx = self.subscribe();
        let ask = plyfold_i18n::tr!(
            "この作業を別のエージェントに引き継ぎます。ファイルは変えずに、引き継ぎのメモを書いてください: 何を頼まれたか、何をしたか、何が残っているか、気をつけること。",
            "This work is being handed over to another agent. Without changing any files, write a handover note: what was asked, what was done, what is left, and anything to watch out for.",
            "这项工作将交给另一个代理。请不要更改任何文件，写一份交接说明：被要求做什么、已完成什么、还剩什么、需要注意什么。",
            "Este trabajo se va a transferir a otro agente. Sin modificar ningún archivo, escribe una nota de traspaso: qué se pidió, qué se hizo, qué falta y cualquier aspecto a tener en cuenta.",
            "Este trabalho está sendo transferido para outro agente. Sem alterar nenhum arquivo, escreva uma nota de passagem: o que foi pedido, o que foi feito, o que falta e qualquer ponto de atenção.",
            "Ce travail est transféré à un autre agent. Sans modifier aucun fichier, rédigez une note de passation : ce qui a été demandé, ce qui a été fait, ce qu'il reste à faire et tout point d'attention.",
            "이 작업을 다른 에이전트에게 인계합니다. 파일을 변경하지 말고 인계 메모를 작성해 주세요. 받은 요청, 완료한 작업, 남은 작업, 주의할 점을 적어 주세요.",
            "Работа передаётся другому агенту. Не меняя файлов, напишите заметку для передачи: что было поручено, что сделано, что осталось и на что обратить внимание."
        );
        self.prompt(&src.id, &ask).await.ok()?;
        let mut text = String::new();
        let ended = tokio::time::timeout(HANDOVER_WAIT, async {
            loop {
                match rx.recv().await {
                    Ok(EngineEvent::Update { session_id, update }) if session_id == src.id && update["sessionUpdate"] == "agent_message_chunk" => {
                        if let Some(chunk) = update["content"]["text"].as_str().filter(|_| text.len() < HANDOVER_SUMMARY_MAX) {
                            text.push_str(chunk);
                        }
                    }
                    Ok(EngineEvent::TurnEnded { session_id, limited, error, .. }) if session_id == src.id => {
                        if !limited {
                            return error.is_none();
                        }
                        text.clear();
                    }
                    Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => return false,
                }
            }
        })
        .await
        .unwrap_or(false);
        if !ended {
            let _ = self.cancel(&src.id).await;
            return None;
        }
        let text = text.trim();
        (!text.is_empty()).then(|| text.to_string())
    }

    /// What the user asked the session, oldest first (the last HANDOVER_INSTRUCTIONS, each cut short)
    fn instructions_of(&self, id: &str) -> Vec<String> {
        // Pull recent prompt events directly via the partial usage_kind index instead of paging the entire log
        let limit = HANDOVER_INSTRUCTIONS.saturating_mul(3).max(HANDOVER_INSTRUCTIONS + 4);
        let Ok(batch) = self.inner.store.recent_prompt_events(id, limit) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for e in batch {
            let Ok(v) = serde_json::from_str::<Value>(&e.payload) else { continue };
            let text: String =
                v["params"]["prompt"].as_array().map(|a| a.iter().filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("")).unwrap_or_default();
            let text = text.trim();
            if !text.is_empty() {
                out.push(text.chars().take(2000).collect());
            }
        }
        // The note asked for by hand_over is not one of the user's instructions
        out.retain(|t: &String| {
            !t.contains(HANDOVER_MARK_JA)
                && !t.contains(HANDOVER_MARK_EN)
                && !t.contains(HANDOVER_MARK_ZH)
                && !t.contains(HANDOVER_MARK_ES)
                && !t.contains(HANDOVER_MARK_PT)
                && !t.contains(HANDOVER_MARK_FR)
                && !t.contains(HANDOVER_MARK_KO)
                && !t.contains(HANDOVER_MARK_RU)
        });
        let skip = out.len().saturating_sub(HANDOVER_INSTRUCTIONS);
        out.split_off(skip)
    }

    /// Open a side chat on a session: a read-only fork in the same workspace, for questions that should not enter the
    /// main conversation. Allowed while the main session is working (the fork starts from what the agent has saved so
    /// far). Its permission requests are declined, and a read-only mode is chosen when the agent has one
    pub async fn open_side_chat(&self, id: &str) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        let src = inner.store.get_session(id)?;
        if src.side_of.is_some() {
            return Err(CoreError::NoConversation(id.into()));
        }
        let acp = src.acp_session_id.clone().ok_or_else(|| CoreError::NoConversation(id.into()))?;
        if src.status == SessionStatus::Starting {
            return Err(CoreError::Busy(id.into()));
        }
        let repo = src.repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        let cwd = src.worktree_path.clone().unwrap_or_else(|| repo.clone());
        let title = plyfold_i18n::tr!("サイドチャット", "Side chat", "侧边对话", "Chat lateral", "Chat lateral", "Chat latéral", "사이드 채팅", "Боковой чат");
        let rec = inner.store.create_session(NewSession {
            title,
            profile: src.profile.clone(),
            agent: src.agent.clone(),
            repo_path: Some(repo),
            worktree_path: src.worktree_path.clone(),
            branch: src.branch.clone(),
            base_ref: src.base_ref.clone(),
            side_of: Some(id.to_string()),
            chat: src.chat,
            review: false,
            model: src.model.clone(),
            effort: src.effort.clone(),
            delegate_of: None,
        })?;
        inner.emit(EngineEvent::SessionCreated { session: rec.clone() });
        if let Err(e) = self.launch(&rec.id, &src.profile, Path::new(&cwd), Resume::Fork(acp)).await {
            let _ = self.close_side_chat(&rec.id).await;
            return Err(e);
        }
        // Ask the agent itself not to edit too, where it has such a mode (Claude Code: plan, Codex: read-only, OpenCode: plan)
        if let Some(mode) = self.side_mode(&rec.id) {
            let _ = self.set_category(&rec.id, Category::Mode, &mode).await;
        }
        Ok(inner.store.get_session(&rec.id)?)
    }

    /// Close a side chat: stop its agent and delete it. Its agent-side conversation is remembered so it is not offered
    /// as a CLI conversation to open
    pub async fn close_side_chat(&self, id: &str) -> Result<(), CoreError> {
        let rec = self.inner.store.get_session(id)?;
        if rec.side_of.is_none() {
            return Err(CoreError::NoConversation(id.into()));
        }
        self.close_session(id).await?;
        if let Some(acp) = &rec.acp_session_id {
            self.inner.store.dismiss_conversation(acp)?;
        }
        self.forget_session(id);
        if rec.chat && rec.review {
            let _ = std::fs::remove_dir_all(self.chat_dir(id));
        }
        self.inner.store.delete_session(id)?;
        Ok(())
    }

    /// Conversations this CLI already has in `repo`, excluding ones Plyfold already recorded.
    /// The agent process used for the list is stopped before this returns.
    pub async fn list_cli_sessions(&self, profile: &str, repo: &Path) -> Result<Vec<CliSession>, CoreError> {
        let dir = plyfold_worktree::repo_root(repo).unwrap_or_else(|_| repo.to_path_buf());
        let inner = &self.inner;
        let cfg = inner.config.read().unwrap().clone();
        let profile_owned = profile.to_string();
        let state_dir = inner.state_dir.clone();
        let dir_clone = dir.clone();
        let secrets = inner.secrets.clone();
        let resolved = tokio::task::spawn_blocking(move || cfg.resolve(&profile_owned, &state_dir, &dir_clone, secrets.as_ref()))
            .await
            .map_err(|e| CoreError::Provision(e.to_string()))??;
        let (client, mut rx) = AcpClient::connect(&resolved.spawn, None).await?;
        let client = Arc::new(client);
        let reader = {
            let client = client.clone();
            tokio::spawn(async move {
                while let Some(msg) = rx.recv().await {
                    match msg {
                        AgentMessage::PermissionRequest { request_id, .. } => {
                            let _ = client.respond_permission(request_id, None).await;
                        }
                        AgentMessage::OtherRequest { request_id, .. } => {
                            let _ = client.respond_unsupported(request_id).await;
                        }
                        AgentMessage::Closed => break,
                        AgentMessage::Update { .. } | AgentMessage::OtherNotification { .. } => {}
                    }
                }
            })
        };
        let listed = async {
            if !client.supports_list() {
                return Err(CoreError::ListUnsupported);
            }
            let mut known: HashSet<String> = inner.store.list_sessions()?.into_iter().filter_map(|s| s.acp_session_id).collect();
            known.extend(inner.store.dismissed_conversations()?);
            let mut sessions = Vec::new();
            for info in client.list_sessions(&dir).await? {
                let acp_session_id = info.session_id.0.to_string();
                if acp_session_id.is_empty() || known.contains(&acp_session_id) {
                    continue;
                }
                let title = info.title.filter(|t| !t.trim().is_empty());
                sessions.push(CliSession { acp_session_id, title, updated_at: info.updated_at });
            }
            sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| a.title.cmp(&b.title)));
            Ok(sessions)
        }
        .await;
        reader.abort();
        client.shutdown().await;
        match listed {
            Err(CoreError::Acp(AcpError::Rpc { code: AcpError::METHOD_NOT_FOUND, .. })) => Err(CoreError::ListUnsupported),
            other => other,
        }
    }

    /// Open a conversation the CLI already has, in a new worktree. Uncommitted files stay in `repo`.
    /// With `worktree`, the conversation continues in a worktree of its own; without it, or when `repo` is not a git
    /// repository, in the folder itself
    pub async fn adopt_session(&self, profile: &str, repo: &Path, acp_session_id: &str, title: &str, worktree: bool) -> Result<SessionRecord, CoreError> {
        self.adopt_session_with_created(profile, repo, acp_session_id, title, worktree, |_| {}).await
    }

    /// `created` is called as soon as the session's record exists, before its folder is prepared and the agent loads
    /// the conversation, so a caller can show the session while that happens
    pub async fn adopt_session_with_created(
        &self,
        profile: &str,
        repo: &Path,
        acp_session_id: &str,
        title: &str,
        worktree: bool,
        created: impl FnOnce(&SessionRecord) + Send,
    ) -> Result<SessionRecord, CoreError> {
        let inner = &self.inner;
        if acp_session_id.is_empty() {
            return Err(CoreError::NoConversation(String::new()));
        }
        if inner.store.list_sessions()?.iter().any(|s| s.acp_session_id.as_deref() == Some(acp_session_id)) {
            return Err(CoreError::AlreadyInPlyfold);
        }
        let agent = inner.config.read().unwrap().profiles.get(profile).map(|p| p.agent.clone()).unwrap_or_else(|| profile.to_string());
        let title = if title.trim().is_empty() {
            plyfold_i18n::tr!("（無題）", "(untitled)", "（无标题）", "(sin título)", "(sem título)", "(sans titre)", "(제목 없음)", "(Беззапятнанный)")
        } else {
            title.to_string()
        };
        let rec = inner.store.create_session(NewSession { title, profile: profile.to_string(), agent, ..Default::default() })?;
        inner.emit(EngineEvent::SessionCreated { session: rec.clone() });
        created(&rec);
        let in_git = plyfold_worktree::repo_root(repo).is_ok();
        let prepared = if worktree && in_git {
            inner.worktrees.create(repo, &rec.id, None).map_err(CoreError::from)
        } else {
            inner.store.set_workspace(&rec.id, Some(&repo.display().to_string()), None, None, None)?;
            inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(&rec.id)? });
            self.launch(&rec.id, profile, repo, Resume::Load { session_id: acp_session_id.to_string(), adopted: true }).await?;
            return Ok(inner.store.get_session(&rec.id)?);
        };
        let cwd = match prepared {
            Ok(wt) => {
                inner.store.set_workspace(
                    &rec.id,
                    Some(&wt.repo.display().to_string()),
                    Some(&wt.path.display().to_string()),
                    Some(&wt.branch),
                    Some(&wt.base),
                )?;
                wt.path
            }
            Err(e) => {
                inner.notice_err(
                    &rec.id,
                    plyfold_i18n::tr!(
                        "作業場所を用意できません: {e}",
                        "Cannot prepare the workspace: {e}",
                        "无法准备工作区：{e}",
                        "No se puede preparar el espacio de trabajo: {e}",
                        "Não é possível preparar o espaço de trabalho: {e}",
                        "Impossible de préparer l'espace de travail : {e}",
                        "작업 공간을 준비할 수 없습니다: {e}",
                        "Невозможно подготовить рабочую область: {e}"
                    ),
                );
                inner.set_status(&rec.id, SessionStatus::Error);
                return Err(e);
            }
        };
        inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(&rec.id)? });
        self.launch(&rec.id, profile, &cwd, Resume::Load { session_id: acp_session_id.to_string(), adopted: true }).await?;
        Ok(inner.store.get_session(&rec.id)?)
    }

    async fn launch(&self, id: &str, profile: &str, cwd: &Path, resume: Resume) -> Result<(), CoreError> {
        let inner = self.inner.clone();
        inner.set_status(id, SessionStatus::Starting);
        let result: Result<(), CoreError> = async {
            let provisioner = inner.provisioner.read().unwrap().clone();
            if let Some(p) = provisioner {
                let pending = p.pending(&inner.config.read().unwrap(), profile);
                if let Some(name) = pending {
                    inner.notice(
                        id,
                        plyfold_i18n::tr!(
                            "{name} をダウンロードしています",
                            "Downloading {name}",
                            "正在下载 {name}",
                            "Descargando {name}",
                            "Baixando {name}",
                            "Téléchargement de {name}", "{name} 다운로드", "Скачивание {name}"
                        ),
                    );
                    let _installing = inner.provisioning.lock().await;
                    let still_pending = p.pending(&inner.config.read().unwrap(), profile).is_some();
                    if still_pending {
                        let profile = profile.to_string();
                        let config = tokio::task::spawn_blocking(move || p.install(&profile))
                            .await
                            .map_err(|e| CoreError::Provision(e.to_string()))?
                            .map_err(CoreError::Provision)?;
                        *inner.config.write().unwrap() = config;
                    }
                }
            }
            let cfg = inner.config.read().unwrap().clone();
            let profile_owned = profile.to_string();
            let state_dir = inner.state_dir.clone();
            let cwd_owned = cwd.to_path_buf();
            let secrets = inner.secrets.clone();
            let mut resolved = tokio::task::spawn_blocking(move || cfg.resolve(&profile_owned, &state_dir, &cwd_owned, secrets.as_ref()))
                .await
                .map_err(|e| CoreError::Provision(e.to_string()))??;
            // A port of its own for dev servers, so sessions side by side do not fight over 3000 (most dev servers
            // read PORT; PLYFOLD_PORT is there for scripts that want to know it)
            if let Some(port) = session_port(&inner, id)? {
                resolved.spawn.env_set.push(("PORT".into(), port.to_string()));
                resolved.spawn.env_set.push(("PLYFOLD_PORT".into(), port.to_string()));
            }
            let mut msg = format!("起動: {} {}", resolved.spawn.command, resolved.spawn.args.join(" "));
            if !resolved.env_summary.is_empty() {
                msg += &format!("（{}）", resolved.env_summary.join(", "));
            }
            inner.notice(id, msg);

            // Hold a weak reference to avoid an Inner → Live → connection → sink → Inner cycle.
            // `profile` is fixed for the lifetime of this Live connection (switching profiles relaunches).
            let unlogged_replay = Arc::new(AtomicBool::new(false));
            let sink: FrameSink = {
                let unlogged_replay = unlogged_replay.clone();
                let weak = Arc::downgrade(&inner);
                let id = id.to_string();
                let profile = profile.to_string();
                // Agents resend an unchanged slash-command list (50 KB or more) every few turns. One copy is enough
                // in the log, and the history only reads the last
                let seen_lists = Mutex::new(HashSet::<u64>::new());
                Arc::new(move |dir, line: &str| {
                    let Some(inner) = weak.upgrade() else { return };
                    let kind = if dir == Direction::In { EventKind::FrameIn } else { EventKind::FrameOut };
                    if dir == Direction::In && line.contains("available_commands_update") && !first_command_list(&seen_lists, line) {
                        return;
                    }
                    if dir == Direction::In && unlogged_replay.load(Ordering::SeqCst) && is_resent_update(line) {
                        return;
                    }
                    inner.store.enqueue_event_with_profile(&id, &profile, kind, line);
                })
            };
            let (client, rx) = AcpClient::connect_with_features(
                &resolved.spawn,
                Some(sink),
                ClientFeatures {
                    forms: inner.form_support.load(Ordering::SeqCst),
                    background_tasks: inner.background_task_support.load(Ordering::SeqCst),
                    subagents: inner.subagent_support.load(Ordering::SeqCst),
                },
            )
            .await?;
            let info = SessionInfo { supports_steering: client.supports_steering(), ..SessionInfo::default() };
            let live = Arc::new(Live {
                antigravity: resolved.agent == "antigravity-acp"
                    || client.init.agent_info.as_ref().is_some_and(|info| matches!(info.name.as_str(), "antigravity-acp" | "Antigravity ACP Server")),
                client,
                acp_sid: Mutex::new(String::new()),
                subagents: Mutex::new(HashMap::new()),
                permissions: Mutex::new(HashMap::new()),
                forms: Mutex::new(HashMap::new()),
                last_activity: Mutex::new(Instant::now()),
                watchdog_changed: tokio::sync::Notify::new(),
                in_turn: AtomicBool::new(false),
                prompt_stage: Mutex::new(1),
                turn_followups: tokio::sync::Mutex::new(Vec::new()),
                stalled: AtomicBool::new(false),
                closing: AtomicBool::new(false),
                processed: AtomicU64::new(0),
                progress: tokio::sync::Notify::new(),
                info: Mutex::new(info),
                clock: Mutex::new(None),
                last_live_emit: Mutex::new(Instant::now()),
                replaying: AtomicBool::new(false),
                ready: AtomicBool::new(false),
                pending_restore: Mutex::new((None, None)),
                turn_text: Mutex::new(String::new()),
                autonomous_turn: Mutex::new(None),
                tasks: Mutex::new(HashSet::new()),
                tool_calls: Mutex::new(HashMap::new()),
                policy: inner.store.get_session(id).map(|r| Policy::of(&r)).unwrap_or(Policy::Coding),
                mailbox_token: Mutex::new(None),
            });
            // Start receiving first so the history resent by session/load is captured
            tokio::spawn(pump(inner.clone(), id.to_string(), live.clone(), rx));

            let artifact = inner.artifact_mcp.read().unwrap().clone().filter(|_| live.policy != Policy::DeclineAll);
            if let Some(server) = &artifact {
                // The built-in replaces the earlier manual preset without registering two copies.
                resolved.mcp.retain(|configured| configured.name().trim() != server.name);
            }
            let mailbox = inner.mailbox.read().unwrap().as_ref().and_then(|mailbox| mailbox.server(id, live.policy));
            if let Some((server, token)) = mailbox.as_ref().map(|(server, token)| (server, token.clone())) {
                *live.mailbox_token.lock().unwrap() = Some(token);
                resolved.mcp.retain(|configured| configured.name().trim() != server.name);
            }
            let (mut mcp_servers, skipped) = plyfold_profile::prepare_mcp(&resolved.mcp, live.client.supports_mcp_http(), live.client.supports_mcp_sse());
            if let Some(mut server) = artifact {
                server.args.push(id.to_string());
                mcp_servers.push(McpServer::Stdio(server));
            }
            if let Some((server, _)) = mailbox {
                mcp_servers.push(McpServer::Stdio(server));
            }
            for message in skipped {
                inner.notice(id, message);
            }

            // A side chat or reviewer does not edit the workspace: the agents that take a list of tools to leave out
            // (Claude Code) get one without the edit tools
            let side_meta = inner.store.get_session(id).ok().filter(|r| r.side_of.is_some()).map(|_| side_session_meta());
            let opened: Result<String, CoreError> = async {
                if let Resume::Fork(old) = &resume {
                    if !live.client.supports_fork() {
                        return Err(CoreError::ForkUnsupported);
                    }
                    // Anything the agent sends before the response is a resend, not new output. The transcript already
                    // has the conversation, copied from the source session's log
                    let _ = inner.store.append_event(id, EventKind::Note, REPLAY_BEGIN);
                    live.replaying.store(true, Ordering::SeqCst);
                    let quiet = UnloggedReplay::start(&unlogged_replay);
                    let forked = live.client.fork_session(old, cwd, mcp_servers.clone(), side_meta.as_ref()).await;
                    if let Ok((_, barrier)) = &forked {
                        live.wait_processed(*barrier).await;
                    }
                    drop(quiet);
                    live.replaying.store(false, Ordering::SeqCst);
                    let _ = inner.store.append_event(id, EventKind::Note, REPLAY_END);
                    let resp = match forked {
                        Ok((resp, _)) => resp,
                        Err(AcpError::Rpc { code: AcpError::METHOD_NOT_FOUND, .. }) => return Err(CoreError::ForkUnsupported),
                        Err(e) => return Err(e.into()),
                    };
                    let sid = resp["sessionId"].as_str().unwrap_or_default().to_string();
                    if sid.is_empty() {
                        return Err(CoreError::ForkUnsupported);
                    }
                    live.info.lock().unwrap().apply_session_response(&resp);
                    inner.store.set_acp_session_id(id, &sid)?;
                    if live.info.lock().unwrap().current_mode.is_none()
                        && let Some(mode) = &resolved.default_mode
                    {
                        live.client.set_mode(&sid, mode).await?;
                        live.info.lock().unwrap().current_mode = Some(mode.clone());
                    }
                    return Ok(sid);
                }
                // Why reopening failed (reported when continuing in a new session)
                let mut fallback = None;
                if let Resume::Load { session_id: old, adopted } = &resume {
                    if live.client.supports_load_session() {
                        // Mark the resent history in the event log so it is not rebuilt as a second copy of the conversation
                        let _ = inner.store.append_event(id, EventKind::Note, REPLAY_BEGIN);
                        live.replaying.store(true, Ordering::SeqCst);
                        // An adopted CLI conversation has no copy of its own yet: keep_resent_history copies it from here
                        let quiet = (!*adopted).then(|| UnloggedReplay::start(&unlogged_replay));
                        let loaded = live.client.load_session(old, cwd, mcp_servers.clone(), side_meta.as_ref()).await;
                        if let Ok((_, barrier)) = &loaded {
                            live.wait_processed(*barrier).await;
                        }
                        drop(quiet);
                        live.replaying.store(false, Ordering::SeqCst);
                        let _ = inner.store.append_event(id, EventKind::Note, REPLAY_END);
                        match loaded {
                            Ok((resp, _)) => {
                                live.info.lock().unwrap().apply_session_response(&resp);
                                inner.store.set_acp_session_id(id, old)?;
                                if *adopted {
                                    // Plyfold has no earlier copy, so lift the resend out of the load request where the transcript skips it
                                    inner.store.keep_resent_history(id, REPLAY_BEGIN, REPLAY_END)?;
                                    let in_worktree = inner.store.get_session(id).ok().is_some_and(|r| r.worktree_path.is_some());
                                    inner.notice(
                                        id,
                                        if in_worktree {
                                            plyfold_i18n::tr!(
                                                "この CLI にあった会話を、新しい worktree で開きました（未コミットの変更は含みません）",
                                                "Opened a conversation this CLI already had, in a new worktree (uncommitted changes are not included)",
                                                "已在新 worktree 中打开此 CLI 已有的对话（不含未提交的更改）",
                                                "Se abrió una conversación que este CLI ya tenía, en un nuevo worktree (los cambios sin confirmar no están incluidos)",
                                                "Aberta uma conversa que esta CLI já tinha, em um novo worktree (alterações não confirmadas não estão incluídas)",
                                                "Conversation existante de cette CLI ouverte dans un nouveau worktree (les modifications non validées ne sont pas incluses)", "이 CLI에 이미 존재하는 대화상태를 새 작업 트리에서 열었습니다. (변경사항이 없는 상태는 포함되지 않습니다.)", "Открыта переписка в новой worktree (не включены незавершенные изменения)"
                                            )
                                        } else {
                                            plyfold_i18n::tr!(
                                                "この CLI にあった会話を、このフォルダのまま開きました",
                                                "Opened a conversation this CLI already had, in this folder",
                                                "已在此文件夹中打开此 CLI 已有的对话",
                                                "Se abrió una conversación que este CLI ya tenía, en esta carpeta",
                                                "Aberta uma conversa que esta CLI já tinha, nesta pasta",
                                                "Conversation existante de cette CLI ouverte dans ce dossier", "이 CLI에 이미 존재하는 대화상태를 이 폴더에서 열었습니다", "Открыт диалог, который уже был доступен в этом CLI, в этой папке"
                                            )
                                        },
                                    );
                                }
                                return Ok(old.clone());
                            }
                            // Adopting a missing conversation must not silently start a blank one
                            Err(AcpError::Rpc { code: -32002, .. }) if *adopted => return Err(CoreError::ConversationMissing),
                            Err(e) if *adopted => {
                                return Err(match background_session(&e.to_string()) {
                                    Some(id) => CoreError::ConversationRunning(id),
                                    None => e.into(),
                                });
                            }
                            // The agent has no record of the conversation (e.g. it exited before saving). Continue in a new session
                            Err(AcpError::Rpc { code: -32002, .. }) => {
                                fallback = Some(plyfold_i18n::tr!(
                                    "エージェントの側にこの会話の記録が見つからないため、新しいセッションを作りました（文脈は引き継がれません。Plyfold の記録は残っています）",
                                    "The agent has no record of this conversation, so a new session was created (context is not carried over; Plyfold keeps its own record)",
                                    "代理端找不到此对话的记录，因此新建了会话（上下文不会延续。Plyfold 的记录仍会保留）",
                                    "El agente no tiene registro de esta conversación, por lo que se creó una nueva sesión (el contexto no se conserva; Plyfold mantiene su propio registro)",
                                    "O agente não tem registro desta conversa, portanto foi criada uma nova sessão (o contexto não é mantido; o Plyfold mantém seu próprio registro)",
                                    "L'agent n'a aucune trace de cette conversation, une nouvelle session a donc été créée (le contexte n'est pas conservé ; Plyfold conserve son propre historique)", "에이전트는 이 대화에 대한 기록이 없으므로, 새로운 세션이 생성되었습니다. (컨텐츠는 이어지지 않으며, Plyfold은 자체 기록을 유지합니다.)", "Агент не имеет записей этого разговора, поэтому была создана новая сессия (контекст не передается; Plyfold сохраняет свои записи)."
                                ));
                            }
                            Err(e) => return Err(e.into()),
                        }
                    } else if *adopted {
                        return Err(CoreError::CannotResume);
                    } else {
                        fallback = Some(plyfold_i18n::tr!(
                            "このエージェントは開き直しに対応していないため、新しいセッションを作りました（文脈は引き継がれません）",
                            "This agent cannot reopen sessions, so a new session was created (context is not carried over)",
                            "此代理不支持重新打开会话，因此新建了会话（上下文不会延续）",
                            "Este agente no puede reabrir sesiones, por lo que se creó una nueva sesión (el contexto no se conserva)",
                            "Este agente não pode reabrir sessões, portanto foi criada uma nova sessão (o contexto não é mantido)",
                            "Cet agent ne peut pas rouvrir de sessions, une nouvelle session a donc été créée (le contexte n'est pas conservé)", "이 에이전트는 세션을 다시 열 수 없으므로, 새로운 세션이 생성되었습니다 (컨텐츠는 이어지지 않습니다).", "Этот агент не может снова открывать сессии, поэтому была создана новая сессия (контекст не передается в следующую сессию)."
                        ));
                    }
                }
                {
                    {
                        let r = live.client.new_session_with(cwd, mcp_servers, side_meta.as_ref()).await?;
                        let sid = r.session_id.0.to_string();
                        live.info.lock().unwrap().apply_session_response(&serde_json::to_value(&r).unwrap_or_default());
                        if let Some(msg) = fallback {
                            inner.notice(id, msg);
                        }
                        inner.store.set_acp_session_id(id, &sid)?;
                        if let Some(mode) = &resolved.default_mode {
                            live.client.set_mode(&sid, mode).await?;
                            live.info.lock().unwrap().current_mode = Some(mode.clone());
                        }
                        Ok(sid)
                    }
                }
            }
            .await;
            let sid = match opened {
                Ok(sid) => {
                    *live.acp_sid.lock().unwrap() = sid.clone();
                    sid
                }
                Err(e) => {
                    live.closing.store(true, Ordering::SeqCst);
                    release_mailbox(&inner, id, &live);
                    let tail = live.client.connection().stderr_tail();
                    live.client.shutdown().await;
                    if !tail.is_empty() {
                        inner.notice(
                            id,
                            plyfold_i18n::tr!(
                                "stderr の最後:\n{}",
                                "Last stderr output:\n{}",
                                "stderr 的最后几行：\n{}",
                                "Última salida de stderr:\n{}",
                                "Última saída de stderr:\n{}",
                                "Dernière sortie stderr :\n{}", "마지막 stderr 출력:\n{}", "Последний вывод stderr:\n{}",
                                tail.join("\n")
                            ),
                        );
                    }
                    return Err(e);
                }
            };
            restore_saved_config(&inner, id, &live, &sid).await;
            live.ready.store(true, Ordering::SeqCst);
            inner.live.lock().unwrap().insert(id.to_string(), live.clone());
            emit_info(&inner, id, &live);
            tokio::spawn(watchdog(inner.clone(), id.to_string(), live));
            Ok(())
        }
        .await;
        match result {
            Ok(()) => {
                inner.set_status(id, SessionStatus::Idle);
                Ok(())
            }
            Err(e) => {
                inner.notice_err(
                    id,
                    plyfold_i18n::tr!(
                        "エージェントを起動できません: {e}",
                        "Cannot start the agent: {e}",
                        "无法启动代理：{e}",
                        "No se puede iniciar el agente: {e}",
                        "Não é possível iniciar o agente: {e}",
                        "Impossible de démarrer l'agent : {e}",
                        "에이전트를 시작할 수 없습니다: {e}",
                        "Невозможно запустить агента: {e}"
                    ),
                );
                inner.set_status(id, SessionStatus::Error);
                Err(e)
            }
        }
    }

    /// Start a turn. Does not wait for it to finish (TurnEnded arrives when it does)
    pub async fn prompt(&self, id: &str, text: &str) -> Result<(), CoreError> {
        self.prompt_with(id, text, &[]).await
    }

    /// Start a turn with images or files attached
    pub async fn prompt_with(&self, id: &str, text: &str, attachments: &[Attachment]) -> Result<(), CoreError> {
        let starting = self.reserve_turn_start(id)?;
        // A new prompt replaces one waiting for a limit to lift
        self.drop_resume(id);
        self.wake(id).await?;
        self.start_checked_turn(id, text, attachments, Vec::new(), starting, false).await
    }

    /// Add to the current turn, leaving the prompt with the caller if the agent could not take it.
    pub async fn steer(&self, id: &str, text: &str, attachments: &[Attachment]) -> Result<bool, CoreError> {
        let Ok(live) = self.inner.live(id) else { return Ok(false) };
        let mut followups = live.turn_followups.lock().await;
        if !live.in_turn.load(Ordering::SeqCst) || live.closing.load(Ordering::SeqCst) || !live.client.supports_steering() {
            return Ok(false);
        }
        let blocks = attach::prompt_blocks(text, attachments, live.client.supports_images(), &self.inner.data_dir.join("attachments"))
            .map_err(|e| CoreError::Attachment(e.to_string()))?;
        let Some(barrier) = live.client.steer(&live.sid(), &blocks).await? else { return Ok(false) };
        live.wait_processed(barrier).await;
        followups.push((text.to_string(), attachments.to_vec()));
        self.inner
            .emit(EngineEvent::Update { session_id: id.into(), update: serde_json::json!({ "sessionUpdate": "plyfold_prompt_injected", "prompt": blocks }) });
        Ok(true)
    }

    fn reserve_turn_start(&self, id: &str) -> Result<StartingTurn, CoreError> {
        if !self.inner.starting_turns.lock().unwrap().insert(id.into()) {
            return Err(CoreError::Busy(id.into()));
        }
        Ok(StartingTurn { inner: self.inner.clone(), id: id.into() })
    }

    /// Use the first profile in the configured chain whose daily budget is still available.
    async fn profile_within_budget(&self, initial: &str, tried: &mut Vec<String>) -> Result<String, CoreError> {
        // Snapshot the bounded fallback chain under a brief read lock so we never hold `config` across SQLite I/O.
        let chain: Vec<(String, plyfold_profile::DailyLimit)> = {
            let cfg = self.inner.config.read().unwrap();
            let mut out = Vec::new();
            let mut current = initial.to_string();
            let mut seen = HashSet::new();
            while let Some(limit) = cfg.daily_limits.get(&current).filter(|limit| !limit.is_empty()) {
                out.push((current.clone(), limit.clone()));
                seen.insert(current.clone());
                let Some(next) = cfg.fallback_for(&current).filter(|to| !seen.contains(to)) else {
                    break;
                };
                current = next;
            }
            if out.is_empty() {
                return Ok(initial.to_string());
            }
            // Keep the final unlimited fallback target (if any) reachable after the loop.
            if let Some((last, _)) = out.last()
                && let Some(next) = cfg.fallback_for(last).filter(|to| !seen.contains(to) && !tried.contains(to))
            {
                out.push((next, plyfold_profile::DailyLimit::default()));
            }
            out
        };
        // Reading and summing the day's usage is blocking work
        let inner = Arc::clone(&self.inner);
        let (initial, mut moved) = (initial.to_string(), std::mem::take(tried));
        let (picked, moved) = tokio::task::spawn_blocking(move || {
            let picked = daily_limits::DailyUsage::read(&inner.store).and_then(|daily| Self::pick_within_budget(&daily, &chain, &initial, &mut moved));
            (picked, moved)
        })
        .await
        .map_err(|e| CoreError::Io(std::io::Error::other(e)))?;
        *tried = moved;
        picked
    }

    fn pick_within_budget(
        daily: &daily_limits::DailyUsage,
        chain: &[(String, plyfold_profile::DailyLimit)],
        initial: &str,
        tried: &mut Vec<String>,
    ) -> Result<String, CoreError> {
        let mut first_limit = None;
        for i in 0..chain.len() {
            let (current, limit) = &chain[i];
            if limit.is_empty() {
                return Ok(current.clone());
            }
            let Some(error) = daily.exceeded(current, limit) else {
                return Ok(current.clone());
            };
            tried.push(current.clone());
            let next = chain.get(i + 1).map(|(name, _)| name).filter(|to| !tried.contains(*to));
            if next.is_none() {
                return Err(first_limit.unwrap_or(error));
            }
            first_limit.get_or_insert(error);
        }
        Ok(initial.to_string())
    }

    /// The caller holds the session's turn-start reservation.
    async fn start_checked_turn(
        &self,
        id: &str,
        text: &str,
        attachments: &[Attachment],
        mut tried: Vec<String>,
        starting: StartingTurn,
        mailbox: bool,
    ) -> Result<(), CoreError> {
        if self.inner.live(id)?.in_turn.load(Ordering::SeqCst) {
            return Err(CoreError::Busy(id.into()));
        }
        loop {
            let rec = self.inner.store.get_session(id)?;
            let to = self.profile_within_budget(&rec.profile, &mut tried).await?;
            // The budget is read off the runtime: the session may have been closed or moved meanwhile
            let now = self.inner.store.get_session(id)?;
            if now.profile != rec.profile {
                continue;
            }
            self.inner.live(id)?;
            if to == rec.profile {
                let engine = self.clone();
                let text = text.to_string();
                let attachments = attachments.to_vec();
                // The connection this prompt is for: if the session is reopened before the blocking start runs, the
                // prompt must not go to the new one
                let expected = self.inner.live(id)?;
                // Workspace checks can call SQLite and Git under the checkout lock.
                return tokio::task::spawn_blocking(move || engine.start_turn(text, attachments, tried, starting, mailbox, &expected))
                    .await
                    .map_err(std::io::Error::other)?;
            }
            self.inner.notice(
                id,
                plyfold_i18n::tr!(
                    "{} は日次利用上限に達したため、{to} に切り替えて指示を送ります",
                    "{} reached its daily usage limit. Sending the prompt with {to}",
                    "{} 已达到每日用量上限，将使用 {to} 发送指令",
                    "{} alcanzó su límite diario de uso. Enviando la instrucción con {to}",
                    "{} atingiu seu limite diário de uso. Enviando a instrução com {to}",
                    "{} a atteint sa limite d'utilisation quotidienne. Envoi de l'instruction avec {to}",
                    "{0}의 일일 사용 제한에 도달했습니다. {to}와 함께 프롬프트를 전송합니다.",
                    "{0} достигло своего ежедневного лимита использования. Отправляю команду с {to}.",
                    rec.profile
                ),
            );
            self.switch_to_fallback(&rec, &to).await?;
            // Usage can change in another session while this agent starts.
        }
    }

    /// `tried`: profiles this prompt already hit a limit with (a fallback chain never goes round in a circle)
    fn start_turn(
        &self,
        mut text: String,
        mut attachments: Vec<Attachment>,
        tried: Vec<String>,
        starting: StartingTurn,
        mailbox: bool,
        expected: &Arc<Live>,
    ) -> Result<(), CoreError> {
        let inner = self.inner.clone();
        let id = starting.id.as_str();
        let live = inner.live(id)?;
        if !Arc::ptr_eq(&live, expected) {
            return Err(CoreError::NotRunning(id.into()));
        }
        // For agents without image support, write images to the state dir and pass them as links
        let blocks = attach::prompt_blocks(&text, &attachments, live.client.supports_images(), &inner.data_dir.join("attachments"))
            .map_err(|e| CoreError::Attachment(e.to_string()))?;
        let checkouts = inner.checkouts.lock().unwrap();
        if !checkouts.is_empty() {
            let record = inner.store.get_session(id)?;
            if checkouts.iter().any(|root| session_in_workspace(&record, root)) {
                return Err(CoreError::Busy(id.into()));
            }
        }
        if live.in_turn.swap(true, Ordering::SeqCst) {
            return Err(CoreError::Busy(id.into()));
        }
        live.touch();
        live.stalled.store(false, Ordering::SeqCst);
        let clock = TurnClock::new();
        live.info.lock().unwrap().live = Some(clock.live());
        *live.clock.lock().unwrap() = Some(clock);
        live.turn_text.lock().unwrap().clear();
        *live.prompt_stage.lock().unwrap() = 0;
        if mailbox {
            inner.emit(EngineEvent::Update { session_id: id.into(), update: serde_json::json!({ "sessionUpdate": "plyfold_mailbox_turn", "text": text }) });
        }
        inner.set_status(id, SessionStatus::Working);
        // The start time goes out right away, so the time taken counts from the first moment
        emit_info(&inner, id, &live);
        drop(checkouts);
        live.watchdog_changed.notify_one();
        let id = id.to_string();
        drop(starting);
        tokio::spawn(async move {
            // The folder before the turn, to show what the turn changed
            let turn_dir = turn_dir(&inner, &id);
            let before = turn_tree(turn_dir.clone()).await;
            let cancelled = {
                let mut stage = live.prompt_stage.lock().unwrap();
                let cancelled = *stage == 2;
                *stage = 1;
                cancelled
            };
            let r = if cancelled { Ok(plyfold_acp::TurnResult::cancelled()) } else { live.client.prompt_blocks(&live.sid(), blocks).await };
            // The turn is still on while its last notifications are handled (a stalled turn that gets its answer
            // shows as working again, and the end is reported only after everything it sent)
            if let Ok(turn) = &r {
                live.wait_processed(turn.barrier).await;
            }
            let followups = {
                // An accepted input belongs to this turn's transcript and any retry of the turn.
                let mut followups = live.turn_followups.lock().await;
                live.in_turn.store(false, Ordering::SeqCst);
                live.watchdog_changed.notify_one();
                std::mem::take(&mut *followups)
            };
            for (followup, files) in followups {
                if !followup.is_empty() {
                    if !text.is_empty() {
                        text.push_str("\n\n");
                    }
                    text.push_str(&followup);
                }
                attachments.extend(files);
            }
            live.permissions.lock().unwrap().clear();
            elicitation::cancel_forms(&inner, &id, &live).await;
            let after = if before.is_some() { turn_tree(turn_dir.clone()).await } else { None };
            let limit_text = match &r {
                Ok(_) => live.turn_text.lock().unwrap().clone(),
                Err(e) => e.to_string(),
            };
            let limited = hit_limit(&limit_text, r.is_ok());
            let turn_ok = r.is_ok();
            let turn_stop = r.as_ref().ok().and_then(|t| serde_json::to_value(t.response.stop_reason).ok()).unwrap_or(Value::Null);
            let ended = r
                .as_ref()
                .is_ok_and(|t| serde_json::to_value(t.response.stop_reason).ok().and_then(|v| v.as_str().map(str::to_string)).as_deref() == Some("end_turn"));
            match r {
                Ok(turn) => {
                    finish_turn(&inner, &id, &live, &turn.raw["usage"]);
                    let stop = serde_json::to_value(turn.response.stop_reason).ok().and_then(|v| v.as_str().map(str::to_string));
                    inner.emit(EngineEvent::TurnEnded { session_id: id.clone(), stop_reason: stop, error: None, limited });
                }
                Err(e) => {
                    finish_turn(&inner, &id, &live, &Value::Null);
                    inner.notice_err(
                        &id,
                        plyfold_i18n::tr!(
                            "ターンがエラーで終わりました: {e}",
                            "The turn ended with an error: {e}",
                            "轮次因错误而结束：{e}",
                            "El turno terminó con un error: {e}",
                            "O turno terminou com um erro: {e}",
                            "Le tour s'est terminé par une erreur : {e}",
                            "세션이 오류로 끝났습니다: {e}",
                            "Ход закончился с ошибкой: {e}"
                        ),
                    );
                    inner.emit(EngineEvent::TurnEnded { session_id: id.clone(), stop_reason: None, error: Some(e.to_string()), limited });
                }
            }
            if live.closing.load(Ordering::SeqCst) {
                return;
            }
            inner.set_status(&id, SessionStatus::Idle);
            // Counted after the session is idle again (the trees were read at the turn's end)
            if let (Some(dir), Some(before), Some(after)) = (turn_dir, before, after)
                && before != after
            {
                record_turn_changes(&inner, &id, dir, before, after).await;
            }
            let engine = Engine { inner };
            // A turn a hook started ends without hooks, so a hook that prompts on every turn cannot loop
            if !engine.took_hook_prompt(&id) && turn_ok && !limited {
                engine.spawn_hooks(&id, plugins::HookEvent::TurnEnd, serde_json::json!({ "stop_reason": turn_stop }));
            }
            if limited {
                if !engine.continue_with_fallback(&id, &text, &attachments, tried).await {
                    engine.schedule_resume(&id, &text, &attachments, &limit_text);
                }
            } else {
                // The prompt got through, or failed for another reason: nothing waits on a limit any more
                engine.inner.resumes.lock().unwrap().remove(&id);
                if ended {
                    engine.after_turn(&id, &text).await;
                }
            }
        });
        Ok(())
    }

    /// After a turn that ended normally: a reviewed session sends its diff to the reviewer; a reviewer that finished
    /// sends the review that waited on it
    async fn after_turn(&self, id: &str, text: &str) {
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
                    "レビューを始められませんでした: {e}",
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
            let config = inner.config.read().unwrap();
            if !config.profiles.contains_key(p) && !config.agents.contains_key(p) {
                return Err(ProfileError::UnknownTarget(p.into()).into());
            }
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
    /// numbers given in `facts` (session id → a line such as time, tokens and cost), and answers in a session of its
    /// own at the repository. Returns that session's id
    pub async fn compare_verdict(&self, group: &str, profile: &str, instruction: &str, facts: &HashMap<String, String>) -> Result<String, CoreError> {
        let inner = &self.inner;
        {
            let config = inner.config.read().unwrap();
            if !config.profiles.contains_key(profile) && !config.agents.contains_key(profile) {
                return Err(ProfileError::UnknownTarget(profile.into()).into());
            }
        }
        let mut members: Vec<SessionRecord> = inner
            .store
            .list_sessions()?
            .into_iter()
            .filter(|s| s.run_group.as_deref() == Some(group) && s.trashed_at.is_none() && s.side_of.is_none() && !s.review && s.worktree_path.is_some())
            .collect();
        members.sort_by_key(|s| s.created_at);
        if members.len() < 2 {
            return Err(CoreError::NotEnoughRuns);
        }
        let repo = members[0].repo_path.clone().ok_or_else(|| CoreError::NoWorkspace(members[0].id.clone()))?;
        let mut runs = Vec::new();
        for m in &members {
            let diff = self.diff(&m.id)?;
            runs.push(VerdictRun {
                label: if m.profile == m.agent { m.agent.clone() } else { m.profile.clone() },
                branch: m.branch.clone().unwrap_or_default(),
                facts: facts.get(&m.id).cloned().unwrap_or_default(),
                diff,
            });
        }
        let rules = inner.repos.get(&repo).review;
        let prompt = verdict_prompt(instruction, &runs, Some(&rules));

        let agent = inner.config.read().unwrap().profiles.get(profile).map(|p| p.agent.clone()).unwrap_or_else(|| profile.to_string());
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
        let agent = inner.config.read().unwrap().profiles.get(profile).map(|p| p.agent.clone()).unwrap_or_else(|| profile.to_string());
        let r = inner.store.create_session(NewSession {
            title: plyfold_i18n::tr!("レビュー", "Review", "审查", "Revisión", "Revisão", "Révision", "리뷰", "Ревью"),
            profile: profile.to_string(),
            agent,
            repo_path: rec.repo_path.clone(),
            worktree_path: rec.worktree_path.clone(),
            branch: rec.branch.clone(),
            base_ref: rec.base_ref.clone(),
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

    /// After a turn hit a rate or usage limit: when the session's profile names a fallback (another key of the same
    /// agent) not tried for this prompt yet, reopen the session with it and send the prompt again.
    /// An isolated profile keeps conversations in its own directory, so the conversation's files are copied over first
    /// True when the session moved to the fallback and the prompt went out again
    async fn continue_with_fallback(&self, id: &str, text: &str, attachments: &[Attachment], mut tried: Vec<String>) -> bool {
        let inner = &self.inner;
        let Ok(starting) = self.reserve_turn_start(id) else { return true };
        if inner.live(id).is_ok_and(|live| live.in_turn.load(Ordering::SeqCst)) {
            return true;
        }
        let Ok(rec) = inner.store.get_session(id) else { return false };
        tried.push(rec.profile.clone());
        let Some(candidate) = inner.config.read().unwrap().fallback_for(&rec.profile).filter(|p| !tried.contains(p)) else { return false };
        let to = match self.profile_within_budget(&candidate, &mut tried).await {
            Ok(to) => to,
            Err(error) => {
                inner.notice(id, error.to_string());
                return false;
            }
        };
        // Read off the runtime: if the session was closed or moved meanwhile, this fallback no longer applies
        if inner.store.get_session(id).map_or(true, |now| now.profile != rec.profile) || inner.live(id).is_err() {
            return true;
        }
        inner.notice(
            id,
            plyfold_i18n::tr!(
                "{} のキーが上限に達したので、{to} に切り替えて同じ指示を送り直します",
                "{}'s key hit its limit, so the session continues with {to} and sends the prompt again",
                "{} 的密钥已达到上限，因此切换到 {to} 并重新发送同一指令",
                "La clave de {} alcanzó su límite, por lo que la sesión continúa con {to} y vuelve a enviar la instrucción",
                "A chave de {} atingiu o limite, portanto a sessão continua com {to} e envia a instrução novamente",
                "La clé de {} a atteint sa limite ; la session continue donc avec {to} et renvoie l'instruction",
                "{0}의 키 사용 제한이 도달했으므로, 세션은 {to}로 계속 진행되며 다시 프롬프트가 표시됩니다.",
                "Ключ {0} достиг своего лимита, поэтому сессия продолжается с {to} и снова отправляется с просьбой о вводе команды.",
                rec.profile
            ),
        );
        let result = async {
            self.switch_to_fallback(&rec, &to).await?;
            self.start_checked_turn(id, text, attachments, tried, starting, false).await
        }
        .await;
        match result {
            Ok(()) => true,
            Err(e) => {
                inner.notice(
                    id,
                    plyfold_i18n::tr!(
                        "{to} に切り替えられませんでした: {e}",
                        "Could not continue with {to}: {e}",
                        "无法切换到 {to}：{e}",
                        "No se pudo continuar con {to}: {e}",
                        "Não foi possível continuar com {to}: {e}",
                        "Impossible de continuer avec {to} : {e}",
                        "{to}(으)로 계속 진행할 수 없습니다: {e}",
                        "Не удалось продолжить с профилем {to}: {e}"
                    ),
                );
                false
            }
        }
    }

    async fn switch_to_fallback(&self, rec: &SessionRecord, to: &str) -> Result<(), CoreError> {
        let id = &rec.id;
        let inner = &self.inner;
        let (from_dir, to_dir) = {
            let config = inner.config.read().unwrap();
            (config.data_dir_of(&rec.profile, &inner.state_dir), config.data_dir_of(to, &inner.state_dir))
        };
        self.close_session(id).await?;
        if let Some(acp) = &rec.acp_session_id {
            match (&from_dir, &to_dir) {
                (Some(from), Some(to_dir)) => {
                    copy_conversation(from, to_dir, acp)?;
                }
                (None, None) => {}
                // One side uses the usual config, which Plyfold does not write to
                _ => inner.notice_warn(
                    id,
                    plyfold_i18n::tr!(
                        "片方のプロファイルが通常の設定を使うため、会話のファイルを写せません。エージェントが会話を開けないときは、新しい会話で続けます",
                        "One of the profiles uses the usual config, so the conversation's files cannot be copied; if the agent cannot open the conversation, it continues in a new one",
                        "其中一个配置使用常规设置，因此无法复制对话文件；如果代理无法打开该对话，将在新对话中继续",
                        "Uno de los perfiles usa la configuración habitual, por lo que no se pueden copiar los archivos de la conversación; si el agente no puede abrir la conversación, continuará en una nueva",
                        "Um dos perfis usa a configuração habitual, portanto os arquivos da conversa não podem ser copiados; se o agente não conseguir abrir a conversa, ele continuará em uma nova",
                        "L'un des profils utilise la configuration habituelle, les fichiers de la conversation ne peuvent donc pas être copiés ; si l'agent ne peut pas ouvrir la conversation, il poursuit dans une nouvelle", "프로필 중 하나는 일반적인 설정을 사용하기 때문에, 대화 파일을 복사할 수 없습니다. 에이전트가 대화 파일을 열 수 없다면, 새로운 대화로 이동합니다.", "Один из профилей использует обычную конфигурацию, поэтому файлы, связанные с разговором, не могут быть скопированы. Если агент не может открыть файлы, связанные с разговором, процесс продолжается в новом профиле."
                    ),
                ),
            }
        }
        inner.store.set_profile(id, to)?;
        inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(id)? });
        if let Err(error) = self.reopen_session(id).await {
            inner.store.set_profile(id, &rec.profile)?;
            inner.emit(EngineEvent::WorkspaceChanged { session: inner.store.get_session(id)? });
            return Err(error);
        }
        Ok(())
    }

    /// After a limit with no fallback: send the prompt again with the same key when the limit lifts (the time the
    /// message gives, else a guess), unless that is turned off. Side sessions are not resumed
    fn schedule_resume(&self, id: &str, text: &str, attachments: &[Attachment], limit_text: &str) {
        let inner = &self.inner;
        if !inner.resume_after_limit.load(Ordering::SeqCst) || inner.store.get_session(id).map_or(true, |r| r.side_of.is_some()) {
            return;
        }
        let now = jiff::Zoned::now();
        let now_ms = now.timestamp().as_millisecond();
        let found = limits::reset_at(limit_text, &now);
        let at = match found {
            Some(ts) => ts.as_millisecond().max(now_ms) + RESUME_SLACK_MS,
            None if limit_text.to_lowercase().contains("minute") => now_ms + RESUME_SHORT_MS,
            None => now_ms + RESUME_GUESS_MS,
        };
        let token = inner.resume_seq.fetch_add(1, Ordering::SeqCst) + 1;
        {
            let mut map = inner.resumes.lock().unwrap();
            let entry = map.entry(id.to_string()).or_insert_with(|| PendingResume {
                text: text.to_string(),
                attachments: attachments.to_vec(),
                attempts: 0,
                at: None,
                token: 0,
            });
            entry.attempts += 1;
            if entry.attempts > MAX_RESUMES {
                map.remove(id);
                drop(map);
                inner.notice(
                    id,
                    plyfold_i18n::tr!(
                        "同じ指示が利用上限に {MAX_RESUMES} 回続けて当たったので、自動での再開をやめました",
                        "The same prompt hit a limit {MAX_RESUMES} times in a row, so it is no longer resumed by itself",
                        "同一指令连续 {MAX_RESUMES} 次遇到用量上限，已停止自动继续",
                        "La misma instrucción alcanzó un límite {MAX_RESUMES} veces seguidas, por lo que ya no se reanudará automáticamente",
                        "A mesma instrução atingiu um limite {MAX_RESUMES} vezes seguidas, portanto não será mais retomada automaticamente",
                        "La même instruction a atteint une limite {MAX_RESUMES} fois de suite ; elle ne sera donc plus reprise automatiquement", "동일한 프롬프트가 {MAX_RESUMES}번 연속으로 발생하므로, 이제 더 이상 자동으로 재시도되지 않습니다.", "Тот же запрос был использован в течение максимального количества раз: {MAX_RESUMES}. Поэтому его больше не нужно использовать в одном цикле."
                    ),
                );
                return;
            }
            entry.at = Some(at);
            entry.token = token;
        }
        let when = local_time(at);
        inner.notice_ok(
            id,
            if found.is_some() {
                plyfold_i18n::tr!(
                    "利用上限に達しました。{when} に上限が解けるので、同じキーで自動で再開します",
                    "Hit a usage limit. It lifts at {when}, when the session resumes with the same key",
                    "已达到用量上限。上限将于 {when} 解除，届时会用同一密钥自动继续",
                    "Se alcanzó un límite de uso. Se levantará a las {when}, momento en que la sesión se reanudará con la misma clave",
                    "Limite de uso atingido. Ele será liberado em {when}, quando a sessão será retomada com a mesma chave",
                    "Limite d'utilisation atteinte. Elle sera levée à {when}, moment auquel la session reprendra avec la même clé",
                    "사용 한도에 도달했습니다. {when}에 한도가 해제되면 같은 키로 세션을 재개합니다",
                    "Достигнут лимит использования. Он снимется в {when}, и сеанс продолжится с тем же ключом"
                )
            } else {
                plyfold_i18n::tr!(
                    "利用上限に達しました。解ける時刻がわからないので、{when} に同じキーで試します",
                    "Hit a usage limit. When it lifts is not known, so the session tries again with the same key at {when}",
                    "已达到用量上限。不知道何时解除，将于 {when} 用同一密钥重试",
                    "Se alcanzó un límite de uso. No se sabe cuándo se levantará, por lo que la sesión volverá a intentarlo con la misma clave a las {when}",
                    "Limite de uso atingido. Não se sabe quando será liberado, portanto a sessão tentará novamente com a mesma chave em {when}",
                    "Limite d'utilisation atteinte. L'heure de levée est inconnue ; la session réessaiera donc avec la même clé à {when}",
                    "사용 한도에 도달했습니다. 해제 시점을 알 수 없어 {when}에 같은 키로 다시 시도합니다",
                    "Достигнут лимит использования. Время сброса неизвестно. Сеанс повторит попытку с тем же ключом в {when}"
                )
            },
        );
        inner.emit(EngineEvent::ResumeScheduled { session_id: id.into(), at: Some(at) });
        let engine = self.clone();
        let id = id.to_string();
        tokio::spawn(async move {
            loop {
                let left = at - plyfold_store::now_ms();
                if left <= 0 {
                    break;
                }
                // Wake at least once a minute: a timer stands still while the machine sleeps, the clock does not
                tokio::time::sleep(Duration::from_millis(left.min(60_000) as u64)).await;
                if !engine.resume_waits(&id, token) {
                    return;
                }
            }
            engine.fire_resume(&id, token).await;
        });
    }

    fn resume_waits(&self, id: &str, token: u64) -> bool {
        self.inner.resumes.lock().unwrap().get(id).is_some_and(|e| e.token == token && e.at.is_some())
    }

    /// Send the waiting prompt again (reopening the session if it was stopped)
    async fn fire_resume(&self, id: &str, token: u64) {
        let inner = &self.inner;
        let (text, attachments) = {
            let mut map = inner.resumes.lock().unwrap();
            let Some(e) = map.get_mut(id).filter(|e| e.token == token && e.at.is_some()) else { return };
            e.at = None;
            (e.text.clone(), e.attachments.clone())
        };
        inner.emit(EngineEvent::ResumeScheduled { session_id: id.into(), at: None });
        let result: Result<(), CoreError> = async {
            let starting = self.reserve_turn_start(id)?;
            if !self.is_running(id) {
                self.reopen_session(id).await?;
            }
            if inner.live(id)?.in_turn.load(Ordering::SeqCst) {
                return Err(CoreError::Busy(id.into()));
            }
            inner.notice_ok(
                id,
                plyfold_i18n::tr!(
                    "利用上限が解けたので、再開します",
                    "The limit has lifted; resuming",
                    "上限已解除，正在继续",
                    "El límite se ha levantado; reanudando",
                    "O limite foi liberado; retomando",
                    "La limite a été levée ; reprise en cours",
                    "사용 한도가 해제되어 작업을 재개합니다",
                    "Лимит снят. Работа возобновляется"
                ),
            );
            let again = plyfold_i18n::tr!(
                "利用上限が解けたので、上限で止まった指示を続けてください。止まったときの指示:\n{text}",
                "The usage limit has lifted. Carry on with the instruction that stopped at the limit:\n{text}",
                "用量上限已解除。请继续执行因上限而停止的指令：\n{text}",
                "El límite de uso se ha levantado. Continúa con la instrucción que se detuvo por el límite:\n{text}",
                "O limite de uso foi liberado. Continue com a instrução que parou no limite:\n{text}",
                "La limite d'utilisation a été levée. Poursuivez l'instruction qui s'est arrêtée à cause de la limite :\n{text}",
                "사용 한도가 해제되었습니다. 한도에 도달해 중단한 지시를 이어서 진행하세요:\n{text}",
                "Лимит использования снят. Продолжите выполнение прерванной инструкции:\n{text}"
            );
            self.start_checked_turn(id, &again, &attachments, Vec::new(), starting, false).await
        }
        .await;
        if let Err(e) = result {
            inner.resumes.lock().unwrap().remove(id);
            inner.notice_err(
                id,
                plyfold_i18n::tr!(
                    "自動で再開できませんでした: {e}",
                    "Could not resume by itself: {e}",
                    "无法自动继续：{e}",
                    "No se pudo reanudar automáticamente: {e}",
                    "Não foi possível retomar automaticamente: {e}",
                    "Impossible de reprendre automatiquement : {e}",
                    "자체적으로 다시 시작할 수 없음: {e}",
                    "Не удалось возобновить самостоятельно: {e}"
                ),
            );
        }
    }

    /// Send a prompt waiting on a limit now. False when none is waiting
    pub async fn resume_now(&self, id: &str) -> bool {
        let token = self.inner.resumes.lock().unwrap().get(id).filter(|e| e.at.is_some()).map(|e| e.token);
        match token {
            Some(t) => {
                self.fire_resume(id, t).await;
                true
            }
            None => false,
        }
    }

    /// Drop a prompt waiting on a limit, at the user's request. False when none was waiting
    pub fn cancel_resume(&self, id: &str) -> bool {
        let dropped = self.drop_resume(id);
        if dropped {
            self.inner.notice(
                id,
                plyfold_i18n::tr!(
                    "自動の再開を取り消しました",
                    "The automatic resume was cancelled",
                    "已取消自动继续",
                    "Se canceló la reanudación automática",
                    "A retomada automática foi cancelada",
                    "La reprise automatique a été annulée",
                    "자동 재개가 취소되었습니다",
                    "Автоматическое возобновление отменено"
                ),
            );
        }
        dropped
    }

    fn drop_resume(&self, id: &str) -> bool {
        let waiting = self.inner.resumes.lock().unwrap().remove(id).is_some_and(|e| e.at.is_some());
        if waiting {
            self.inner.emit(EngineEvent::ResumeScheduled { session_id: id.into(), at: None });
        }
        waiting
    }

    /// Sessions whose prompt waits on a limit, and when it goes out (ms)
    pub fn scheduled_resumes(&self) -> Vec<(String, i64)> {
        self.inner.resumes.lock().unwrap().iter().filter_map(|(id, e)| e.at.map(|at| (id.clone(), at))).collect()
    }

    /// Settings → Sessions. Turning it off drops the prompts already waiting
    pub fn set_resume_after_limit(&self, on: bool) {
        self.inner.resume_after_limit.store(on, Ordering::SeqCst);
        if !on {
            let ids: Vec<String> = self.inner.resumes.lock().unwrap().keys().cloned().collect();
            for id in ids {
                self.drop_resume(&id);
            }
        }
    }

    /// Cancel. Pending permission requests are answered with "cancelled" (per the ACP spec)
    pub async fn cancel(&self, id: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        elicitation::cancel_forms(&self.inner, id, &live).await;
        let pending: Vec<(String, Pending)> = live.permissions.lock().unwrap().drain().collect();
        live.watchdog_changed.notify_one();
        for (pid, p) in pending {
            live.client.respond_permission(p.request_id, None).await?;
            self.inner.emit(EngineEvent::PermissionResolved { session_id: id.into(), permission_id: pid, subagent_id: p.subagent_id, option_id: None });
        }
        {
            let mut stage = live.prompt_stage.lock().unwrap();
            if *stage == 0 {
                // The prompt has not gone out: the turn ends as cancelled without sending it
                *stage = 2;
                return Ok(());
            }
        }
        live.client.cancel(&live.sid()).await?;
        Ok(())
    }

    /// Cancel a single child subagent's current work (requires `capabilities.cancel` on that child).
    pub async fn cancel_subagent(&self, id: &str, subagent_id: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let canonical = canonical_subagent_id(subagent_id);
        let wire_id = {
            let subs = live.subagents.lock().unwrap();
            match subs.get(canonical) {
                Some(entry) if entry.info.can_cancel => entry.wire_id.clone(),
                _ => return Err(CoreError::SubagentCancelUnsupported),
            }
        };
        let pending: Vec<(String, Pending)> = {
            let mut map = live.permissions.lock().unwrap();
            let ids: Vec<String> = map.iter().filter(|(_, p)| p.subagent_id.as_deref() == Some(canonical)).map(|(k, _)| k.clone()).collect();
            ids.into_iter().filter_map(|k| map.remove(&k).map(|p| (k, p))).collect()
        };
        live.watchdog_changed.notify_one();
        for (pid, p) in pending {
            live.client.respond_permission(p.request_id, None).await?;
            self.inner.emit(EngineEvent::PermissionResolved { session_id: id.into(), permission_id: pid, subagent_id: p.subagent_id, option_id: None });
        }
        live.client.cancel(&wire_id).await?;
        live.touch();
        elicitation::continue_if_ready(&self.inner, id, &live);
        Ok(())
    }

    /// An option_id of None is treated as a cancel
    pub async fn respond_permission(&self, id: &str, permission_id: &str, option_id: Option<&str>) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let pending = live.permissions.lock().unwrap().remove(permission_id).ok_or_else(|| CoreError::UnknownPermission(permission_id.into()))?;
        // The person answered: that counts as activity, and the watchdog wakes before the await, so a dropped call
        // cannot leave it asleep on a permission that is gone
        live.touch();
        live.watchdog_changed.notify_one();
        live.client.respond_permission(pending.request_id, option_id).await?;
        self.inner.emit(EngineEvent::PermissionResolved {
            session_id: id.into(),
            permission_id: permission_id.into(),
            subagent_id: pending.subagent_id,
            option_id: option_id.map(str::to_string),
        });
        elicitation::continue_if_ready(&self.inner, id, &live);
        Ok(())
    }

    /// Current session info (None if the agent is not running)
    pub fn session_info(&self, id: &str) -> Option<SessionInfo> {
        self.inner.live(id).ok().map(|l| l.info.lock().unwrap().clone())
    }

    /// Approval mode for a conversation or side chat (`Ask` by default).
    pub fn approval_mode(&self, id: &str) -> ApprovalMode {
        self.inner.approval_modes.lock().unwrap().get(id).copied().unwrap_or_default()
    }

    /// Switch between `Auto` (auto-allow safe operations) and `Ask` (confirm every operation).
    /// Switching back to `Auto` immediately allows waiting requests that `Auto` would have allowed.
    pub async fn set_approval_mode(&self, id: &str, mode: ApprovalMode) -> Result<(), CoreError> {
        let _ = self.inner.store.get_session(id)?;
        self.inner.approval_modes.lock().unwrap().insert(id.to_string(), mode);
        self.inner.emit(EngineEvent::ApprovalMode { session_id: id.into(), mode });
        if mode == ApprovalMode::Auto
            && let Ok(live) = self.inner.live(id)
        {
            let allowed: Vec<(String, Pending)> = {
                let mut pending = live.permissions.lock().unwrap();
                let ids: Vec<String> = pending.iter().filter(|(_, p)| p.auto_allow_once.is_some()).map(|(k, _)| k.clone()).collect();
                ids.into_iter().filter_map(|k| pending.remove(&k).map(|p| (k, p))).collect()
            };
            if !allowed.is_empty() {
                live.watchdog_changed.notify_one();
                for (pid, p) in &allowed {
                    live.client.respond_permission(p.request_id.clone(), p.auto_allow_once.as_deref()).await?;
                    self.inner.emit(EngineEvent::PermissionResolved {
                        session_id: id.into(),
                        permission_id: pid.clone(),
                        subagent_id: p.subagent_id.clone(),
                        option_id: p.auto_allow_once.clone(),
                    });
                }
                live.touch();
                self.inner.notice(
                    id,
                    plyfold_i18n::tr!(
                        "自動許可へ切り替えたので、確認待ちだった {} 件を許可しました",
                        "Allowed {} waiting permission request(s), since approval mode is now Auto",
                        "已切换为自动许可，因此允许了 {} 个等待中的权限请求",
                        "Se permitieron {} solicitud(es) de permiso en espera, ya que el modo de aprobación ahora es Auto",
                        "Permitida(s) {} solicitação(ões) de permissão pendente(s), pois o modo de aprovação agora é Auto",
                        "{} demande(s) d'autorisation en attente autorisée(s), le mode d'approbation étant désormais Auto",
                        "자동 승인 모드로 전환하여 대기 중인 권한 요청 {}개를 허용했습니다",
                        "Ожидающие запросы разрешений ({}) одобрены после включения автоматического режима",
                        allowed.len()
                    ),
                );
                elicitation::continue_if_ready(&self.inner, id, &live);
            }
        }
        Ok(())
    }

    /// Change a config option by ID.
    /// A side chat's or automatic reviewer's mode option stays as Plyfold set it (see set_by_category).
    pub async fn set_config_option(&self, id: &str, config_id: &str, value: &str) -> Result<(), CoreError> {
        let is_mode = self.inner.live(id)?.info.lock().unwrap().option(Category::Mode).is_some_and(|o| o.id == config_id);
        if is_mode && Policy::of(&self.inner.store.get_session(id)?).locks_mode() {
            return Err(CoreError::ModeLocked);
        }
        self.apply_config_option(id, config_id, value).await
    }

    async fn apply_config_option(&self, id: &str, config_id: &str, value: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let opts = live.client.set_config_option(&live.sid(), config_id, value).await?;
        {
            let mut info = live.info.lock().unwrap();
            info.set_config(&opts);
            let mut pending = live.pending_restore.lock().unwrap();
            if info.option(Category::Model).is_some() {
                pending.0 = None;
            }
            if info.option(Category::ThoughtLevel).is_some() {
                pending.1 = None;
            }
        }
        sync_session_config(&self.inner.store, id, &live);
        emit_info(&self.inner, id, &live);
        Ok(())
    }

    /// Change model / effort / mode without caring how each agent names them.
    /// For mode, fall back to the legacy session/set_mode when configOptions lacks it.
    /// Model and effort can also be updated while a session is stopped; they are persisted and applied on next reopen.
    /// A side chat or automatic reviewer keeps the read-only mode Plyfold chose for it.
    pub async fn set_by_category(&self, id: &str, category: Category, value: &str) -> Result<(), CoreError> {
        let rec = self.inner.store.get_session(id)?;
        if category == Category::Mode && Policy::of(&rec).locks_mode() {
            return Err(CoreError::ModeLocked);
        }
        if !self.is_running(id) {
            let val = Some(value).filter(|s| !s.is_empty());
            match category {
                Category::Model => {
                    self.inner.store.set_session_model(id, val)?;
                    return Ok(());
                }
                Category::ThoughtLevel => {
                    self.inner.store.set_session_effort(id, val)?;
                    return Ok(());
                }
                _ => return Err(CoreError::NotRunning(id.into())),
            }
        }
        self.set_category(id, category, value).await?;
        if category == Category::Mode {
            self.allow_pending_for_mode(id, value).await?;
        }
        Ok(())
    }

    /// After switching to a mode that would not have asked, answer the requests still waiting as that mode would:
    /// everything for bypass, file edits for accept-edits. The agent keeps asking for the request it already sent
    async fn allow_pending_for_mode(&self, id: &str, mode: &str) -> Result<(), CoreError> {
        let Some(covers) = mode_allows(mode) else { return Ok(()) };
        let live = self.inner.live(id)?;
        let allowed: Vec<(String, Pending)> = {
            let mut pending = live.permissions.lock().unwrap();
            let ids: Vec<String> = pending.iter().filter(|(_, p)| p.allow.is_some() && covers(p.kind.as_deref())).map(|(k, _)| k.clone()).collect();
            ids.into_iter().filter_map(|k| pending.remove(&k).map(|p| (k, p))).collect()
        };
        if allowed.is_empty() {
            return Ok(());
        }
        live.watchdog_changed.notify_one();
        for (pid, p) in &allowed {
            live.client.respond_permission(p.request_id.clone(), p.allow.as_deref()).await?;
            self.inner.emit(EngineEvent::PermissionResolved {
                session_id: id.into(),
                permission_id: pid.clone(),
                subagent_id: p.subagent_id.clone(),
                option_id: p.allow.clone(),
            });
        }
        live.touch();
        self.inner.notice(
            id,
            plyfold_i18n::tr!(
                "モードを切り替えたので、確認待ちだった {} 件を許可しました",
                "Allowed {} waiting permission request(s), since the new mode does not ask",
                "已切换模式，因此允许了 {} 个等待中的权限请求",
                "Se permitieron {} solicitud(es) de permiso en espera, ya que el nuevo modo no pregunta",
                "Permitida(s) {} solicitação(ões) de permissão pendente(s), pois o novo modo não pergunta",
                "{} demande(s) d'autorisation en attente autorisée(s), le nouveau mode ne demandant pas confirmation",
                "새로운 모드에서는 권한 요청을 요청하지 않으므로, 허용되는 {0} 권한 요청이 있습니다.",
                "Допустимо {0} запросов на получение разрешения, поскольку новый режим не требует этого.",
                allowed.len()
            ),
        );
        if live.in_turn.load(Ordering::SeqCst) && live.permissions.lock().unwrap().is_empty() {
            self.inner.set_status(id, SessionStatus::Working);
        }
        Ok(())
    }

    async fn set_category(&self, id: &str, category: Category, value: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        let config_id = live.info.lock().unwrap().option(category).map(|o| o.id.clone());
        match (config_id, category) {
            (Some(cid), _) => self.apply_config_option(id, &cid, value).await,
            (None, Category::Mode) => self.apply_mode(id, value).await,
            (None, c) => Err(CoreError::NoSuchOption(c)),
        }
    }

    /// The legacy session/set_mode. Locked for side chats and automatic reviewers, like set_by_category.
    pub async fn set_mode(&self, id: &str, mode_id: &str) -> Result<(), CoreError> {
        if Policy::of(&self.inner.store.get_session(id)?).locks_mode() {
            return Err(CoreError::ModeLocked);
        }
        self.apply_mode(id, mode_id).await
    }

    async fn apply_mode(&self, id: &str, mode_id: &str) -> Result<(), CoreError> {
        let live = self.inner.live(id)?;
        live.client.set_mode(&live.sid(), mode_id).await?;
        live.info.lock().unwrap().current_mode = Some(mode_id.to_string());
        emit_info(&self.inner, id, &live);
        Ok(())
    }

    /// Stop the agent (the record and worktree are kept)
    pub async fn close_session(&self, id: &str) -> Result<(), CoreError> {
        // A stopped session does not start again by itself
        self.drop_resume(id);
        let live = self.inner.live.lock().unwrap().remove(id);
        if let Some(live) = live {
            stop_agent(&self.inner, id, &live).await;
        }
        self.inner.set_status(id, SessionStatus::Closed);
        Ok(())
    }

    /// Whether an agent's message to a session it chose itself waits for the person to allow it (true) or goes at once
    pub fn set_ask_session_messages(&self, ask: bool) {
        self.inner.ask_session_messages.store(ask, Ordering::SeqCst);
    }

    /// Suspend sessions left idle this long, freeing their agents (None: never). See suspend_idle_sessions
    pub fn set_suspend_after(&self, after: Option<Duration>) {
        self.inner.suspend_after_ms.store(after.map_or(0, |d| d.as_millis() as u64), Ordering::SeqCst);
    }

    /// Every half minute, stop the agent of each session idle for longer than set_suspend_after allows. The
    /// session shows as idle (Suspended) and its next prompt reopens it with session/load. Runs until the runtime ends
    pub async fn suspend_idle_sessions(self) {
        loop {
            tokio::time::sleep(SUSPEND_SWEEP).await;
            self.suspend_idle_now();
        }
    }

    /// Every few hours, let SQLite refresh the statistics its query planner uses. Runs until the runtime ends
    pub async fn optimize_store(self) {
        loop {
            tokio::time::sleep(OPTIMIZE_EVERY).await;
            let engine = self.clone();
            if let Ok(Err(e)) = tokio::task::spawn_blocking(move || engine.inner.store.optimize()).await {
                tracing::warn!("PRAGMA optimize: {e}");
            }
        }
    }

    /// One sweep of suspend_idle_sessions; returns the sessions it began to suspend
    pub fn suspend_idle_now(&self) -> Vec<String> {
        let after = Duration::from_millis(self.inner.suspend_after_ms.load(Ordering::SeqCst));
        if after.is_zero() {
            return Vec::new();
        }
        let live: Vec<(String, Arc<Live>)> = self.inner.live.lock().unwrap().iter().map(|(id, l)| (id.clone(), l.clone())).collect();
        let mut out = Vec::new();
        for (id, live) in live {
            if self.suspendable(&id, &live, after) {
                let engine = self.clone();
                out.push(id.clone());
                tokio::spawn(async move { engine.suspend(&id, &live).await });
            }
        }
        out
    }

    /// Nothing would be lost by stopping the agent now: no turn, question or background work, and session/load
    /// can bring the conversation back
    fn suspendable(&self, id: &str, live: &Live, after: Duration) -> bool {
        let inner = &self.inner;
        if live.in_turn.load(Ordering::SeqCst) || live.closing.load(Ordering::SeqCst) || live.stalled.load(Ordering::SeqCst) {
            return false;
        }
        if live.last_activity.lock().unwrap().elapsed() < after || !live.client.supports_load_session() {
            return false;
        }
        if !live.permissions.lock().unwrap().is_empty() || !live.forms.lock().unwrap().is_empty() || !live.tasks.lock().unwrap().is_empty() {
            return false;
        }
        let subagent_busy = |e: &SubagentEntry| {
            !e.active_tasks.is_empty() || matches!(e.info.state, SubagentState::Running | SubagentState::Waiting | SubagentState::RequiresAction)
        };
        if live.subagents.lock().unwrap().values().any(subagent_busy) {
            return false;
        }
        if inner.resumes.lock().unwrap().contains_key(id) || inner.starting_turns.lock().unwrap().contains(id) {
            return false;
        }
        let Ok(rec) = inner.store.get_session(id) else { return false };
        if rec.status != SessionStatus::Idle || rec.acp_session_id.is_none() {
            return false;
        }
        // Sessions it delegated to and Superweave runs it started report back to it (indexed lookups: this runs every
        // half minute for each idle session)
        let Ok(child_busy) = inner.store.has_busy_delegate(id) else { return false };
        let workflow_busy = inner.store.has_unfinished_workflow(id).unwrap_or(true);
        !child_busy && !workflow_busy
    }

    /// Stop the agent of an idle session, leaving it Suspended. Nothing starts on it meanwhile
    async fn suspend(&self, id: &str, live: &Arc<Live>) {
        let Ok(_turn) = self.reserve_turn_start(id) else { return };
        {
            let mut map = self.inner.live.lock().unwrap();
            // Still the same agent, and still not in a turn
            if !map.get(id).is_some_and(|current| Arc::ptr_eq(current, live)) || live.in_turn.load(Ordering::SeqCst) {
                return;
            }
            map.remove(id);
        }
        stop_agent(&self.inner, id, live).await;
        self.inner.set_status(id, SessionStatus::Suspended);
    }

    /// Reopen a suspended session before something needs its agent
    async fn wake(&self, id: &str) -> Result<(), CoreError> {
        if !self.is_running(id) && self.inner.store.get_session(id)?.status == SessionStatus::Suspended {
            self.reopen_session(id).await?;
        }
        Ok(())
    }

    /// Move to the trash: the agent stops and the session leaves the list, but its record, conversation and worktree
    /// stay, so restore_session puts it back as it was
    pub async fn trash_session(&self, id: &str) -> Result<SessionRecord, CoreError> {
        for side in self.inner.store.list_sessions()?.into_iter().filter(|s| s.side_of.as_deref() == Some(id)) {
            if side.review && !side.chat {
                self.close_side_chat(&side.id).await?;
            } else {
                self.close_session(&side.id).await?;
            }
        }
        self.close_session(id).await?;
        self.inner.store.set_trashed(id, Some(plyfold_store::now_ms()))?;
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    /// Tie sessions started from one prompt into a comparison (None takes a session out of it)
    pub fn set_run_group(&self, id: &str, group: Option<&str>) -> Result<SessionRecord, CoreError> {
        self.inner.store.set_run_group(id, group)?;
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    /// Pin a session to the sidebar's top (`pinned` true) or unpin it, and set its place in the manual order
    pub fn arrange_session(&self, id: &str, pinned: bool, sort_rank: Option<f64>) -> Result<SessionRecord, CoreError> {
        let current = self.inner.store.get_session(id)?;
        // Keep the time of an existing pin, so the order between pins that share no rank stays what it was
        let pinned_at = pinned.then(|| current.pinned_at.unwrap_or_else(plyfold_store::now_ms));
        self.inner.store.set_arrangement(id, pinned_at, sort_rank)?;
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    /// Take a session out of the trash (it stays stopped until it is opened)
    pub fn restore_session(&self, id: &str) -> Result<SessionRecord, CoreError> {
        self.inner.store.set_trashed(id, None)?;
        let rec = self.inner.store.get_session(id)?;
        self.inner.emit(EngineEvent::WorkspaceChanged { session: rec.clone() });
        Ok(rec)
    }

    /// Delete every session in the trash for good (with `remove_worktree`, their worktrees and branches too).
    /// Returns the ids deleted
    pub async fn empty_trash(&self, remove_worktree: bool) -> Result<Vec<String>, CoreError> {
        let trashed: Vec<String> = self.inner.store.list_sessions()?.into_iter().filter(|s| s.trashed_at.is_some()).map(|s| s.id).collect();
        for id in &trashed {
            self.delete_session(id, remove_worktree).await?;
        }
        Ok(trashed)
    }

    /// Delete the session and its record. With `remove_worktree`, also delete the worktree and branch (work is lost),
    /// unless another session still uses that worktree: then only the record goes, and the others are told it was kept
    pub async fn delete_session(&self, id: &str, remove_worktree: bool) -> Result<(), CoreError> {
        let rec = self.inner.store.get_session(id)?;
        for side in self.inner.store.list_sessions()?.into_iter().filter(|s| s.side_of.as_deref() == Some(id)) {
            self.close_side_chat(&side.id).await?;
        }
        self.close_session(id).await?;
        if remove_worktree && let Some(wt) = worktree_of(&rec) {
            let others = rec.worktree_path.as_deref().map(|path| sessions_sharing_worktree(&self.inner, id, path)).transpose()?.unwrap_or_default();
            if others.is_empty() {
                // git worktree remove, branch deletion and the folder walk: off the async workers
                let engine = self.clone();
                tokio::task::spawn_blocking(move || engine.inner.worktrees.remove(&wt, true)).await.map_err(std::io::Error::other)??;
            } else {
                let note = plyfold_i18n::tr!(
                    "同じ worktree のセッションを消しました。このセッションが使っているので、worktree とブランチは保持しています",
                    "A session that shared this worktree was deleted. The worktree and branch were kept, because this session still uses them",
                    "已删除一个共用此 worktree 的会话。此会话仍在使用，因此保留了 worktree 和分支",
                    "Se eliminó una sesión que compartía este worktree. El worktree y la rama se conservaron porque esta sesión aún los usa",
                    "Uma sessão que compartilhava este worktree foi excluída. O worktree e a branch foram mantidos porque esta sessão ainda os usa",
                    "Une session qui partageait ce worktree a été supprimée. Le worktree et la branche ont été conservés car cette session les utilise encore",
                    "이 worktree를 공유했던 세션이 삭제되었습니다. worktree와 branch은 그대로 유지되었습니다. 왜냐하면 이 세션은 여전히 이를 사용하고 있기 때문입니다.",
                    "Сессия, на которой использовался этот worktree, была удалена. Однако worktree и ветка сохранились, так как эта сессия до сих пор использует их."
                );
                for other in &others {
                    self.inner.notice(other, note.clone());
                }
            }
        }
        // The trees kept for its per-turn changes
        if let Some(dir) = rec.repo_path.as_deref().or(rec.worktree_path.as_deref()).filter(|_| !rec.chat) {
            let dir = PathBuf::from(dir);
            let id = id.to_string();
            let _ = tokio::task::spawn_blocking(move || plyfold_worktree::turns::forget(&dir, &id)).await;
        }
        // A conversation's folder is Plyfold's own; it goes with the session
        if rec.chat {
            let dir = self.chat_dir(id);
            let _ = tokio::task::spawn_blocking(move || std::fs::remove_dir_all(dir)).await;
        }
        self.forget_session(id);
        self.inner.store.delete_session(id)?;
        Ok(())
    }

    /// Drop what the engine keeps in memory for a session that is being deleted (its agent is already stopped)
    fn forget_session(&self, id: &str) {
        let inner = &self.inner;
        inner.approval_modes.lock().unwrap().remove(id);
        inner.reviews.lock().unwrap().remove(id);
        inner.tool_tallies.lock().unwrap().remove(id);
        inner.answers.lock().unwrap().remove(id);
        inner.workflow_access.lock().unwrap().remove(id);
        inner.hook_prompts.lock().unwrap().remove(id);
        if let Some(mailbox) = inner.mailbox.read().unwrap().as_ref() {
            mailbox.forget(id, None);
        }
    }

    /// Worktree diff (from the commit it was created at to the current working tree)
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

    fn diff_worktree(&self, id: &str) -> Result<Worktree, CoreError> {
        let rec = self.reconcile_workspace(id)?;
        // A conversation and a side chat have no repository: their folder is not one, and git would walk up from it to
        // whatever repository contains it
        if rec.chat || rec.side_of.is_some() {
            return Err(CoreError::NoWorkspace(id.into()));
        }
        Ok(match worktree_of(&rec) {
            Some(wt) => wt,
            None => {
                let dir = PathBuf::from(rec.repo_path.as_deref().ok_or_else(|| CoreError::NoWorkspace(id.into()))?);
                let head = plyfold_worktree::head(&dir).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
                Worktree { repo: dir.clone(), path: dir, branch: String::new(), base: head }
            }
        })
    }

    /// The session's record, after checking that its worktree still exists. One removed outside Plyfold (by hand, or by
    /// an agent running `git worktree remove`) would leave every Git action failing on a missing folder; the session
    /// then continues in the original repository, as after a cleanup, and the UI is told
    fn reconcile_workspace(&self, id: &str) -> Result<SessionRecord, CoreError> {
        let rec = self.inner.store.get_session(id)?;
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
                "worktree {wt} のフォルダがありませんが、git にはまだ登録されています。元のリポジトリで続けるなら、リポジトリで git worktree prune を実行してから開き直してください",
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
                "worktree {wt} が見つからないので、元のリポジトリで続けます",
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

    fn idle_worktree(&self, id: &str) -> Result<Worktree, CoreError> {
        let rec = self.inner.store.get_session(id)?;
        if matches!(rec.status, SessionStatus::Working | SessionStatus::AwaitingPermission | SessionStatus::Stalled | SessionStatus::Starting) {
            return Err(CoreError::Busy(id.into()));
        }
        worktree_of(&rec).ok_or_else(|| CoreError::NoWorkspace(id.into()))
    }

    fn comparison_worktree(&self, id: &str) -> Result<(SessionRecord, Worktree), CoreError> {
        let record = self.inner.store.get_session(id)?;
        if record.run_group.is_none() || record.side_of.is_some() || record.trashed_at.is_some() {
            return Err(CoreError::NoWorkspace(id.into()));
        }
        Ok((record, self.idle_worktree(id)?))
    }

    pub fn comparison_selection(&self, id: &str) -> Result<plyfold_worktree::combine::Selection, CoreError> {
        let _starting = self.reserve_turn_start(id)?;
        let (_, worktree) = self.comparison_worktree(id)?;
        Ok(plyfold_worktree::combine::selection(&worktree)?)
    }

    /// Two candidates of the same comparison, checked as combine needs them: same comparison, same start, different folders
    fn combine_pair(&self, base_id: &str, source_id: &str) -> Result<(SessionRecord, Worktree, Worktree), CoreError> {
        let (base, base_wt) = self.comparison_worktree(base_id)?;
        let (source, source_wt) = self.comparison_worktree(source_id)?;
        if base.run_group != source.run_group || base_wt.repo != source_wt.repo || base_wt.base != source_wt.base || base_wt.path == source_wt.path {
            return Err(plyfold_worktree::WorktreeError::Op(plyfold_i18n::tr!(
                "同じ比較内から、同じコミットを起点にした別々の候補を選んでください",
                "Choose different candidates in the same comparison that started from the same commit",
                "请选择同一比较中从同一提交开始的不同候选",
                "Elige distintos candidatos de la misma comparación que hayan partido del mismo commit",
                "Escolha candidatos diferentes na mesma comparação que começaram a partir do mesmo commit",
                "Choisissez des candidats différents d'une même comparaison ayant démarré à partir du même commit",
                "동일한 커밋에서 시작된 동일한 비교에서 다른 후보를 선택합니다.",
                "Выберите разные кандидаты в рамках одного сравнения, которое началось с одного и того же коммита."
            ))
            .into());
        }
        Ok((base, base_wt, source_wt))
    }

    /// What the source candidate changed, file by file and hunk by hunk, against the base candidate
    pub fn compare_candidates(&self, base_id: &str, source_id: &str) -> Result<plyfold_worktree::combine::Comparison, CoreError> {
        let _base_starting = self.reserve_turn_start(base_id)?;
        let _source_starting = self.reserve_turn_start(source_id)?;
        let (_, base_wt, source_wt) = self.combine_pair(base_id, source_id)?;
        Ok(plyfold_worktree::combine::compare(&base_wt, &source_wt)?)
    }

    /// Whether each picked file applies on top of the base candidate, without changing either candidate
    pub fn preview_combine(
        &self,
        base_id: &str,
        source_id: &str,
        source_tree: &str,
        picks: &[plyfold_worktree::combine::Pick],
    ) -> Result<Vec<plyfold_worktree::combine::Outcome>, CoreError> {
        let _base_starting = self.reserve_turn_start(base_id)?;
        let _source_starting = self.reserve_turn_start(source_id)?;
        let (_, base_wt, source_wt) = self.combine_pair(base_id, source_id)?;
        Ok(plyfold_worktree::combine::preview(&base_wt, &source_wt, source_tree, picks)?)
    }

    pub fn comparison_revision(&self, id: &str) -> Result<String, CoreError> {
        let (_, wt) = self.comparison_worktree(id)?;
        let revision = plyfold_worktree::candidate_revision(&wt)?;
        self.comparison_worktree(id)?;
        Ok(revision)
    }

    /// Create a new comparison candidate from selected files, leaving both source candidates intact.
    pub fn combine_comparison(&self, base_id: &str, source_id: &str, source_tree: &str, paths: &[String]) -> Result<SessionRecord, CoreError> {
        let picks: Vec<plyfold_worktree::combine::Pick> =
            paths.iter().map(|path| plyfold_worktree::combine::Pick { path: path.clone(), hunks: None }).collect();
        self.combine_picks(base_id, source_id, source_tree, &picks)
    }

    /// Create a new comparison candidate from selected files and hunks, leaving both source candidates intact.
    pub fn combine_picks(
        &self,
        base_id: &str,
        source_id: &str,
        source_tree: &str,
        picks: &[plyfold_worktree::combine::Pick],
    ) -> Result<SessionRecord, CoreError> {
        let _base_starting = self.reserve_turn_start(base_id)?;
        let _source_starting = self.reserve_turn_start(source_id)?;
        let (base, base_wt, source_wt) = self.combine_pair(base_id, source_id)?;
        let inner = &self.inner;
        let rec = inner.store.create_session(NewSession {
            title: plyfold_i18n::tr!(
                "組み合わせた候補",
                "Combined candidate",
                "组合候选",
                "Candidato combinado",
                "Candidato combinado",
                "Candidat combiné",
                "혼합 후보",
                "Совместимый кандидат"
            ),
            profile: base.profile,
            agent: base.agent,
            ..Default::default()
        })?;
        let wt = match inner.worktrees.create(&base_wt.repo, &rec.id, Some(&base_wt.base)) {
            Ok(wt) => wt,
            Err(error) => {
                inner.store.delete_session(&rec.id)?;
                return Err(error.into());
            }
        };
        let prepare = || -> Result<SessionRecord, CoreError> {
            plyfold_worktree::combine::apply_picks(&base_wt, &source_wt, source_tree, picks, &wt)?;
            inner.store.set_workspace(&rec.id, Some(&wt.repo.display().to_string()), Some(&wt.path.display().to_string()), Some(&wt.branch), Some(&wt.base))?;
            inner.store.set_run_group(&rec.id, base.run_group.as_deref())?;
            inner.store.set_status(&rec.id, SessionStatus::Closed)?;
            Ok(inner.store.get_session(&rec.id)?)
        };
        match prepare() {
            Ok(record) => {
                inner.emit(EngineEvent::SessionCreated { session: record.clone() });
                Ok(record)
            }
            Err(error) => {
                inner.store.delete_session(&rec.id)?;
                if let Err(cleanup) = inner.worktrees.remove(&wt, true) {
                    let path = wt.path.display();
                    return Err(plyfold_worktree::WorktreeError::Op(plyfold_i18n::tr!(
                        "{error}\n一時 worktree {path} を削除できませんでした: {cleanup}",
                        "{error}\nCould not remove the temporary worktree {path}: {cleanup}",
                        "{error}\n无法移除临时 worktree {path}：{cleanup}",
                        "{error}\nNo se pudo eliminar el worktree temporal {path}: {cleanup}",
                        "{error}\nNão foi possível remover o worktree temporário {path}: {cleanup}",
                        "{error}\nImpossible de supprimer le worktree temporaire {path} : {cleanup}",
                        "{error}\n임시 worktree {path}을 삭제할 수 없습니다: {cleanup}",
                        "{error}\nНе удалось удалить временный worktree {path}: {cleanup}"
                    ))
                    .into());
                }
                Err(error)
            }
        }
    }

    /// The session's working directory, verifying a managed worktree before running Git in it.
    fn git_workspace(&self, id: &str) -> Result<(SessionRecord, PathBuf), CoreError> {
        let rec = self.reconcile_workspace(id)?;
        // As with diff: a conversation's folder is not a repository, and git would find the one around it
        if rec.chat || rec.side_of.is_some() {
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
            // Only the target is wanted: one symbolic-ref, not a full status walk
            Some(wt) => plyfold_worktree::ops::target(&wt),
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

    pub fn candidate_diff(&self, id: &str) -> Result<Diff, CoreError> {
        let record = self.reconcile_workspace(id)?;
        let wt = worktree_of(&record).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        Ok(plyfold_worktree::candidate_diff(&wt)?)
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
                Ok(plyfold_worktree::turns::changes(&dir, &before, &after, true, options)?)
            }
        }
    }

    pub fn branch_diff(&self, id: &str, target: &str) -> Result<Diff, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::branch_diff(&dir, target)?)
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
        let base = plyfold_worktree::remote::remote_default(dir);
        Ok(plyfold_worktree::remote::info(dir, base.as_deref())?)
    }

    pub fn git_fetch(&self, id: &str) -> Result<(), CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::remote::fetch(&dir)?)
    }

    pub fn git_push(&self, id: &str) -> Result<String, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        let upstream = plyfold_worktree::remote::push(&dir)?;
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
        Ok(upstream)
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

    pub fn pull_request(&self, id: &str) -> Result<Option<plyfold_worktree::remote::PullRequest>, CoreError> {
        let (_, dir) = self.git_workspace(id)?;
        Ok(plyfold_worktree::remote::pull_request(&dir)?)
    }

    pub fn worktree_status(&self, id: &str) -> Result<plyfold_worktree::WtStatus, CoreError> {
        let rec = self.reconcile_workspace(id)?;
        let wt = worktree_of(&rec).ok_or_else(|| CoreError::NoWorkspace(id.into()))?;
        Ok(plyfold_worktree::ops::status(&wt)?)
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

    /// Merge into the branch currently checked out in the original repository
    pub fn merge(&self, id: &str) -> Result<String, CoreError> {
        let wt = self.idle_worktree(id)?;
        let target = plyfold_worktree::ops::merge(&wt)?;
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

    /// Push the branch and open a PR, titled after the session. Returns its URL
    pub fn create_pr(&self, id: &str) -> Result<String, CoreError> {
        self.create_pr_with(id, None, None)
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
        self.inner.notice_at(
            NoticeLevel::PullRequest,
            id,
            plyfold_i18n::tr!(
                "PR を作りました: {url}",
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
                    "別のセッションが同じ worktree を使っているので、worktree とブランチは保持しました",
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
        self.inner.worktrees.remove(&wt, true)?;
        self.inner.store.set_workspace(id, rec.repo_path.as_deref(), None, None, None)?;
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

    /// Change the no-response timeout, including for turns already in progress.
    pub fn set_stall_after(&self, d: Duration) {
        self.inner.stall_after_ms.store(d.as_millis() as u64, Ordering::SeqCst);
        for live in self.inner.live.lock().unwrap().values() {
            live.watchdog_changed.notify_one();
        }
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

/// True when a running session already uses this directory
/// Ports handed to sessions, clear of the usual defaults (3000, 5173, 8000, 8080)
const PORTS: std::ops::RangeInclusive<u16> = 3101..=3999;

/// The session's port: the one it was given, or a new one no other session has and nothing listens on. None for
/// conversations and side chats, which run no dev servers
fn session_port(inner: &Inner, id: &str) -> Result<Option<u16>, CoreError> {
    let rec = inner.store.get_session(id)?;
    if rec.chat || rec.side_of.is_some() {
        return Ok(None);
    }
    if let Some(p) = rec.port {
        return Ok(Some(p));
    }
    let taken: HashSet<u16> = inner.store.list_sessions()?.into_iter().filter_map(|s| s.port).collect();
    let span = (*PORTS.end() - *PORTS.start() + 1) as usize;
    // Start from a spot the id picks, so sessions made together do not all probe the same ports
    let start = id.bytes().fold(0usize, |h, b| h.wrapping_mul(31).wrapping_add(b as usize)) % span;
    let free =
        (0..span).map(|i| *PORTS.start() + ((start + i) % span) as u16).find(|p| !taken.contains(p) && std::net::TcpListener::bind(("127.0.0.1", *p)).is_ok());
    if let Some(p) = free {
        inner.store.set_port(id, p)?;
    }
    Ok(free)
}

/// The option that allows a request this once. Never the one that allows it from now on: an answer Plyfold gives on
/// the user's behalf must not outlast the request
fn allow_once(v: &Value) -> Option<String> {
    v["options"].as_array()?.iter().find(|o| o["kind"] == "allow_once")?["optionId"].as_str().map(str::to_string)
}

/// Tools an everyday chat may use whatever kind they are labelled with (Claude Code's names): loading a skill, the
/// task list, and helper agents, whose own tool calls come back through this same policy
const CHAT_TOOLS: [&str; 3] = ["Skill", "TodoWrite", "Task"];

/// The tool's own name, where the agent gives it (Claude Code: toolCall.name, or _meta.claudeCode.toolName)
fn tool_name(v: &Value) -> Option<&str> {
    let call = &v["toolCall"];
    call["name"].as_str().or_else(|| call["_meta"]["claudeCode"]["toolName"].as_str())
}

/// What a tool call was announced as
#[derive(Clone, Default)]
struct Announced {
    kind: Option<String>,
    name: Option<String>,
}

/// Keep what a tool call was announced as (kind, tool name), for its permission request
fn remember_tool_call(live: &Live, update: &Value) {
    if !matches!(update["sessionUpdate"].as_str(), Some("tool_call" | "tool_call_update")) {
        return;
    }
    let Some(id) = update["toolCallId"].as_str() else { return };
    let kind = update["kind"].as_str().map(str::to_owned);
    let name = update["_meta"]["claudeCode"]["toolName"].as_str().or_else(|| update["name"].as_str()).map(str::to_owned);
    if kind.is_none() && name.is_none() {
        return;
    }
    let mut calls = live.tool_calls.lock().unwrap();
    // A long session announces thousands; the requests that need them come right after their own
    if calls.len() >= 512 && !calls.contains_key(id) {
        calls.clear();
    }
    let entry = calls.entry(id.to_owned()).or_default();
    if kind.is_some() {
        entry.kind = kind;
    }
    if name.is_some() {
        entry.name = name;
    }
}

/// Fill a permission request's tool kind and name from its tool call's announcement when the request leaves them out
fn complete_tool_call(live: &Live, v: &mut Value) {
    let Some(id) = v["toolCall"]["toolCallId"].as_str().map(str::to_owned) else { return };
    let Some(Announced { kind, name }) = live.tool_calls.lock().unwrap().get(&id).cloned() else { return };
    let call = &mut v["toolCall"];
    if call["kind"].is_null()
        && let Some(kind) = kind
    {
        call["kind"] = Value::String(kind);
    }
    if call["name"].is_null()
        && call["_meta"]["claudeCode"]["toolName"].is_null()
        && let Some(name) = name
    {
        call["name"] = Value::String(name);
    }
}

/// Interpret command-shaped requests as execution before considering the adapter's kind label.
fn effective_kind(v: &Value) -> Option<&str> {
    let raw = &v["toolCall"]["rawInput"];
    let command_field = raw.as_object().is_some_and(|fields| {
        fields.iter().any(|(key, value)| {
            !value.is_null()
                && ["command", "cmd", "commandline", "command_line", "cmdline", "cmd_line", "argv", "shellcommand", "shell_command", "script"]
                    .iter()
                    .any(|known| key.eq_ignore_ascii_case(known))
        })
    });
    let shell_tool = tool_name(v).is_some_and(|name| {
        ["bash", "shell", "terminal", "powershell", "exec_command", "run_command", "run_shell_command"].iter().any(|known| name.eq_ignore_ascii_case(known))
    });
    if command_field || shell_tool { Some("execute") } else { v["toolCall"]["kind"].as_str() }
}

/// The paths a request is about (toolCall.locations)
fn locations(v: &Value) -> Vec<PathBuf> {
    v["toolCall"]["locations"].as_array().map(|a| a.iter().filter_map(|l| l["path"].as_str()).map(PathBuf::from).collect()).unwrap_or_default()
}

/// A path with `.` and `..` resolved, through links where it exists
fn resolved(p: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(p) {
        return c;
    }
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other),
        }
    }
    // An existing parent may itself be a link
    match (out.parent().and_then(|d| std::fs::canonicalize(d).ok()), out.file_name()) {
        (Some(d), Some(f)) => d.join(f),
        _ => out,
    }
}

/// Whether there are paths and each is inside one of the roots
fn inside(paths: &[PathBuf], roots: &[PathBuf]) -> bool {
    let roots: Vec<PathBuf> = roots.iter().map(|r| resolved(r)).collect();
    !paths.is_empty() && paths.iter().all(|p| p.is_absolute() && roots.iter().any(|r| resolved(p).starts_with(r)))
}

fn self_chat_dir(inner: &Inner, id: &str) -> PathBuf {
    inner.data_dir.join("chats").join(id)
}

/// Where session artifact workspaces live. Open Artifact refuses artifact roots inside its own home, so this sits beside it.
pub fn artifact_workspaces_root(data_dir: &Path) -> PathBuf {
    data_dir.join("open-artifact-workspaces")
}

/// Where earlier versions kept them, inside Open Artifact's home. Existing artifacts still point here.
pub fn legacy_artifact_workspaces_root(data_dir: &Path) -> PathBuf {
    data_dir.join("open-artifact").join("workspaces")
}

/// A session's artifact workspace: the current one, or the old location when it still holds something (it is moved at
/// startup, and stays only if that could not be done). An empty old folder is not used, since Open Artifact refuses to
/// create artifacts inside its home.
pub fn artifact_workspace(data_dir: &Path, id: &str) -> PathBuf {
    let legacy = legacy_artifact_workspaces_root(data_dir).join(id);
    let in_use = std::fs::read_dir(&legacy).is_ok_and(|mut entries| entries.next().is_some());
    if in_use { legacy } else { artifact_workspaces_root(data_dir).join(id) }
}

fn self_artifact_dir(inner: &Inner, id: &str) -> PathBuf {
    artifact_workspace(&inner.data_dir, id)
}

/// Whether a permission request invokes Plyfold's bundled Open Artifact MCP server.
fn is_artifact_tool(v: &Value) -> bool {
    if effective_kind(v) == Some("execute") {
        return false;
    }
    let matches = |raw: &str| {
        let s = raw.trim();
        if matches!(s, "Artifact" | "ArtifactData" | "ArtifactComments") {
            return true;
        }
        let lower = s.to_ascii_lowercase();
        const PREFIXES: [&str; 8] = [
            "mcp__open-artifact__",
            "mcp__open_artifact__",
            "open-artifact__",
            "open_artifact__",
            "open-artifact/",
            "open_artifact/",
            "open-artifact:",
            "open_artifact:",
        ];
        PREFIXES.iter().any(|p| {
            lower
                .strip_prefix(p)
                .map(str::trim)
                .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.')))
        })
    };
    tool_name(v).is_some_and(matches) || (tool_name(v).is_none() && v["toolCall"]["title"].as_str().is_some_and(matches))
}

/// Plyfold's own session-message tools (send_message, list_sessions). Plyfold decides about a message itself (the
/// person's @, a reply grant, or its own confirmation card), so the agent's permission prompt would only ask twice
fn is_mailbox_message_tool(v: &Value) -> bool {
    if effective_kind(v) == Some("execute") {
        return false;
    }
    let matches = |raw: &str| {
        let lower = raw.trim().to_ascii_lowercase();
        let rest = lower.strip_prefix("mcp__").unwrap_or(&lower);
        ["plyfold-mailbox", "plyfold_mailbox"].iter().any(|server| {
            ["__", "/", ":", "."].iter().any(|sep| {
                rest.strip_prefix(server).and_then(|r| r.strip_prefix(sep)).is_some_and(|tool| matches!(tool.trim(), "send_message" | "list_sessions"))
            })
        })
    };
    tool_name(v).is_some_and(matches) || (tool_name(v).is_none() && v["toolCall"]["title"].as_str().is_some_and(matches))
}

/// Agents sometimes send the target only in the read tool's input, omitting toolCall.locations.
fn read_locations(v: &Value, cwd: &Path) -> Option<Vec<PathBuf>> {
    let paths = locations(v);
    if !paths.is_empty() {
        return Some(paths);
    }
    let input = &v["toolCall"]["rawInput"];
    ["file_path", "filePath", "path"]
        .iter()
        .filter_map(|key| input[*key].as_str())
        .map(|raw| {
            let path = Path::new(raw);
            let relative = !path.has_root() && !matches!(path.components().next(), Some(std::path::Component::Prefix(_)));
            (!raw.is_empty() && !raw.starts_with('~') && (path.is_absolute() || relative)).then(|| cwd.join(path))
        })
        .collect()
}

/// The files an edit, delete or move is about. Like a read, Claude Code may name the file only in its input
/// (`rawInput.file_path`) and leave `locations` empty; without this, such an edit inside the workspace looked like one
/// outside it. Empty when nothing names a path, which no policy allows
fn edit_locations(v: &Value, cwd: &Path) -> Vec<PathBuf> {
    read_locations(v, cwd).unwrap_or_default()
}

/// Requests an everyday conversation allows automatically in `ApprovalMode::Auto`.
fn chat_auto_allows(v: &Value, chat_roots: &[PathBuf]) -> bool {
    if is_artifact_tool(v) {
        return true;
    }
    match effective_kind(v) {
        Some("fetch" | "think") => true,
        Some("read" | "search") => chat_roots.first().and_then(|cwd| read_locations(v, cwd)).is_some_and(|paths| inside(&paths, chat_roots)),
        Some("edit" | "delete" | "move") => chat_roots.first().is_some_and(|cwd| inside(&edit_locations(v, cwd), chat_roots)),
        Some("execute") => false,
        _ => CHAT_TOOLS.contains(&tool_name(v).unwrap_or_default()),
    }
}

/// What a workflow's session may do without the person: reading inside its folders always; editing inside them from
/// `Edit`; commands and other tools only with `Commands`
fn workflow_allows(access: plyfold_store::Access, v: &Value, roots: &[PathBuf]) -> bool {
    use plyfold_store::Access;
    if is_artifact_tool(v) {
        return true;
    }
    match effective_kind(v) {
        Some("fetch" | "think") => true,
        Some("read" | "search") => roots.first().and_then(|cwd| read_locations(v, cwd)).is_some_and(|paths| paths.is_empty() || inside(&paths, roots)),
        Some("edit" | "delete" | "move") => access != Access::Read && roots.first().is_some_and(|cwd| inside(&edit_locations(v, cwd), roots)),
        _ => access == Access::Commands,
    }
}

/// The mode a workflow's session starts in: one that asks before acting, so Plyfold's answers by access apply
fn workflow_mode(info: &SessionInfo) -> Option<String> {
    const ASKING: [&str; 3] = ["default", "read-only", "read_only"];
    let ids: Vec<&str> = match info.option(Category::Mode) {
        Some(o) => o.choices.iter().map(|c| c.value.as_str()).collect(),
        None => info.modes.iter().map(|c| c.value.as_str()).collect(),
    };
    ASKING.iter().find(|m| ids.contains(m)).map(|m| m.to_string())
}

/// Requests a side chat allows automatically in `ApprovalMode::Auto`.
fn side_chat_auto_allows(v: &Value, read_roots: &[PathBuf], artifact_dir: &Path) -> bool {
    if is_artifact_tool(v) {
        return true;
    }
    match effective_kind(v) {
        Some("fetch" | "think") => true,
        Some("read" | "search") => {
            let cwd = read_roots.first().map_or(artifact_dir, PathBuf::as_path);
            read_locations(v, cwd).is_some_and(|paths| paths.is_empty() || inside(&paths, read_roots))
        }
        Some("edit" | "delete" | "move") => inside(&edit_locations(v, artifact_dir), &[artifact_dir.to_path_buf()]),
        // ACP agents run commands in their own environment. Command text does not prove
        // that its executable, configuration, or inputs are safe to approve.
        Some("execute") => false,
        _ => CHAT_TOOLS.contains(&tool_name(v).unwrap_or_default()),
    }
}

/// Which waiting requests a mode would not have asked about: all of them for the modes that never ask
/// (Claude Code's bypassPermissions, Codex's full-access, Gemini CLI's yolo), file edits for accept-edits modes
fn mode_allows(mode: &str) -> Option<fn(Option<&str>) -> bool> {
    match mode {
        "bypassPermissions" | "full-access" | "yolo" => Some(|_| true),
        "acceptEdits" | "autoEdit" | "auto_edit" => Some(|kind| matches!(kind, Some("edit" | "delete" | "move"))),
        _ => None,
    }
}

/// `_meta` for a side chat's or reviewer's session: Claude Code's adapter passes `claudeCode.options` to the
/// Claude Agent SDK, where `disallowedTools` takes the tools out of the model's reach. Other agents ignore it
fn side_session_meta() -> Value {
    serde_json::json!({ "claudeCode": { "options": { "disallowedTools": ["Edit", "Write", "MultiEdit", "NotebookEdit"] } } })
}

fn is_claude_adapter(name: &str) -> bool {
    matches!(name, "@agentclientprotocol/claude-agent-acp" | "claude-agent-acp")
}

/// The initial mode for an everyday conversation: prefer `default` (asks before acting so Plyfold's approval
/// policy applies, while still allowing lightweight code/file work when confirmed), else plan/read-only.
fn chat_mode(info: &SessionInfo) -> Option<String> {
    const PREFERRED: [&str; 4] = ["default", "plan", "read-only", "read_only"];
    let ids: Vec<&str> = match info.option(Category::Mode) {
        Some(o) => o.choices.iter().map(|c| c.value.as_str()).collect(),
        None => info.modes.iter().map(|c| c.value.as_str()).collect(),
    };
    PREFERRED.iter().find(|m| ids.contains(m)).map(|m| m.to_string())
}

/// The mode in which the agent does not edit, if it has one
fn read_only_mode(info: &SessionInfo) -> Option<String> {
    const READ_ONLY: [&str; 3] = ["plan", "read-only", "read_only"];
    let ids: Vec<&str> = match info.option(Category::Mode) {
        Some(o) => o.choices.iter().map(|c| c.value.as_str()).collect(),
        None => info.modes.iter().map(|c| c.value.as_str()).collect(),
    };
    READ_ONLY.iter().find(|m| ids.contains(m)).map(|m| m.to_string())
}

fn workspace_in_use(inner: &Inner, dir: &str) -> bool {
    let running: Vec<String> = inner.live.lock().unwrap().keys().cloned().collect();
    // Side chats are read-only, so they never count as another agent editing the directory
    running.into_iter().any(|other| {
        inner.store.get_session(&other).ok().filter(|r| r.side_of.is_none()).and_then(|r| r.worktree_path.or(r.repo_path)).is_some_and(|path| path == dir)
    })
}

/// Other sessions whose worktree is this directory. A store error is returned rather than treated as "nobody",
/// which would otherwise delete a worktree that is still in use
fn sessions_sharing_worktree(inner: &Inner, id: &str, worktree_path: &str) -> Result<Vec<String>, CoreError> {
    Ok(inner
        .store
        .list_sessions()?
        .into_iter()
        .filter(|s| s.id != id && s.side_of.is_none() && s.worktree_path.as_deref() == Some(worktree_path))
        .map(|s| s.id)
        .collect())
}

pub(crate) fn worktree_of(rec: &SessionRecord) -> Option<Worktree> {
    Some(Worktree {
        repo: PathBuf::from(rec.repo_path.as_ref()?),
        path: PathBuf::from(rec.worktree_path.as_ref()?),
        branch: rec.branch.clone()?,
        base: rec.base_ref.clone()?,
    })
}

fn session_in_workspace(rec: &SessionRecord, root: &Path) -> bool {
    if rec.chat {
        return false;
    }
    let Some(dir) = rec.worktree_path.as_deref().or(rec.repo_path.as_deref()) else { return false };
    let Ok(canonical) = Path::new(dir).canonicalize() else { return false };
    canonical == root
        || (canonical.starts_with(root)
            && plyfold_worktree::repo_root(Path::new(dir)).ok().and_then(|top| top.canonicalize().ok()).is_some_and(|top| top == root))
}

async fn pump(inner: Arc<Inner>, id: String, live: Arc<Live>, mut rx: mpsc::UnboundedReceiver<AgentMessage>) {
    while let Some(msg) = rx.recv().await {
        let closed = matches!(msg, AgentMessage::Closed);
        handle(&inner, &id, &live, msg).await;
        if closed {
            break;
        }
        live.processed.fetch_add(1, Ordering::SeqCst);
        live.progress.notify_waiters();
    }
}

/// Strip trailing `:generation:<digits>` suffix used by `claude-agent-acp` AIR mode when resuming a child subagent.
fn canonical_subagent_id(id: &str) -> &str {
    if let Some((base, suffix)) = id.rsplit_once(":generation:")
        && !base.is_empty()
        && !suffix.is_empty()
        && suffix.bytes().all(|b| b.is_ascii_digit())
    {
        return base;
    }
    id
}

fn is_task_notification(text: &str) -> bool {
    text.trim_start().starts_with("<task-notification>")
}

fn is_handback_tool(update: &Value) -> bool {
    update["_meta"]["claudeCode"]["toolName"].as_str() == Some("SubagentHandback")
        || update["name"].as_str() == Some("SubagentHandback")
        || update["title"].as_str() == Some("SubagentHandback")
}

fn apply_subagent_update(entry: &mut SubagentEntry, sub: &SubagentUpdate, raw_update: &Value) {
    let info = &mut entry.info;
    match &sub.title {
        MaybeUndefined::Value(t) => info.title = Some(t.clone()),
        MaybeUndefined::Null => info.title = None,
        MaybeUndefined::Undefined => {}
    }
    match &sub.description {
        MaybeUndefined::Value(d) => info.description = Some(d.clone()),
        MaybeUndefined::Null => info.description = None,
        MaybeUndefined::Undefined => {}
    }
    match &sub.capabilities {
        MaybeUndefined::Value(caps) => info.can_cancel = caps.cancel.is_some(),
        MaybeUndefined::Null => info.can_cancel = false,
        MaybeUndefined::Undefined => {}
    }
    match &sub.state {
        MaybeUndefined::Value(state) => match state {
            StateUpdate::Running(_) => {
                info.state = SubagentState::Running;
                info.stop_reason = None;
            }
            StateUpdate::Idle(_) => {
                let stop_reason = raw_update["state"]["stopReason"].as_str().map(str::to_string);
                let normal_end = matches!(stop_reason.as_deref(), None | Some("end_turn"));
                if normal_end && !entry.active_tasks.is_empty() && !info.handed_back {
                    info.state = SubagentState::Waiting;
                    info.stop_reason = None;
                } else {
                    info.state = SubagentState::Idle;
                    info.stop_reason = stop_reason;
                }
            }
            StateUpdate::RequiresAction(_) => {
                info.state = SubagentState::RequiresAction;
                info.stop_reason = None;
            }
            _ => {
                info.state = SubagentState::Unknown;
                info.stop_reason = None;
            }
        },
        MaybeUndefined::Null => {
            info.state = SubagentState::Unknown;
            info.stop_reason = None;
        }
        MaybeUndefined::Undefined => {}
    }
    match &sub.cwd {
        MaybeUndefined::Value(cwd) => info.cwd = Some(cwd.display().to_string()),
        MaybeUndefined::Null => info.cwd = None,
        MaybeUndefined::Undefined => {}
    }
}

fn apply_subagent_spawned(entry: &mut SubagentEntry, raw_child_id: &str, update: &Value) {
    let is_gen = canonical_subagent_id(raw_child_id) != raw_child_id;
    entry.wire_id = raw_child_id.to_string();
    let info = &mut entry.info;
    if let Some(name) = update["name"].as_str().map(str::trim).filter(|s| !s.is_empty())
        && (!is_gen || info.title.is_none())
    {
        info.title = Some(name.to_string());
    }
    if let Some(task) = update["task"].as_str().map(str::trim).filter(|s| !s.is_empty() && !is_task_notification(s))
        && (!is_gen || info.description.is_none())
    {
        info.description = Some(task.to_string());
    }
    if let Some(caps) = update.get("capabilities").and_then(Value::as_object) {
        info.can_cancel = caps.get("cancel").is_some_and(|v| !v.is_null());
    }
    info.state = SubagentState::Running;
    info.stop_reason = None;
}

fn apply_subagent_state_update(entry: &mut SubagentEntry, update: &Value) -> bool {
    let Some(state) = update["state"].as_str() else { return false };
    let info = &mut entry.info;
    match state {
        "running" => {
            info.state = SubagentState::Running;
            info.stop_reason = None;
        }
        "completed" => {
            if !entry.active_tasks.is_empty() && !info.handed_back {
                info.state = SubagentState::Waiting;
                info.stop_reason = None;
            } else {
                info.state = SubagentState::Idle;
                info.stop_reason = Some("end_turn".to_string());
            }
        }
        "failed" => {
            info.state = SubagentState::Idle;
            info.stop_reason = Some("error".to_string());
        }
        "stopped" | "cancelled" => {
            info.state = SubagentState::Idle;
            info.stop_reason = Some("cancelled".to_string());
        }
        _ => return false,
    }
    true
}

fn apply_subagent_child_update(entry: &mut SubagentEntry, parent_sid: &str, update: &Value) -> bool {
    let mut changed = false;
    match update["sessionUpdate"].as_str() {
        Some("config_option_update") => {
            if let Some(opts) = update["configOptions"].as_array() {
                for opt in opts {
                    let value = opt["currentValue"].as_str().map(str::to_string);
                    match opt["category"].as_str().or_else(|| opt["id"].as_str()) {
                        Some("model") if value.is_some() && entry.info.model != value => {
                            entry.info.model = value;
                            changed = true;
                        }
                        Some("mode") if value.is_some() && entry.info.mode != value => {
                            entry.info.mode = value;
                            changed = true;
                        }
                        _ => {}
                    }
                }
            }
        }
        Some("current_mode_update") => {
            let value = update["currentModeId"].as_str().map(str::to_string);
            if value.is_some() && entry.info.mode != value {
                entry.info.mode = value;
                changed = true;
            }
        }
        Some("async_task_spawned") => {
            if update["taskType"].as_str() != Some("turn")
                && let Some(task_id) = update["asyncTaskId"].as_str().filter(|s| !s.is_empty())
            {
                entry.active_tasks.insert(task_id.to_string());
            }
        }
        Some("async_task_state_update") => {
            if let Some(task_id) = update["asyncTaskId"].as_str().filter(|s| !s.is_empty()) {
                match update["state"].as_str() {
                    Some("completed" | "failed" | "stopped") => {
                        entry.active_tasks.remove(task_id);
                    }
                    Some("running" | "paused") => {
                        entry.active_tasks.insert(task_id.to_string());
                    }
                    _ => {}
                }
            }
        }
        Some("tool_call" | "tool_call_update") => {
            if let Some(tool_id) = update["toolCallId"].as_str().filter(|s| !s.is_empty()) {
                if is_handback_tool(update) {
                    entry.handback_tool_ids.insert(tool_id.to_string());
                }
                if entry.handback_tool_ids.contains(tool_id) && update["status"].as_str() == Some("completed") && !entry.info.handed_back {
                    entry.info.handed_back = true;
                    changed = true;
                }
            }
        }
        Some("session_message") => {
            let sender = update["senderSessionId"].as_str().map(canonical_subagent_id);
            let recipient = update["recipientSessionId"].as_str();
            if sender == Some(entry.info.id.as_str()) && recipient == Some(parent_sid) && !entry.info.handed_back {
                entry.info.handed_back = true;
                changed = true;
            }
        }
        _ => {}
    }
    changed
}

async fn handle(inner: &Arc<Inner>, id: &str, live: &Arc<Live>, msg: AgentMessage) {
    {
        match msg {
            AgentMessage::Update { session_id, typed, mut raw } => {
                live.touch();
                remember_tool_call(live, &raw["update"]);
                if live.stalled.swap(false, Ordering::SeqCst) && live.in_turn.load(Ordering::SeqCst) {
                    inner.set_status(id, SessionStatus::Working);
                    live.watchdog_changed.notify_one();
                }
                let parent_sid = live.sid();
                let is_child = !session_id.is_empty() && !parent_sid.is_empty() && session_id != parent_sid;
                if is_child {
                    let canonical_id = canonical_subagent_id(&session_id).to_string();
                    let update = &raw["update"];
                    let meta_changed = {
                        let mut subs = live.subagents.lock().unwrap();
                        let entry = subs.entry(canonical_id.clone()).or_insert_with(|| SubagentEntry::new(canonical_id.clone(), session_id.clone()));
                        entry.wire_id = session_id.clone();
                        apply_subagent_child_update(entry, &parent_sid, update).then(|| entry.info.clone())
                    };
                    if !live.replaying.load(Ordering::SeqCst) {
                        if let Some(subagent) = meta_changed {
                            inner.emit(EngineEvent::SubagentUpdated { session_id: id.to_string(), subagent });
                        }
                        let update = raw.get_mut("update").map(Value::take).unwrap_or(Value::Null);
                        inner.emit(EngineEvent::SubagentUpdate { session_id: id.to_string(), subagent_id: canonical_id, update });
                    }
                    return;
                }
                let update = &raw["update"];
                let update_kind = update["sessionUpdate"].as_str();
                if !live.replaying.load(Ordering::SeqCst) {
                    autonomous_turn(inner, id, live, update);
                    track_task(live, update);
                }
                let subagent_snapshot = if let Some(SessionUpdate::SubagentUpdate(sub)) = typed.as_deref() {
                    let raw_child_id = sub.session_id.0.as_ref();
                    let canonical_id = canonical_subagent_id(raw_child_id).to_string();
                    let mut subs = live.subagents.lock().unwrap();
                    let entry = subs.entry(canonical_id.clone()).or_insert_with(|| SubagentEntry::new(canonical_id, raw_child_id.to_string()));
                    entry.wire_id = raw_child_id.to_string();
                    apply_subagent_update(entry, sub, update);
                    Some(entry.info.clone())
                } else if update_kind == Some("subagent_spawned")
                    && let Some(raw_child_id) = update["subagentSessionId"].as_str().filter(|s| !s.is_empty())
                {
                    let canonical_id = canonical_subagent_id(raw_child_id).to_string();
                    let mut subs = live.subagents.lock().unwrap();
                    let entry = subs.entry(canonical_id.clone()).or_insert_with(|| SubagentEntry::new(canonical_id, raw_child_id.to_string()));
                    apply_subagent_spawned(entry, raw_child_id, update);
                    Some(entry.info.clone())
                } else if update_kind == Some("subagent_state_update")
                    && let Some(raw_child_id) = update["subagentSessionId"].as_str().filter(|s| !s.is_empty())
                {
                    let canonical_id = canonical_subagent_id(raw_child_id).to_string();
                    let mut subs = live.subagents.lock().unwrap();
                    let entry = subs.entry(canonical_id.clone()).or_insert_with(|| SubagentEntry::new(canonical_id, raw_child_id.to_string()));
                    apply_subagent_state_update(entry, update).then(|| entry.info.clone())
                } else if update_kind == Some("session_message")
                    && let Some(raw_sender) = update["senderSessionId"].as_str().filter(|s| !s.is_empty() && *s != parent_sid)
                {
                    let canonical_id = canonical_subagent_id(raw_sender);
                    let mut subs = live.subagents.lock().unwrap();
                    subs.get_mut(canonical_id).and_then(|entry| {
                        if entry.info.handed_back {
                            None
                        } else {
                            entry.info.handed_back = true;
                            Some(entry.info.clone())
                        }
                    })
                } else {
                    None
                };
                if let Some(snapshot) = subagent_snapshot
                    && !live.replaying.load(Ordering::SeqCst)
                {
                    inner.emit(EngineEvent::SubagentUpdated { session_id: id.to_string(), subagent: snapshot });
                }
                let changed = if matches!(update_kind, Some("config_option_update" | "current_mode_update" | "available_commands_update" | "usage_update")) {
                    live.info.lock().unwrap().apply_update(update)
                } else {
                    false
                };
                let text = matches!(update_kind, Some("agent_message_chunk" | "agent_thought_chunk")).then(|| update["content"]["text"].as_str()).flatten();
                let mut live_due = false;
                if update_kind == Some("agent_message_chunk")
                    && let Some(t) = text
                    && !live.replaying.load(Ordering::SeqCst)
                {
                    let mut kept = live.turn_text.lock().unwrap();
                    if kept.len() < 4096 {
                        kept.push_str(t);
                    }
                }
                if let Some(t) = text
                    && let Some(clock) = live.clock.lock().unwrap().as_mut()
                {
                    clock.on_text(t);
                    let mut last = live.last_live_emit.lock().unwrap();
                    if last.elapsed() >= Duration::from_millis(500) {
                        *last = Instant::now();
                        live.info.lock().unwrap().live = Some(clock.live());
                        live_due = true;
                    }
                }
                // Title set by the agent (Claude's session_info_update). Applied unless the user has renamed the session
                if update_kind == Some("session_info_update")
                    && let Some(title) = update["title"].as_str().map(str::trim).filter(|t| !t.is_empty())
                    && matches!(inner.store.set_title_from_agent(id, title), Ok(true))
                {
                    inner.emit(EngineEvent::Renamed { session_id: id.to_string(), title: title.to_string() });
                }
                let is_config_update = update_kind == Some("config_option_update");
                // History resent by session/load stays out of the live transcript (see Live::replaying)
                // (The window reads the slash commands from the session info, not from this update, so the list is not sent twice)
                if !live.replaying.load(Ordering::SeqCst) && update_kind != Some("available_commands_update") {
                    let update = raw.get_mut("update").map(Value::take).unwrap_or(Value::Null);
                    inner.emit(EngineEvent::Update { session_id: id.to_string(), update });
                }
                if live.ready.load(Ordering::SeqCst) {
                    if is_config_update {
                        apply_pending_restore(inner, id, live).await;
                        sync_session_config(&inner.store, id, live);
                    }
                    if changed {
                        emit_info(inner, id, live);
                    } else if live_due && let Some(turn) = live.info.lock().unwrap().live.clone() {
                        inner.emit(EngineEvent::LiveTurn { session_id: id.to_string(), live: turn });
                    }
                }
            }
            AgentMessage::PermissionRequest { request_id, request }
                if request.session_id.0.as_ref() == live.sid() && elicitation::is_antigravity_question(live, &request) =>
            {
                elicitation::antigravity_question(inner, id, live, request_id, &request).await;
            }
            AgentMessage::PermissionRequest { request_id, request } => {
                live.touch();
                let parent_sid = live.sid();
                let subagent_id = (!request.session_id.0.is_empty() && !parent_sid.is_empty() && request.session_id.0.as_ref() != parent_sid)
                    .then(|| canonical_subagent_id(request.session_id.0.as_ref()).to_string());
                let mut v = serde_json::to_value(&*request).unwrap_or(Value::Null);
                complete_tool_call(live, &mut v);
                let reject_option = || {
                    v["options"]
                        .as_array()
                        .and_then(|a| a.iter().find(|o| o["kind"].as_str().is_some_and(|k| k.starts_with("reject"))))
                        .and_then(|o| o["optionId"].as_str())
                        .map(str::to_string)
                };
                let title = v["toolCall"]["title"].as_str().unwrap_or_default().to_string();
                let once = allow_once(&v);

                // Session messages are confirmed by Plyfold itself, so the agent's own prompt is answered here
                if is_mailbox_message_tool(&v)
                    && let Some(opt) = once.as_deref()
                {
                    let _ = live.client.respond_permission(request_id, Some(opt)).await;
                    return;
                }

                // A workflow's session never asks the person: Plyfold answers by the access the workflow was allowed
                let workflow_child = inner.workflow_access.lock().unwrap().get(id).cloned();
                if let Some((access, workflow_id)) = workflow_child {
                    let roots: Vec<PathBuf> = inner
                        .store
                        .get_session(id)
                        .map(|rec| [rec.worktree_path, rec.repo_path].into_iter().flatten().map(PathBuf::from).collect())
                        .unwrap_or_default();
                    if workflow_allows(access, &v, &roots)
                        && let Some(opt) = once.as_deref()
                    {
                        let _ = live.client.respond_permission(request_id, Some(opt)).await;
                        return;
                    }
                    let _ = live.client.respond_permission(request_id, reject_option().as_deref()).await;
                    let level = access.as_str();
                    inner.notice(
                        id,
                        plyfold_i18n::tr!(
                            "Superweave の権限（{level}）を超えるため、断りました: {title}",
                            "Declined, because it goes beyond the Superweave's access ({level}): {title}",
                            "超出 Superweave 的权限（{level}），已拒绝：{title}",
                            "Rechazado, porque supera el acceso del Superweave ({level}): {title}",
                            "Recusado, porque excede o acesso do Superweave ({level}): {title}",
                            "Refusé, car cela dépasse l'accès du Superweave ({level}) : {title}",
                            "Superweave 권한({level})을 넘어서 거부했습니다: {title}",
                            "Отклонено: выходит за пределы доступа Superweave ({level}): {title}"
                        ),
                    );
                    workflow::audit(inner, &workflow_id, "declined", Some(id), &title);
                    return;
                }

                let mut auto_allow_once: Option<String> = None;
                match live.policy {
                    Policy::DeclineAll => {
                        let _ = live.client.respond_permission(request_id, reject_option().as_deref()).await;
                        inner.notice(
                            id,
                            plyfold_i18n::tr!(
                                "自動レビューは読み取り専用なので、操作を断りました: {title}",
                                "Declined, because automatic review is read-only: {title}",
                                "自动审查为只读，因此已拒绝：{title}",
                                "Rechazado, porque la revisión automática es de solo lectura: {title}",
                                "Recusado, porque a revisão automática é somente leitura: {title}",
                                "Refusé, car la revue automatique est en lecture seule : {title}",
                                "자동 검토 기능이 읽기 전용이기 때문에 거부되었습니다: {title}",
                                "Отказано, поскольку автоматический контроль является только для чтения: {title}"
                            ),
                        );
                        return;
                    }
                    Policy::SideChat => {
                        let artifact_dir = self_artifact_dir(inner, id);
                        // Side chats share the active worktree with the main session: never edit workspace files.
                        if matches!(effective_kind(&v), Some("edit" | "delete" | "move"))
                            && !inside(&edit_locations(&v, &artifact_dir), std::slice::from_ref(&artifact_dir))
                        {
                            let _ = live.client.respond_permission(request_id, reject_option().as_deref()).await;
                            inner.notice(
                                id,
                                plyfold_i18n::tr!(
                                    "サイドチャットでは作業フォルダのファイルを変更しないため、断りました: {title}",
                                    "Declined, because a side chat does not edit workspace files: {title}",
                                    "侧边对话不会更改工作区文件，因此已拒绝：{title}",
                                    "Rechazado, porque un chat paralelo no edita archivos del espacio de trabajo: {title}",
                                    "Recusado, porque um chat paralelo não edita arquivos do espaço de trabalho: {title}",
                                    "Refusé, car un chat parallèle ne modifie pas les fichiers de l'espace de travail : {title}",
                                    "거부된 이유는, 사이드 채팅 기능이 작업 공간 파일을 편집할 수 없기 때문입니다: {title}",
                                    "Отказано, поскольку дополнительная обработка файлов рабочей области не требуется: {title}"
                                ),
                            );
                            return;
                        }
                        let mut read_roots = Vec::new();
                        if let Ok(rec) = inner.store.get_session(id) {
                            if let Some(wt) = rec.worktree_path {
                                read_roots.push(PathBuf::from(wt));
                            }
                            if let Some(repo) = rec.repo_path {
                                read_roots.push(PathBuf::from(repo));
                            }
                        }
                        read_roots.push(artifact_dir.clone());
                        if side_chat_auto_allows(&v, &read_roots, &artifact_dir) {
                            auto_allow_once = once.clone();
                        }
                    }
                    Policy::Chat => {
                        let chat_roots = [self_chat_dir(inner, id), self_artifact_dir(inner, id)];
                        if chat_auto_allows(&v, &chat_roots) {
                            auto_allow_once = once.clone();
                        }
                    }
                    Policy::Coding => {
                        // Match the repository's rule against the effective kind. File operations
                        // must also target the repository or its worktree.
                        if let Ok(rec) = inner.store.get_session(id)
                            && let Some(repo) = rec.repo_path.as_deref()
                            && let Some(opt) = once.as_deref()
                        {
                            let kind = effective_kind(&v);
                            let roots: Vec<PathBuf> = [rec.worktree_path.as_deref(), Some(repo)].into_iter().flatten().map(PathBuf::from).collect();
                            let within = || match kind {
                                Some("read" | "search") => read_locations(&v, &roots[0]).is_some_and(|paths| inside(&paths, &roots)),
                                _ => inside(&edit_locations(&v, &roots[0]), &roots),
                            };
                            let rule = inner.repos.get(repo);
                            let ok = rule.allows(kind)
                                && match kind {
                                    Some("read" | "search" | "edit" | "delete" | "move") => within(),
                                    _ => true,
                                };
                            if ok {
                                let _ = live.client.respond_permission(request_id, Some(opt)).await;
                                return;
                            }
                        }
                    }
                }

                let pid = format!("perm-{}", inner.perm_seq.fetch_add(1, Ordering::SeqCst));
                let allow = v["options"].as_array().and_then(|a| {
                    let kind = |k: &str| a.iter().find(|o| o["kind"] == k);
                    kind("allow_once")
                        .or_else(|| a.iter().find(|o| o["kind"].as_str().is_some_and(|k| k.starts_with("allow"))))
                        .and_then(|o| o["optionId"].as_str())
                        .map(str::to_string)
                });
                let kind = effective_kind(&v).map(str::to_owned);
                let pending_event = {
                    let modes = inner.approval_modes.lock().unwrap();
                    if modes.get(id) == Some(&ApprovalMode::Auto) && auto_allow_once.is_some() {
                        Err((request_id, auto_allow_once))
                    } else {
                        live.permissions
                            .lock()
                            .unwrap()
                            .insert(pid.clone(), Pending { request_id, subagent_id: subagent_id.clone(), allow, auto_allow_once, kind });
                        let options = v["options"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .map(|o| PermissionChoice {
                                        option_id: o["optionId"].as_str().unwrap_or_default().into(),
                                        name: o["name"].as_str().unwrap_or_default().into(),
                                        kind: o["kind"].as_str().unwrap_or_default().into(),
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        Ok(EngineEvent::PermissionRequested {
                            session_id: id.to_string(),
                            permission_id: pid,
                            subagent_id,
                            title: v["toolCall"]["title"].as_str().map(str::to_string).unwrap_or_else(|| {
                                plyfold_i18n::tr!(
                                    "（タイトルなし）",
                                    "(untitled)",
                                    "（无标题）",
                                    "(sin título)",
                                    "(sem título)",
                                    "(sans titre)",
                                    "(제목 없음)",
                                    "(Беззапятнанный)"
                                )
                            }),
                            tool_call: v["toolCall"].clone(),
                            options,
                        })
                    }
                };
                match pending_event {
                    Err((request_id, option)) => {
                        let _ = live.client.respond_permission(request_id, option.as_deref()).await;
                    }
                    Ok(event) => {
                        inner.set_status(id, SessionStatus::AwaitingPermission);
                        if let EngineEvent::PermissionRequested { title, tool_call, subagent_id, .. } = &event {
                            let tool = serde_json::json!({ "title": title, "kind": tool_call["kind"], "subagent": subagent_id.is_some() });
                            Engine { inner: inner.clone() }.spawn_hooks(id, plugins::HookEvent::PermissionRequest, serde_json::json!({ "tool": tool }));
                        }
                        inner.emit(event);
                    }
                }
            }
            AgentMessage::OtherRequest { request_id, method, params } if method == "elicitation/create" => {
                elicitation::request(inner, id, live, request_id, params).await;
            }
            AgentMessage::OtherNotification { method, params } if method == "$/cancel_request" => {
                elicitation::withdraw(inner, id, live, &params["requestId"]);
            }
            AgentMessage::OtherRequest { request_id, method, .. } => {
                let _ = live.client.respond_unsupported(request_id).await;
                inner.notice(
                    id,
                    plyfold_i18n::tr!(
                        "未対応のリクエスト {method} を断りました",
                        "Declined the unsupported request {method}",
                        "已拒绝不支持的请求 {method}",
                        "Se rechazó la solicitud no compatible {method}",
                        "A solicitação não suportada {method} foi recusada",
                        "Demande non prise en charge {method} refusée",
                        "지원하지 않는 요청 {method}을 거부했습니다",
                        "Неподдерживаемый запрос {method} отклонён"
                    ),
                );
            }
            AgentMessage::OtherNotification { .. } => {}
            AgentMessage::Closed => {
                // Only this connection's entry: an old agent exiting late must not unregister the one that replaced it
                {
                    let mut registered = inner.live.lock().unwrap();
                    if registered.get(id).is_some_and(|current| Arc::ptr_eq(current, live)) {
                        registered.remove(id);
                    }
                }
                live.watchdog_changed.notify_one();
                release_mailbox(inner, id, live);
                if !live.closing.load(Ordering::SeqCst) {
                    let tail = live.client.connection().stderr_tail();
                    let mut msg = plyfold_i18n::tr!(
                        "エージェントのプロセスが終了しました",
                        "The agent process exited",
                        "代理进程已退出",
                        "El proceso del agente finalizó",
                        "O processo do agente foi encerrado",
                        "Le processus de l'agent s'est terminé",
                        "에이전트 프로세스가 종료되었습니다",
                        "Процесс агента завершился"
                    );
                    if !tail.is_empty() {
                        msg += &plyfold_i18n::tr!(
                            "\nstderr の最後:\n{}",
                            "\nLast stderr output:\n{}",
                            "\nstderr 的最后几行：\n{}",
                            "\nÚltima salida de stderr:\n{}",
                            "\nÚltima saída do stderr:\n{}",
                            "\nDernière sortie stderr :\n{}",
                            "\n마지막 stderr 출력:\n{0}",
                            "\nПоследний вывод stderr:\n{0}",
                            tail.iter().rev().take(20).rev().cloned().collect::<Vec<_>>().join("\n")
                        );
                    }
                    inner.notice(id, msg);
                    inner.set_status(id, SessionStatus::Error);
                }
            }
        }
    }
}

async fn watchdog(inner: Arc<Inner>, id: String, live: Arc<Live>) {
    loop {
        if live.closing.load(Ordering::SeqCst) || !inner.live(&id).is_ok_and(|registered| Arc::ptr_eq(&registered, &live)) {
            break;
        }
        if !live.in_turn.load(Ordering::SeqCst) || live.stalled.load(Ordering::SeqCst) {
            live.watchdog_changed.notified().await;
            continue;
        }
        let idle = live.last_activity.lock().unwrap().elapsed();
        let timeout = Duration::from_millis(inner.stall_after_ms.load(Ordering::SeqCst));
        let remaining = timeout.saturating_sub(idle);
        if !remaining.is_zero() {
            // Recheck the last activity at the deadline so ordinary updates don't wake this task.
            tokio::select! {
                () = tokio::time::sleep(remaining) => {},
                () = live.watchdog_changed.notified() => {},
            }
            continue;
        }
        if elicitation::waiting(&live) {
            live.watchdog_changed.notified().await;
            continue;
        }
        if !live.in_turn.load(Ordering::SeqCst) {
            continue;
        }
        // Something may have arrived since the deadline was read; publish only a silence that still holds
        let idle = live.last_activity.lock().unwrap().elapsed();
        if idle < timeout || live.stalled.swap(true, Ordering::SeqCst) {
            continue;
        }
        inner.set_status(&id, SessionStatus::Stalled);
        inner.notice(
            &id,
            plyfold_i18n::tr!(
                "{} 秒間、エージェントから何も届いていません",
                "Nothing has arrived from the agent for {} seconds",
                "已有 {} 秒没有收到代理的任何消息",
                "No ha llegado nada del agente durante {} segundos",
                "Nada chegou do agente há {} segundos",
                "Rien n'est arrivé de l'agent depuis {} secondes",
                "{0}초 동안 에이전트로부터 아무런 메시지도 전송되지 않았습니다",
                "Ничего не пришло от агента в течение {0} секунд",
                idle.as_secs()
            ),
        );
    }
}

fn emit_info(inner: &Inner, id: &str, live: &Live) {
    let info = live.info.lock().unwrap().clone();
    inner.emit(EngineEvent::Info { session_id: id.into(), info: Box::new(info) });
}

/// Restore a single saved config option category if the agent currently offers it.
/// Returns `true` if the category is present on `live.info`, or `false` if the agent has not sent `configOptions` for it yet.
async fn restore_category_option(store: &Store, id: &str, live: &Live, sid: &str, category: Category, saved: Option<&str>) -> bool {
    let opt = {
        let info = live.info.lock().unwrap();
        info.option(category).map(|o| (o.id.clone(), o.current.clone(), o.choices.clone()))
    };
    let Some((opt_id, current, choices)) = opt else {
        return false;
    };
    if let Some(want) = saved {
        if current.as_deref() != Some(want)
            && (choices.is_empty() || choices.iter().any(|c| c.value == want))
            && let Ok(opts) = live.client.set_config_option(sid, &opt_id, want).await
        {
            live.info.lock().unwrap().set_config(&opts);
        }
    } else if let Some(cur) = current {
        match category {
            Category::Model => {
                let _ = store.set_session_model(id, Some(&cur));
            }
            Category::ThoughtLevel => {
                let _ = store.set_session_effort(id, Some(&cur));
            }
            _ => {}
        }
    }
    true
}

/// Apply the session's saved model and effort right after session/new, session/load, or session/fork,
/// before emitting EngineEvent::Info. Model is applied first because changing models can change available effort choices.
async fn restore_saved_config(inner: &Inner, id: &str, live: &Live, sid: &str) {
    let Ok(saved) = inner.store.get_session(id) else {
        return;
    };
    if !restore_category_option(&inner.store, id, live, sid, Category::Model, saved.model.as_deref()).await && saved.model.is_some() {
        live.pending_restore.lock().unwrap().0 = saved.model;
    }
    if !restore_category_option(&inner.store, id, live, sid, Category::ThoughtLevel, saved.effort.as_deref()).await && saved.effort.is_some() {
        live.pending_restore.lock().unwrap().1 = saved.effort;
    }
}

/// Apply any deferred model/effort restoration when an agent sends configOptions asynchronously after launch.
async fn apply_pending_restore(inner: &Inner, id: &str, live: &Live) {
    let (pending_model, pending_effort) = {
        let info = live.info.lock().unwrap();
        let mut pending = live.pending_restore.lock().unwrap();
        let m = if info.option(Category::Model).is_some() { pending.0.take() } else { None };
        let e = if info.option(Category::ThoughtLevel).is_some() { pending.1.take() } else { None };
        (m, e)
    };
    if pending_model.is_none() && pending_effort.is_none() {
        return;
    }
    let sid = live.sid();
    if let Some(m) = pending_model {
        restore_category_option(&inner.store, id, live, &sid, Category::Model, Some(&m)).await;
    }
    if let Some(e) = pending_effort {
        restore_category_option(&inner.store, id, live, &sid, Category::ThoughtLevel, Some(&e)).await;
    }
}

/// Persist the session's current model and effort to SQLite (skipping any category still awaiting deferred restore).
fn sync_session_config(store: &Store, id: &str, live: &Live) {
    let (model, effort) = {
        let info = live.info.lock().unwrap();
        let pending = live.pending_restore.lock().unwrap();
        let m = if pending.0.is_none() { info.option(Category::Model).and_then(|o| o.current.clone()) } else { None };
        let e = if pending.1.is_none() { info.option(Category::ThoughtLevel).and_then(|o| o.current.clone()) } else { None };
        (m, e)
    };
    if let Some(m) = model {
        let _ = store.set_session_model(id, Some(&m));
    }
    if let Some(e) = effort {
        let _ = store.set_session_effort(id, Some(&e));
    }
}

/// Whether a turn ended on a rate or usage limit (of the key, not a fault in the work). `answer` is the turn's own
/// A time as this machine shows it, for notes ("11/21 15:00")
fn local_time(ms: i64) -> String {
    jiff::Timestamp::from_millisecond(ms).map(|ts| ts.to_zoned(jiff::tz::TimeZone::system()).strftime("%m/%d %H:%M").to_string()).unwrap_or_default()
}

/// text: agents report some limits as a short message rather than an error, so only a short one counts
fn hit_limit(text: &str, answer: bool) -> bool {
    let t = text.trim().to_lowercase();
    const SIGNS: [&str; 9] = [
        "rate limit",
        "rate_limit",
        "usage limit",
        "quota",
        "credit balance",
        "insufficient_quota",
        "resource_exhausted",
        "too many requests",
        "out of credits",
    ];
    let sign = SIGNS.iter().any(|s| t.contains(s)) || t.contains("429");
    if !answer {
        return sign;
    }
    // A short answer that is the agent passing on an API error, or a plan's "limit reached … resets …" message
    // (an answer that merely talks about rate limits must not switch keys)
    t.chars().count() <= 600
        && ((t.starts_with("api error") && sign) || t.contains("usage limit reached") || (t.contains("limit reached") && t.contains("reset")))
}

/// The longest diff sent to a reviewer (it reads files itself for the rest)
const REVIEW_DIFF_MAX: usize = 120_000;

/// One run in a comparison, as the verdict reviewer sees it
struct VerdictRun {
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
        "同一条指令被并行交给多个代理执行。请比较各自的结果，判断应采用哪一个。不要编辑文件，也不要运行会更改任何内容的命令（可以读取文件）。\n\n共同的指令：\n{instruction}",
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
    for (i, run) in runs.iter().enumerate() {
        let files = run.diff.files.iter().map(|f| format!("- {} (+{} -{})", f.path, f.added, f.removed)).collect::<Vec<_>>().join("\n");
        let mut patch = run.diff.patch.as_str();
        let cut = patch.len() > share;
        if cut {
            let mut end = share;
            while !patch.is_char_boundary(end) {
                end -= 1;
            }
            patch = &patch[..end];
        }
        text +=
            &format!("\n\n## {} {}: {}", plyfold_i18n::tr!("実行", "Run", "运行", "Ejecución", "Execução", "Exécution", "실행", "Запустить"), i + 1, run.label);
        if !run.branch.is_empty() {
            text += &format!(" ({})", run.branch);
        }
        if !run.facts.is_empty() {
            text += &format!("\n{}", run.facts);
        }
        text += &format!("\n\n{files}\n\n~~~~diff\n{patch}\n~~~~");
        if cut {
            text += &plyfold_i18n::tr!(
                "\n（差分が長いので途中で切りました。残りは作業フォルダのファイルを読んで確かめてください）",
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
        "\n\n最初の行に「採用: <実行の名前>」と書き、続けて理由を、正しさ、指示への沿い方、変更の小ささ、リスクの順に短く述べてください。他の実行でマージする価値のある部分や、どれも採用できない場合はその理由も添えてください。",
        "\n\nStart with `Take: <the run's name>`, then give the reasons briefly: correctness, how well it follows the instruction, how small the change is, and risks. Mention anything worth taking from the others, or say why none should be taken.",
        "\n\n第一行写「采用：<运行名称>」，然后简要说明理由：正确性、对指令的贴合度、改动是否精简、风险。如果其他运行中有值得采纳的部分，或都不应采用，请一并说明。",
        "\n\nEmpieza con `Adoptar: <nombre de la ejecución>` y luego expón brevemente los motivos: corrección, qué tan bien sigue la instrucción, qué tan pequeño es el cambio y riesgos. Menciona cualquier cosa que valga la pena tomar de las otras ejecuciones o explica por qué no debería adoptarse ninguna.",
        "\n\nComece com `Adotar: <nome da execução>` e depois dê os motivos brevemente: correção, o quanto segue a instrução, o quão pequena é a alteração e os riscos. Mencione qualquer coisa que valha a pena aproveitar das outras execuções ou diga por que nenhuma deve ser adotada.",
        "\n\nCommencez par `Adopter : <nom de l'exécution>`, puis donnez brièvement les raisons : exactitude, respect de l'instruction, taille réduite du changement et risques. Mentionnez tout ce qui mérite d'être repris des autres exécutions, ou expliquez pourquoi aucune ne devrait être adoptée.",
        "\n\n첫 줄에 ‘채택: <실행 이름>’을 쓰고 정확성, 지시 준수, 변경 범위, 위험을 기준으로 이유를 짧게 설명하세요. 다른 실행에서 가져올 만한 부분이 있거나 어느 것도 채택할 수 없다면 그 이유도 알려 주세요.",
        "\n\nНачните со строки «Выбор: <название запуска>». Кратко объясните выбор с учётом корректности, выполнения инструкции, размера изменений и рисков. Укажите, что стоит взять из других вариантов, или объясните, почему ни один не подходит."
    );
    text
}

/// What a reviewer is asked: the instruction behind the turn, the files changed and the diff, and the shape of the answer
fn review_prompt(diff: &Diff, instruction: Option<&str>, rules: Option<&str>, snapshot_only: bool) -> String {
    let files = diff.files.iter().map(|f| format!("- {} (+{} -{})", f.path, f.added, f.removed)).collect::<Vec<_>>().join("\n");
    let mut patch = diff.patch.as_str();
    let cut = patch.len() > REVIEW_DIFF_MAX;
    if cut {
        let mut end = REVIEW_DIFF_MAX;
        while !patch.is_char_boundary(end) {
            end -= 1;
        }
        patch = &patch[..end];
    }
    let instruction = instruction.map(str::trim).filter(|i| !i.is_empty()).unwrap_or("—");
    let mut text = plyfold_i18n::tr!(
        "次の候補の差分をレビューしてください。ファイルの編集や、何かを変えるコマンドの実行はしないでください。\n\nそのエージェントが受けた最後の指示:\n{instruction}\n\n変更のあったファイル:\n{files}\n\nベースとの差分:\n~~~~diff\n{patch}\n~~~~",
        "Review the candidate changes below. Do not edit files or run commands that change anything.\n\nThe last instruction that agent was given:\n{instruction}\n\nFiles changed:\n{files}\n\nDiff against the base:\n~~~~diff\n{patch}\n~~~~",
        "请审查以下候选的更改。不要编辑文件，也不要运行会更改任何内容的命令。\n\n该代理收到的最后一条指令：\n{instruction}\n\n有更改的文件：\n{files}\n\n与基准的差异：\n~~~~diff\n{patch}\n~~~~",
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

/// How long the old agent may take to write its handover note
const HANDOVER_WAIT: Duration = Duration::from_secs(180);
const HANDOVER_SUMMARY_MAX: usize = 20_000;
const HANDOVER_INSTRUCTIONS: usize = 10;
/// The longest diff passed on (the new agent reads the files for the rest)
const HANDOVER_DIFF_MAX: usize = 120_000;
/// Words from the note request, to keep it out of the instructions passed on
const HANDOVER_MARK_JA: &str = "引き継ぎのメモを書いてください";
const HANDOVER_MARK_EN: &str = "write a handover note";
const HANDOVER_MARK_ZH: &str = "写一份交接说明";
const HANDOVER_MARK_ES: &str = "escribe una nota de traspaso";
const HANDOVER_MARK_PT: &str = "escreva uma nota de passagem";
const HANDOVER_MARK_FR: &str = "rédigez une note de passation";
const HANDOVER_MARK_KO: &str = "인계 메모를 작성해 주세요";
const HANDOVER_MARK_RU: &str = "напишите заметку для передачи";

/// What the new agent is sent: the instructions so far, the old agent's note, and the diff
fn handover_prompt(instructions: &[String], summary: Option<&str>, diff: &Diff) -> String {
    let asked = if instructions.is_empty() {
        "—".to_string()
    } else {
        instructions.iter().map(|i| format!("- {}", i.replace('\n', "\n  "))).collect::<Vec<_>>().join("\n")
    };
    let note = summary.unwrap_or("—");
    let files = if diff.files.is_empty() {
        "—".to_string()
    } else {
        diff.files.iter().map(|f| format!("- {} (+{} -{})", f.path, f.added, f.removed)).collect::<Vec<_>>().join("\n")
    };
    let mut patch = diff.patch.as_str();
    let cut = patch.len() > HANDOVER_DIFF_MAX;
    if cut {
        let mut end = HANDOVER_DIFF_MAX;
        while !patch.is_char_boundary(end) {
            end -= 1;
        }
        patch = &patch[..end];
    }
    let mut text = plyfold_i18n::tr!(
        "別のエージェントがこの作業フォルダで進めていた作業を引き継いでください。\n\nこれまでに受けた指示（古い順）:\n{asked}\n\n前のエージェントの引き継ぎメモ:\n{note}\n\n変更のあったファイル:\n{files}\n\nベースとの差分:\n~~~~diff\n{patch}\n~~~~",
        "Take over the work another agent was doing in this working folder.\n\nThe instructions it was given (oldest first):\n{asked}\n\nIts handover note:\n{note}\n\nFiles changed:\n{files}\n\nDiff against the base:\n~~~~diff\n{patch}\n~~~~",
        "请接手另一个代理在此工作文件夹中进行的工作。\n\n它收到的指令（从旧到新）：\n{asked}\n\n它的交接说明：\n{note}\n\n有更改的文件：\n{files}\n\n与基准的差异：\n~~~~diff\n{patch}\n~~~~",
        "Continúa el trabajo que otro agente estaba haciendo en esta carpeta de trabajo.\n\nLas instrucciones que recibió (de la más antigua a la más reciente):\n{asked}\n\nSu nota de traspaso:\n{note}\n\nArchivos modificados:\n{files}\n\nDiff respecto a la base:\n~~~~diff\n{patch}\n~~~~",
        "Assuma o trabalho que outro agente estava fazendo nesta pasta de trabalho.\n\nAs instruções que ele recebeu (da mais antiga para a mais recente):\n{asked}\n\nSua nota de passagem:\n{note}\n\nArquivos alterados:\n{files}\n\nDiff em relação à base:\n~~~~diff\n{patch}\n~~~~",
        "Prenez la suite du travail qu'un autre agent effectuait dans ce dossier de travail.\n\nLes instructions qu'il a reçues (de la plus ancienne à la plus récente) :\n{asked}\n\nSa note de passation :\n{note}\n\nFichiers modifiés :\n{files}\n\nDiff par rapport à la base :\n~~~~diff\n{patch}\n~~~~",
        "이 작업 폴더에서 다른 에이전트가 하던 작업을 이어서 진행하세요.\n\n지금까지 받은 지시(오래된 순):\n{asked}\n\n이전 에이전트의 인계 메모:\n{note}\n\n변경된 파일:\n{files}\n\n기준과의 차이:\n~~~~diff\n{patch}\n~~~~",
        "Продолжите работу другого агента в этой рабочей папке.\n\nПолученные инструкции (от старых к новым):\n{asked}\n\nЗаметка предыдущего агента:\n{note}\n\nИзменённые файлы:\n{files}\n\nРазница с базовой версией:\n~~~~diff\n{patch}\n~~~~"
    );
    if cut {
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
    text += &plyfold_i18n::tr!(
        "\n\nまずファイルの今の状態を確かめ、残っている作業を続けてください。残りがなければ、そう伝えてください。",
        "\n\nFirst check the files as they are now, then carry on with what is left. If nothing is left, say so.",
        "\n\n请先确认文件的当前状态，然后继续完成剩余的工作。如果没有剩余工作，请直接说明。",
        "\n\nPrimero comprueba el estado actual de los archivos y luego continúa con lo que queda. Si no queda nada, indícalo.",
        "\n\nPrimeiro verifique os arquivos como estão agora e depois continue com o que falta. Se não faltar nada, informe.",
        "\n\nVérifiez d'abord l'état actuel des fichiers, puis poursuivez ce qu'il reste à faire. S'il ne reste rien, dites-le.",
        "\n\n먼저 현재 파일들을 확인합니다. 그 후 남은 파일들로 작업을 계속합니다. 남은 파일이 없다면, 그렇게 말하세요.",
        "\n\nСначала проверим файлы на текущем состоянии. После этого продолжим с тем, что осталось. Если ничего не осталось, то скажем об этом."
    );
    text
}

/// Copy a conversation's files (those named after its id) between two profiles' data directories, at the same
/// relative paths. Links are not followed and nothing outside `from` is read
fn copy_conversation(from: &Path, to: &Path, acp_session_id: &str) -> std::io::Result<usize> {
    fn walk(dir: &Path, depth: usize, found: &mut Vec<PathBuf>, id: &str) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let Ok(kind) = entry.file_type() else { continue };
            let path = entry.path();
            if kind.is_dir() && depth < 6 {
                walk(&path, depth + 1, found, id);
            } else if kind.is_file() && entry.file_name().to_string_lossy().contains(id) {
                found.push(path);
            }
        }
    }
    // An id short enough to match unrelated names would copy the wrong files
    if acp_session_id.len() < 8 || acp_session_id.contains(['/', '\\']) {
        return Ok(0);
    }
    let mut found = Vec::new();
    walk(from, 0, &mut found, acp_session_id);
    for src in &found {
        let rel = src.strip_prefix(from).map_err(std::io::Error::other)?;
        let dest = to.join(rel);
        if let Some(parent) = dest.parent() {
            std::fs::create_dir_all(parent)?;
        }
        std::fs::copy(src, &dest)?;
    }
    Ok(found.len())
}

/// Keep the main agent's background tasks (async tasks other than turns) that are still running
fn track_task(live: &Live, update: &Value) {
    let Some(task) = update["asyncTaskId"].as_str().filter(|t| !t.is_empty()) else { return };
    let running = match update["sessionUpdate"].as_str() {
        Some("async_task_spawned") => update["taskType"] != "turn",
        Some("async_task_state_update") => match update["state"].as_str() {
            Some("completed" | "failed" | "stopped") => false,
            Some("running" | "paused") => live.autonomous_turn.lock().unwrap().as_deref() != Some(task),
            _ => return,
        },
        _ => return,
    };
    let mut tasks = live.tasks.lock().unwrap();
    if running {
        tasks.insert(task.to_string());
    } else {
        tasks.remove(task);
    }
}

/// A turn the agent starts without a prompt arrives as an async task of type "turn" (claude-agent-acp's autonomous
/// turns), and its end as that task's terminal state. Treat it as a turn: working with the turn clock running, then a
/// turn end, so the window shows what is going on and queued messages wait for it
fn autonomous_turn(inner: &Arc<Inner>, id: &str, live: &Live, update: &Value) {
    let task = update["asyncTaskId"].as_str().unwrap_or_default();
    match update["sessionUpdate"].as_str() {
        Some("async_task_spawned") if update["taskType"] == "turn" && !task.is_empty() => {
            // A prompted turn already shows as one
            if live.in_turn.swap(true, Ordering::SeqCst) {
                return;
            }
            *live.autonomous_turn.lock().unwrap() = Some(task.to_string());
            let clock = TurnClock::new();
            live.info.lock().unwrap().live = Some(clock.live());
            *live.clock.lock().unwrap() = Some(clock);
            live.turn_text.lock().unwrap().clear();
            inner.set_status(id, SessionStatus::Working);
            emit_info(inner, id, live);
            live.watchdog_changed.notify_one();
        }
        Some("async_task_state_update") if !task.is_empty() => {
            let state = update["state"].as_str();
            if !matches!(state, Some("completed" | "failed" | "stopped")) {
                return;
            }
            {
                let mut current = live.autonomous_turn.lock().unwrap();
                if current.as_deref() != Some(task) {
                    return;
                }
                *current = None;
            }
            live.in_turn.store(false, Ordering::SeqCst);
            live.watchdog_changed.notify_one();
            finish_turn(inner, id, live, &Value::Null);
            let (stop_reason, error) = match state {
                Some("failed") => (None, Some(update["summary"].as_str().unwrap_or("The turn failed").to_string())),
                Some("stopped") => (Some("cancelled".to_string()), None),
                _ => (Some("end_turn".to_string()), None),
            };
            inner.emit(EngineEvent::TurnEnded { session_id: id.to_string(), stop_reason, error, limited: false });
            if !live.closing.load(Ordering::SeqCst) {
                inner.set_status(id, SessionStatus::Idle);
            }
        }
        _ => {}
    }
}

/// The agent has stopped: its mailbox token is no use any more. Only this agent's token goes, so a newer agent of the
/// same session (reopened meanwhile) keeps its own
/// End a session's agent that has been taken out of the live map
async fn stop_agent(inner: &Inner, id: &str, live: &Live) {
    live.closing.store(true, Ordering::SeqCst);
    live.watchdog_changed.notify_one();
    release_mailbox(inner, id, live);
    live.client.shutdown().await;
}

fn release_mailbox(inner: &Inner, id: &str, live: &Live) {
    let Some(token) = live.mailbox_token.lock().unwrap().take() else { return };
    if let Some(mailbox) = inner.mailbox.read().unwrap().as_ref() {
        mailbox.forget(id, Some(&token));
    }
}

/// Reading the folder before or after a turn gives up after this long (the turn's changes are then not shown)
const TURN_TREE_TIMEOUT: Duration = Duration::from_secs(3);

/// The folder a turn's changes are read from: the session's worktree, or the folder it works in directly. None for
/// conversations and side chats
fn turn_dir(inner: &Inner, id: &str) -> Option<PathBuf> {
    let rec = inner.store.get_session(id).ok()?;
    if rec.chat || rec.side_of.is_some() {
        return None;
    }
    rec.worktree_path.or(rec.repo_path).map(PathBuf::from)
}

/// The folder as a git tree, or None when it is not in a repository or takes too long to read
async fn turn_tree(dir: Option<PathBuf>) -> Option<String> {
    let dir = dir?;
    let task = tokio::task::spawn_blocking(move || plyfold_worktree::turns::tree(&dir).ok());
    tokio::time::timeout(TURN_TREE_TIMEOUT, task).await.ok()?.ok()?
}

/// Note what a turn changed: kept in the session's log (so the transcript shows it after a restart) and sent to the
/// window. The trees are kept from git gc for as long as the session exists
async fn record_turn_changes(inner: &Arc<Inner>, id: &str, dir: PathBuf, before: String, after: String) {
    let session = id.to_string();
    let (b, a) = (before.clone(), after.clone());
    let counted = tokio::task::spawn_blocking(move || {
        let diff = plyfold_worktree::turns::changes(&dir, &b, &a, false, Default::default()).ok()?;
        let _ = plyfold_worktree::turns::keep(&dir, &session, &[&b, &a]);
        let added: u64 = diff.files.iter().map(|f| f.added as u64).sum();
        let removed: u64 = diff.files.iter().map(|f| f.removed as u64).sum();
        Some((diff.files.len(), added, removed))
    })
    .await;
    let Ok(Some((files, added, removed))) = counted else { return };
    if files == 0 {
        return;
    }
    let changes = serde_json::json!({ "before": before, "after": after, "files": files, "added": added, "removed": removed });
    let _ = inner.store.append_event(id, EventKind::TurnChanges, &changes.to_string());
    let mut update = changes;
    update["sessionUpdate"] = Value::from("plyfold_turn_changes");
    inner.emit(EngineEvent::Update { session_id: id.into(), update });
}

fn finish_turn(inner: &Inner, id: &str, live: &Live, usage: &Value) {
    let Some(clock) = live.clock.lock().unwrap().take() else { return };
    live.info.lock().unwrap().finish_turn(clock.finish(usage));
    emit_info(inner, id, live);
}

#[cfg(test)]
mod limit_tests {
    use super::*;

    #[test]
    fn a_limit_is_told_from_an_answer_about_limits() {
        assert!(hit_limit(r#"API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}"#, true));
        assert!(hit_limit("Claude AI usage limit reached|1767225600", true));
        assert!(hit_limit("5-hour limit reached ∙ resets 3pm", true));
        assert!(hit_limit("Credit balance is too low", false));
        assert!(!hit_limit("I added a rate limit to the login route, so a client gets 429 after 10 tries.", true));
        assert!(!hit_limit(&format!("API Error: 429 rate_limit_error {}", "x".repeat(700)), true));
        assert!(!hit_limit("connection reset by peer", false));
    }

    #[test]
    fn a_conversation_is_copied_by_its_id_without_following_links() {
        let base = std::env::temp_dir().join(format!("plyfold-copy-conv-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (from, to) = (base.join("a"), base.join("b"));
        let sid = "0f6c1d2e-aaaa-bbbb-cccc-1234567890ab";
        std::fs::create_dir_all(from.join("projects/-w-repo")).unwrap();
        std::fs::write(from.join(format!("projects/-w-repo/{sid}.jsonl")), "conv").unwrap();
        std::fs::write(from.join("projects/-w-repo/other.jsonl"), "other").unwrap();
        assert_eq!(copy_conversation(&from, &to, sid).unwrap(), 1);
        assert_eq!(std::fs::read_to_string(to.join(format!("projects/-w-repo/{sid}.jsonl"))).unwrap(), "conv");
        assert!(!to.join("projects/-w-repo/other.jsonl").exists());
        assert_eq!(copy_conversation(&from, &to, "short").unwrap(), 0, "an id that would match too much is refused");
        #[cfg(unix)]
        {
            let outside = base.join("outside");
            std::fs::create_dir_all(&outside).unwrap();
            std::fs::write(outside.join(format!("{sid}.secret")), "no").unwrap();
            std::os::unix::fs::symlink(&outside, from.join("linked")).unwrap();
            copy_conversation(&from, &to, sid).unwrap();
            assert!(!to.join("linked").exists(), "a linked directory is not followed");
        }
    }
}

#[cfg(test)]
mod background_tests {
    use super::{VerdictRun, background_session, review_prompt, verdict_prompt};
    use plyfold_worktree::Diff;

    #[test]
    fn the_verdict_request_carries_every_run() {
        let run = |label: &str, patch: &str| VerdictRun {
            label: label.into(),
            branch: format!("plyfold/{label}"),
            facts: "time 3s".into(),
            diff: Diff { files: vec![], patch: patch.into() },
        };
        let text = verdict_prompt("add a flag", &[run("claude", "+a"), run("codex", "+b")], Some("Check tests"));
        for needle in ["add a flag", "claude", "codex", "plyfold/codex", "time 3s", "+a", "+b", "Check tests"] {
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

    #[test]
    fn reads_the_id_of_a_session_running_in_the_background() {
        let msg = "Internal error: Error: That session is running in the background (a2a3006e). Run `claude attach a2a3006e` to open it";
        assert_eq!(background_session(msg).as_deref(), Some("a2a3006e"));
        assert_eq!(background_session("That session is running in the background").as_deref(), Some(""));
        assert_eq!(background_session("Resource not found"), None);
    }
}

#[cfg(test)]
mod policy_tests {
    use super::*;

    #[test]
    fn an_edit_named_only_in_its_input_is_judged_by_that_path() {
        use plyfold_store::Access;
        let root = std::env::temp_dir().join(format!("plyfold-edit-locations-{}", std::process::id()));
        std::fs::create_dir_all(root.join("src")).unwrap();
        let roots = [root.clone()];
        // What Claude Code sends for an edit: the kind from its tool_call, the file only in rawInput
        let edit = |path: &str| serde_json::json!({ "toolCall": { "title": "Edit src/a.rs", "kind": "edit", "rawInput": { "file_path": path } } });
        let inner = root.join("src/a.rs").display().to_string();
        assert!(workflow_allows(Access::Edit, &edit(&inner), &roots));
        assert!(workflow_allows(Access::Commands, &edit("src/a.rs"), &roots), "a relative path is read from the workspace");
        assert!(!workflow_allows(Access::Read, &edit(&inner), &roots));
        assert!(!workflow_allows(Access::Edit, &edit("/etc/hosts"), &roots));
        assert!(!workflow_allows(Access::Edit, &edit("../outside.rs"), &roots));
        assert!(!workflow_allows(Access::Edit, &serde_json::json!({ "toolCall": { "kind": "edit" } }), &roots), "no path, no edit");
        assert!(chat_auto_allows(&edit(&inner), &roots));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn session_message_tools_skip_the_agents_own_prompt() {
        let call = |name: &str| serde_json::json!({ "toolCall": { "name": name, "kind": "other" } });
        assert!(is_mailbox_message_tool(&call("mcp__plyfold-mailbox__send_message")));
        assert!(is_mailbox_message_tool(&call("mcp__plyfold-mailbox__list_sessions")));
        assert!(is_mailbox_message_tool(&call("plyfold_mailbox/send_message")));
        assert!(!is_mailbox_message_tool(&call("mcp__plyfold-mailbox__delegate")));
        assert!(!is_mailbox_message_tool(&call("mcp__plyfold-mailbox__run_workflow")));
        assert!(!is_mailbox_message_tool(&call("mcp__other__send_message")));
        let titled = serde_json::json!({ "toolCall": { "title": "mcp__plyfold-mailbox__send_message", "kind": "other" } });
        assert!(is_mailbox_message_tool(&titled));
        // What Claude Code sends: no name, a "server: tool" title
        let claude = serde_json::json!({ "toolCall": { "title": "plyfold-mailbox: send_message", "rawInput": { "session": "s2", "text": "hi" } } });
        assert!(is_mailbox_message_tool(&claude));
        let run = serde_json::json!({ "toolCall": { "name": "mcp__plyfold-mailbox__send_message", "kind": "execute" } });
        assert!(!is_mailbox_message_tool(&run));
    }
    use serde_json::json;

    #[test]
    fn artifact_workspaces_sit_beside_open_artifact_home_unless_one_in_it_holds_artifacts() {
        let dir = std::env::temp_dir().join(format!("plyfold-ws-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let new = artifact_workspace(&dir, "s1");
        assert_eq!(new, dir.join("open-artifact-workspaces").join("s1"));
        assert!(!new.starts_with(dir.join("open-artifact")));
        // An empty folder left by an earlier version is not used
        std::fs::create_dir_all(dir.join("open-artifact").join("workspaces").join("s2")).unwrap();
        assert_eq!(artifact_workspace(&dir, "s2"), dir.join("open-artifact-workspaces").join("s2"));
        std::fs::create_dir_all(dir.join("open-artifact").join("workspaces").join("s2").join("artifacts")).unwrap();
        assert_eq!(artifact_workspace(&dir, "s2"), dir.join("open-artifact").join("workspaces").join("s2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn recognizes_open_artifact_mcp_tools() {
        for call in [
            json!({"toolCall": {"name": "Artifact", "kind": "other"}}),
            json!({"toolCall": {"name": "ArtifactData", "kind": "other"}}),
            json!({"toolCall": {"name": "ArtifactComments", "kind": "other"}}),
            json!({"toolCall": {"_meta": {"claudeCode": {"toolName": "mcp__open-artifact__Artifact"}}}}),
            json!({"toolCall": {"name": "open-artifact/Artifact"}}),
            json!({"toolCall": {"title": "open-artifact: Artifact"}}),
        ] {
            assert!(is_artifact_tool(&call), "expected artifact tool: {call}");
        }
        for call in [
            json!({"toolCall": {"name": "Bash", "rawInput": {"command": "echo Artifact"}}}),
            json!({"toolCall": {"name": "Artifact", "rawInput": {"command": "rm -rf /"}}}),
            json!({"toolCall": {"name": "mcp__other__Artifact"}}),
            json!({"toolCall": {"title": "Edit Artifact.tsx"}}),
        ] {
            assert!(!is_artifact_tool(&call), "must not match: {call}");
        }
    }

    #[test]
    fn command_metadata_takes_precedence_over_the_declared_kind() {
        for key in ["command", "cmd", "commandLine", "cmdline", "command_line", "argv"] {
            let call = json!({"toolCall": {"kind": "read", "rawInput": {"command": null, (key): ["pwd"]}}});
            assert_eq!(effective_kind(&call), Some("execute"));
        }
        let shell = json!({"toolCall": {"kind": "fetch", "name": "Bash"}});
        assert_eq!(effective_kind(&shell), Some("execute"));
        let read = json!({"toolCall": {"kind": "read", "rawInput": {"file_path": "notes.txt"}}});
        assert_eq!(effective_kind(&read), Some("read"));
    }
}

#[cfg(test)]
mod cleanup_tests {
    use super::*;

    fn session(engine: &Engine, title: &str) -> SessionRecord {
        engine
            .inner
            .store
            .create_session(plyfold_store::NewSession {
                title: title.into(),
                profile: "mock".into(),
                agent: "mock".into(),
                repo_path: None,
                worktree_path: None,
                branch: None,
                base_ref: None,
                side_of: None,
                chat: false,
                review: false,
                model: None,
                effort: None,
                delegate_of: None,
            })
            .unwrap()
    }

    #[tokio::test]
    async fn deleting_a_session_drops_what_the_engine_kept_for_it() {
        let dir = std::env::temp_dir().join(format!("plyfold-cleanup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let engine = Engine::open(EngineOptions {
            state_dir: dir.clone(),
            data_dir: None,
            config: plyfold_profile::Config::from_toml("").unwrap(),
            secrets: Arc::new(plyfold_profile::MemoryStore::default()),
            stall_after: Duration::from_secs(60),
        })
        .unwrap();
        engine.enable_session_mailbox(PathBuf::from("plyfold")).await.unwrap();
        let (gone, kept) = (session(&engine, "gone"), session(&engine, "kept"));
        for id in [&gone.id, &kept.id] {
            let inner = &engine.inner;
            inner.approval_modes.lock().unwrap().insert(id.clone(), ApprovalMode::Auto);
            inner.reviews.lock().unwrap().insert(id.clone(), ReviewState::default());
            inner.tool_tallies.lock().unwrap().insert(id.clone(), Default::default());
            assert!(inner.mailbox.read().unwrap().as_ref().unwrap().server(id, Policy::Coding).is_some());
        }

        engine.delete_session(&gone.id, false).await.unwrap();

        let inner = &engine.inner;
        let mailbox = inner.mailbox.read().unwrap();
        let mailbox = mailbox.as_ref().unwrap();
        assert!(!inner.approval_modes.lock().unwrap().contains_key(&gone.id));
        assert!(!inner.reviews.lock().unwrap().contains_key(&gone.id));
        assert!(!inner.tool_tallies.lock().unwrap().contains_key(&gone.id));
        assert!(!mailbox.knows(&gone.id));
        // Other sessions keep theirs
        assert!(inner.approval_modes.lock().unwrap().contains_key(&kept.id));
        assert!(inner.reviews.lock().unwrap().contains_key(&kept.id));
        assert!(inner.tool_tallies.lock().unwrap().contains_key(&kept.id));
        assert!(mailbox.knows(&kept.id));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
