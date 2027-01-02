//! The Plyfold engine: ties together profiles, worktrees, ACP and the session log
//!
//! The UI (Tauri, etc.) talks only to this engine. State changes are delivered as [`EngineEvent`]s.
//! - A session (the record) and the agent process (the execution) are separate. Stopping the process keeps the record, and `reopen_session` resumes it
//! - Permission requests are forwarded to the UI, and the answer comes back through `respond_permission`
//! - If nothing arrives for a while during a turn, the session becomes `Stalled` (testing turned up agents that never finish)

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::Duration;

use plyfold_acp::schema::McpServerStdio;
use plyfold_profile::{Config, ProfileError, SecretStore};
use plyfold_store::{EventKind, SessionRecord, SessionStatus, Store};
use plyfold_worktree::Worktrees;
use tokio::sync::broadcast;

pub use plyfold_store::SessionStatus as Status;

mod adopt;
pub mod artifact_workspaces;
pub mod attach;
pub mod check;
mod combine;
pub mod compare_summary;
mod daily_limits;
pub mod delegate;
mod elicitation;
pub mod errand;
mod error;
mod events;
mod fork;
mod git;
mod handover;
pub mod hooks;
pub mod info;
mod launch;
mod lifecycle;
mod limits;
mod live;
pub mod mailbox;
mod options;
mod permissions;
mod plugin_api;
pub mod plugins;
pub mod prompt_file;
mod pump;
pub mod quota;
mod read_commands;
pub mod repos;
mod resume;
mod review;
pub mod rewind;
mod sessions;
pub mod setup;
mod side_tools;
mod subagents;
pub mod themes;
mod trust;
mod turn;
pub mod usage;
pub mod workflow;

pub use adopt::CliSession;
pub use artifact_workspaces::{Migrated, artifact_workspace, artifact_workspaces_root, legacy_artifact_workspaces_root, migrate_legacy_artifact_workspaces};
pub use attach::Attachment;
pub use elicitation::{FormAnswer, FormOutcome};
pub use error::CoreError;
pub use events::{ApprovalMode, EngineEvent, NoticeLevel, PermissionChoice, SubagentInfo, SubagentState};
pub use git::{DiffView, SyncOutcome};
pub use info::{Category, Choice, ConfigOption, Cost, LiveTurn, SessionInfo, TokenUsage, TurnStats};
pub use lifecycle::SuspendBlock;
pub use lifecycle::{EmptiedTrash, UnmergedBranch};
pub use permissions::Waiting;
pub use sessions::StartSession;
pub use trust::UntrustedRepo;
pub use usage::ProfileUsage;

use live::Live;
use plugin_api::FoundPlugins;
use resume::PendingResume;
use review::ReviewState;

/// Gets an agent ready the first time a session needs it (the desktop app downloads built-in agents that are binaries)
pub trait AgentProvisioner: Send + Sync {
    /// The name of the agent to download for this profile, if it is not there yet
    fn pending(&self, config: &Config, profile: &str) -> Option<String>;
    /// Download it. Returns the config to use from now on
    fn install(&self, profile: &str) -> Result<Config, String>;
}

/// How long a session stays in the trash before it is deleted at the next start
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
    /// The longest time Claude Code may give one command (0: its own limits)
    command_limit_ms: AtomicU64,
    perm_seq: AtomicU64,
    form_support: AtomicBool,
    background_task_support: AtomicBool,
    subagent_support: AtomicBool,
    /// Per reviewed session: what was last reviewed, and a review waiting for the reviewer to finish its turn
    reviews: Mutex<HashMap<String, ReviewState>>,
    /// Send a prompt again when the limit it hit lifts (Settings → Sessions)
    resume_after_limit: AtomicBool,
    /// Settings → Sessions: Claude Code's own subagents are swapped for Plyfold sessions (see options::delegate_meta)
    subagents_via_plyfold: AtomicBool,
    /// Per session: the prompt waiting for a limit to lift
    resumes: Mutex<HashMap<String, PendingResume>>,
    resume_seq: AtomicU64,
    /// Per session: Ask (default) vs Auto approval policy for everyday chats and side chats
    approval_modes: Mutex<HashMap<String, ApprovalMode>>,
    /// Workflows allowed and still running
    workflows: workflow::Registry,
    /// Work for other computers, and from them
    errands: Mutex<errand::Errands>,
    /// Tool calls counted so far, by session (a workflow's activity)
    tool_tallies: Mutex<HashMap<String, plyfold_store::ToolTally>>,
    /// Cached tool activity of finished workflow sessions, keyed by session with its last counted event id
    finished_activity: Mutex<HashMap<String, (i64, plyfold_store::ToolActivity)>>,
    /// A delegated session's last answer, by session, with the log position it was read at (see delegate::full_answer)
    answers: Mutex<HashMap<String, delegate::CachedAnswer>>,
    /// Sessions a running workflow started: what they may do, and the workflow. Plyfold answers their tool requests
    /// Sessions Plyfold answers for by access instead of asking the person: a workflow's sessions (with the workflow's
    /// id) and delegated sessions (None). Their mode stays the one that asks, so the answers apply
    workflow_access: Mutex<HashMap<String, (plyfold_store::Access, Option<String>)>>,
    /// Sessions whose running turn a plugin hook started: its end runs no turn_end hooks
    hook_prompts: Mutex<HashSet<String>>,
    /// Plugins found for a set of repositories, and when: sessions read them at every turn end
    plugin_cache: Mutex<HashMap<Vec<String>, FoundPlugins>>,
    /// Setup commands allowed per repository (see setup)
    approvals: setup::Approvals,
    /// Where each session's repository setup stands, in this run of the app
    setups: Mutex<HashMap<String, setup::SetupProgress>>,
    /// Sessions waiting for the person to allow or skip their repository's setup commands
    setup_answers: Mutex<HashMap<String, setup::PendingSetup>>,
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

    /// The session's workspace could not be made: say so on it and leave it in error
    fn workspace_failed(&self, id: &str, e: &dyn std::fmt::Display) {
        self.notice_err(
            id,
            plyfold_i18n::tr!(
                "ワークスペースを準備できません: {e}",
                "Cannot prepare the workspace: {e}",
                "无法准备工作区：{e}",
                "No se puede preparar el espacio de trabajo: {e}",
                "Não é possível preparar o espaço de trabalho: {e}",
                "Impossible de préparer l'espace de travail : {e}",
                "작업 공간을 준비할 수 없습니다: {e}",
                "Невозможно подготовить рабочую область: {e}"
            ),
        );
        self.set_status(id, SessionStatus::Error);
    }

    /// An everyday conversation's own folder
    fn chat_dir(&self, id: &str) -> PathBuf {
        self.data_dir.join("chats").join(id)
    }

    /// The agent a profile runs. A name that is not a profile is taken as an agent's own name
    fn agent_of(&self, profile: &str) -> String {
        self.config.read().unwrap().profiles.get(profile).map(|p| p.agent.clone()).unwrap_or_else(|| profile.to_string())
    }

    /// Whether the name is a profile or an agent
    fn profile_exists(&self, profile: &str) -> bool {
        let config = self.config.read().unwrap();
        config.profiles.contains_key(profile) || config.agents.contains_key(profile)
    }

    /// The agent of a profile that must exist
    fn known_agent(&self, profile: &str) -> Result<String, CoreError> {
        if !self.profile_exists(profile) {
            return Err(ProfileError::UnknownTarget(profile.into()).into());
        }
        Ok(self.agent_of(profile))
    }
}

/// Event-log notes around the history that session/load resends. The UI skips the updates between them
/// when it rebuilds a conversation from the log, and never shows these notes
pub use plyfold_store::{CONTEXT_RESET, REPLAY_BEGIN, REPLAY_END};

#[derive(Clone)]
pub struct Engine {
    inner: Arc<Inner>,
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
                approvals: setup::Approvals::new(&opts.state_dir),
                setups: Mutex::new(HashMap::new()),
                setup_answers: Mutex::new(HashMap::new()),
                state_dir: opts.state_dir,
                data_dir,
                live: Mutex::new(HashMap::new()),
                starting_turns: Mutex::new(HashSet::new()),
                checkouts: Mutex::new(HashSet::new()),
                tx: broadcast::channel(4096).0,
                stall_after_ms: AtomicU64::new(opts.stall_after.as_millis() as u64),
                suspend_after_ms: AtomicU64::new(0),
                command_limit_ms: AtomicU64::new(0),
                perm_seq: AtomicU64::new(0),
                form_support: AtomicBool::new(false),
                background_task_support: AtomicBool::new(false),
                subagent_support: AtomicBool::new(false),
                reviews: Mutex::new(HashMap::new()),
                resume_after_limit: AtomicBool::new(true),
                subagents_via_plyfold: AtomicBool::new(true),
                resumes: Mutex::new(HashMap::new()),
                resume_seq: AtomicU64::new(0),
                approval_modes: Mutex::new(HashMap::new()),
                workflows: Mutex::new(HashMap::new()),
                errands: Mutex::default(),
                tool_tallies: Mutex::new(HashMap::new()),
                finished_activity: Mutex::new(HashMap::new()),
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

    /// Current session info (None if the agent is not running)
    pub fn session_info(&self, id: &str) -> Option<SessionInfo> {
        let live = self.inner.live(id).ok()?;
        let mut info = live.info.lock().unwrap().clone();
        info.mode_locked = live.policy.locks_mode() || self.inner.workflow_access.lock().unwrap().contains_key(id);
        Some(info)
    }

    /// Change the no-response timeout, including for turns already in progress. Zero: never treated as unresponsive
    pub fn set_stall_after(&self, d: Duration) {
        self.inner.stall_after_ms.store(d.as_millis() as u64, Ordering::SeqCst);
        for live in self.inner.live.lock().unwrap().values() {
            live.watchdog_changed.notify_one();
        }
    }
}

/// True when a running session already uses this directory
fn workspace_in_use(inner: &Inner, dir: &str) -> bool {
    workspace_in_use_except(inner, dir, None)
}

/// True when a running session other than `except` already uses this directory
fn workspace_in_use_except(inner: &Inner, dir: &str, except: Option<&str>) -> bool {
    let running: Vec<String> = inner.live.lock().unwrap().keys().cloned().collect();
    // Side chats are read-only, so they never count as another agent editing the directory
    running.into_iter().filter(|other| Some(other.as_str()) != except).any(|other| {
        inner.store.get_session(&other).ok().filter(|r| r.side_of.is_none()).and_then(|r| r.worktree_path.or(r.repo_path)).is_some_and(|path| path == dir)
    })
}
