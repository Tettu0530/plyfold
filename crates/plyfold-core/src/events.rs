//! What the engine tells the UI: events, and the values they carry

use std::sync::Arc;

use plyfold_store::{SessionRecord, SessionStatus};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{FormOutcome, SessionInfo, info, mailbox};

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
        /// How the notice is shown (see NoticeLevel)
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
