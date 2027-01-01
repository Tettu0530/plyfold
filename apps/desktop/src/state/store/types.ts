// The shape of the UI state and of what is in it

import type { StoreApi } from "zustand";

import type {
  SessionRecord,
  SessionDetails,
  AgentForm,
  Category,
  SlashCommand,
  ApprovalMode,
  LiveTurn,
  ComparisonSummary,
  ProfileSummary,
  ProfileUsage,
  UltraRequest,
  KeptBranch,
  AppSettings,
  WorkflowRecord,
  PendingMail,
  QueuedTask,
  UltraRun,
} from "@/lib/types";
import type { Attached } from "@/lib/attachments";
import type { UltraForm } from "@/components/pane/ultraForm";
import type { SessionRecipient } from "@/lib/sessionAddress";
import type { ArtifactEvent } from "@/lib/api";
import type { Transcript, PendingPermission, TranscriptItem } from "../transcript";
import type { PaneTabs } from "../paneTabs";
import type { SubagentView } from "../subagentViews";
import type { SessionLayout } from "../sessionLayouts";
import type { ViewTab } from "../viewTabs";
import type { RecentFile } from "../recentFiles";
import type { Edge, LayoutNode } from "../layout";
import type { InfoCache } from "../infoCache";
import type { PrNews } from "@/lib/prNews";

/** An Ultra Workflow being asked for, with the files that go with its goal */
export type StartingUltra = UltraRequest & { attached?: Attached[] };

export interface BackgroundNotice {
  sessionId: string;
  taskId: string;
  at: number;
}

/** The checks of a session's PR ended, or it got a review (state/prWatch.ts) */
export interface PrNotice {
  sessionId: string;
  number: number;
  /** The PR's title */
  title: string;
  news: PrNews;
  at: number;
}

export type NotificationReadTarget =
  | { kind: "pr"; sessionId: string; about: PrNews["about"]; at: number }
  | { kind: "turn"; sessionId: string; at: number }
  | { kind: "background"; sessionId: string; taskId: string; at: number }
  | { kind: "attention"; sessionId: string; status: SessionRecord["status"]; at: number };

export interface SideChat {
  /** The fork's session id, once it has started */
  id: string | null;
  /** When the main conversation was copied (shown as the age of its context) */
  openedAt: number;
  error: string | null;
}

/** The find bar of one session. `active` indexes findMatches; `token` changes when the view should scroll to it */
export interface ConversationFind {
  sessionId: string;
  query: string;
  active: number;
  token: number;
}

export interface SessionView {
  record: SessionRecord;
  info: SessionDetails | null;
  transcript: Transcript;
  permissions: PendingPermission[];
  forms: AgentForm[];
  /** Whether the conversation has been loaded from the log */
  historyLoaded: boolean;
  /** Why the conversation could not be read, until it is read again */
  historyError?: string | null;
  /** The conversation from before the context was reset is loaded too */
  whole?: boolean;
  lastError: string | null;
  sendingFirstPrompt?: boolean;
  /** The first prompt, shown while the agent starts, until the engine has recorded it */
  startingPrompt?: TranscriptItem;
  /** The Ultra Workflow this session is started for: its screen shows until the request is recorded */
  startingUltra?: StartingUltra;
  /** A stopped session is being reopened to take a prompt */
  reopening?: boolean;
  /** model / effort / mode chosen while the agent wasn't running (applied right after the next start) */
  pending: Partial<Record<Category, string>>;
  /** Slash commands from the session's log (used while the agent isn't running) */
  commands?: SlashCommand[];
  /** The main agent's last message has ended (usage arrived) and it has sent nothing since */
  quiet?: boolean;
}

/** A session not started yet (opens empty in a pane) */
export interface Draft {
  profile: string | null;
  repo: string;
  worktree: boolean;
  /** The branch a worktree starts from; null or absent: the remote's default branch (see StartBranches.default) */
  base?: string | null;
  /** An everyday conversation instead of work in a repository */
  chat: boolean;
  /** Approval mode chosen before starting a conversation (defaults to ask) */
  approvalMode?: ApprovalMode;
  /** model / effort / mode chosen before starting (applied right after start) */
  choices: Partial<Record<Category, string>>;
  /** Comparing: the profiles that each get the same prompt in a worktree of their own (null: one session) */
  compare?: string[] | null;
  /** Comparing: the model / effort / mode chosen for each profile (applied to that profile's session right after start) */
  compareChoices?: Record<string, Partial<Record<Category, string>>>;
  /** `error` is from starting the agent, not from preparing the session */
  agentFailed?: boolean;
  retryInput?: { text: string; attachments: Attached[]; recipients?: SessionRecipient[] };
  /** The first prompt, shown in place of the draft while the session starts */
  startingPrompt?: TranscriptItem;
  /** The same for an Ultra Workflow, whose screen shows instead of a conversation */
  startingUltra?: StartingUltra;
  /** What was filled in for an Ultra Workflow that could not start, to try again */
  ultraForm?: UltraForm;
  busy: boolean;
  error: string | null;
}

/** A file to show in a session's Files view (from quick open), with the line to bring into view */
export interface FileTarget {
  /** Relative to the session's working folder, with `/` */
  rel: string;
  line?: number;
  /** Incremented on each request, so the same file can be asked for again */
  seq: number;
}

export interface FilePage {
  path: string;
  /** 1-based starting line number from `#L10` */
  line?: number;
  /** 1-based inclusive ending line number from `#L10-L20` */
  endLine?: number;
  /** Incremented on each navigation so re-clicking a link re-scrolls to the target line */
  navSeq: number;
}

export interface PreviewPage {
  url: string;
  /** Origin of the pane */
  anchor: string;
}

export interface ArtifactPage {
  /** Currently open local Open Artifact URL (the library root `/` or an editor `/a/art_...`) */
  url: string;
  /** Local root URL of the Open Artifact library (`http://127.0.0.1:<port>/`) */
  libraryUrl: string;
  /** Whether the pane started from the library (determines if editor close returns to library or closes the pane) */
  fromLibrary: boolean;
  /** Origin of the pane */
  anchor: string;
}

/** Instruction sent mid-turn */
export interface Queued {
  key: string;
  text: string;
  attachments: Attached[];
  /** Being edited: it is not sent (nor anything after it) until the edit is saved or cancelled */
  editing?: boolean;
  /** "Send now" was chosen mid-turn: the turn is being stopped, and this goes out as soon as it has */
  now?: boolean;
  /** The agent might already have received this message, so it needs an explicit resend */
  deliveryUncertain?: boolean;
  /** This request needs a separate turn after the current work finishes */
  ownTurn?: boolean;
}

export type SessionSidePanel =
  | { tab: "diff" }
  | { tab: "git" }
  | { tab: "subagent"; subagentId: string | null }
  | { tab: "files" }
  | { tab: "plan" }
  | { tab: "shells" }
  | { tab: "sideChat" }
  | { tab: "review" }
  /** Workflows: one of them (null: the list), and one of its sessions opened from it */
  | { tab: "workflow"; workflowId: string | null; sessionId: string | null };

export interface State extends PaneTabs {
  sessions: Record<string, SessionView>;
  liveTurns: Record<string, LiveTurn>;
  /** Session metadata decoupled from high-frequency transcript updates (only changes when a session record is added, removed, or edited). */
  records: Record<string, SessionRecord>;
  /** Pending permissions and forms by session, decoupled from high-frequency transcript updates. */
  pending: Record<string, { permissions: PendingPermission[]; forms: AgentForm[] }>;
  /** Child subagents keyed by pane id (`subagent:<parentId>:<subagentId>`). */
  subagents: Record<string, SubagentView>;
  /** Ordered child subagent pane ids per parent session id. */
  subagentsByParent: Record<string, string[]>;
  /** Right-hand companion subpanel open inside each session pane, keyed by session id. */
  sidePanels: Record<string, SessionSidePanel>;
  /** Open or switch the right-hand companion subpanel inside a session pane. */
  openSidePanel: (sessionId: string, panel: SessionSidePanel) => void;
  /** Close the right-hand companion subpanel for a session pane. */
  closeSidePanel: (sessionId: string) => void;
  /** The working view saved for each session not on screen (see state/sessionLayouts.ts) */
  sessionLayouts: Record<string, SessionLayout>;
  /** The session whose working view is on screen, as last opened from the sidebar or the jump palette */
  viewOwner: string | null;
  /**
   * Open a session the way the sidebar does: as a tab of the active pane, or where it is open already, in this view or
   * another. An empty pane that was split off takes it from another view
   */
  /** `itself`: its conversation, also when an Ultra Workflow is listed in its place */
  switchToSession: (id: string, itself?: boolean) => Promise<void>;
  /** Put a session, with its companion tabs, in a view of its own */
  openInNewView: (id: string) => Promise<void>;
  /** The views open as tabs in the title bar (see state/viewTabs.ts); the one with `view: null` is on screen */
  viewTabs: ViewTab[];
  /** Open an empty view after the one on screen, ready to be filled. One that is empty already is used as it is */
  openEmptyView: () => void;
  /** Put the view on screen away and bring another one back */
  showView: (viewId: string) => void;
  /** Close a view. Its sessions stay in the sidebar, and opening one brings the view back */
  closeView: (viewId: string) => void;
  closeOtherViews: (viewId: string) => void;
  /** Name a view; an empty name goes back to the names of its sessions */
  renameView: (viewId: string, name: string) => void;
  /** Reorder the tabs in the title bar: put a view before another one, or last (null) */
  moveView: (viewId: string, before: string | null) => void;
  /** Move a session, with its companion tabs, into another view, beside what is there */
  moveToView: (id: string, viewId: string) => void;
  /** Files opened lately, newest first */
  recentFiles: RecentFile[];
  /** Note a file opened in a session's file explorer or from a link */
  noteRecentFile: (path: string, session: string | null) => void;
  /** Open a child subagent (by default in the parent session's right subpanel, or in an explicit pane slot). */
  openSubagent: (parentId: string, subagentId: string, slot?: number) => void;
  /** Cancel a running child subagent without cancelling its parent turn. */
  cancelSubagent: (parentId: string, subagentId: string) => Promise<void>;
  sendToSession: (from: string, to: string, text: string, attachments: Attached[]) => Promise<string | null>;
  /**
   * Send a message addressed with @: to each session in a turn of its own, and to the profiles together. `text` is the
   * message as written; `body` what follows the addresses when it is not simply the rest of it. The error, if any
   */
  sendTo: (from: string, recipients: SessionRecipient[], text: string, attachments: Attached[], body?: string) => Promise<string | null>;
  drafts: Record<string, Draft>;
  previews: Record<string, PreviewPage>;
  artifacts: Record<string, ArtifactPage>;
  filePages: Record<string, FilePage>;
  /** The session that judged a comparison, by run group (kept on this machine, so the answer is found again) */
  verdicts: Record<string, string>;
  /** The runs each verdict was asked about, in the order they were numbered for it (by verdict session) */
  verdictRuns: Record<string, string[]>;
  setVerdict: (group: string, session: string, runs: string[]) => void;
  comparisonSummaries: Record<string, ComparisonSummary>;
  setComparisonSummary: (group: string, summary: ComparisonSummary) => void;
  /** Open a web page in a pane (a free one, or one more pane) */
  openPreview: (url: string, anchor: string) => void;
  setPreviewUrl: (id: string, url: string) => void;
  /** Open Open Artifact (library or a specific artifact) in its dedicated pane */
  openArtifact: (url: string, anchor: string, slot?: number) => void;
  /** Show an artifact page (the library or one artifact) in place of a browser tab */
  showArtifactIn: (tab: string, url: string) => void;
  /** Put the browser's start page in place of an artifact tab */
  showBrowserStart: (tab: string) => void;
  setArtifactUrl: (id: string, url: string, fromLibrary?: boolean) => void;
  /** Handle an event pushed from the Open Artifact harness bridge */
  applyArtifactEvent: (event: ArtifactEvent) => void;
  profiles: ProfileSummary[];
  /** Number of panes the layout shows */
  paneCount: number;
  focusedPane: number;
  searchOpen: boolean;
  /** The session whose files quick open (⌘P) searches, or null when it is closed */
  quickOpen: string | null;
  setQuickOpen: (sessionId: string | null) => void;
  /** The file each session's Files view was last asked to show */
  fileTargets: Record<string, FileTarget>;
  /** Open the session's Files view on one file */
  showInFiles: (sessionId: string, rel: string, line?: number) => void;
  /** In-pane find (⌘F) for one session, or null when the bar is closed */
  find: ConversationFind | null;
  ready: boolean;

  init: () => Promise<void>;
  /** Split the focused pane and focus the new, empty pane */
  splitFocused: (edge: Edge) => void;
  /** Make all panes in every split the same size */
  evenLayout: () => void;
  /** The pane layout (split tree); paneCount is the number of panes it shows */
  layout: LayoutNode;
  /** Resize the split at `path` (dragging a divider) */
  setSplitSizes: (path: number[], sizes: number[]) => void;
  /** Put a session (or nothing) in a new pane next to `target`. Returns the new slot */
  splitPane: (target: number, edge: Edge, id: string | null, from?: string) => number;
  /** Move a pane next to another one, or swap the two (edge "center") */
  movePane: (slot: number, target: number, edge: Edge | "center") => void;
  /** Remove a pane from the layout (its session stays in the sidebar) */
  removePane: (slot: number) => void;
  /** Put the cursor in the input of the session or draft in this pane (nothing for panes without one) */
  focusPaneInput: (slot: number) => void;
  sidebarOpen: boolean;
  toggleSidebar: () => void;
  sidebarWidth: number;
  setSidebarWidth: (px: number) => void;
  openInPane: (id: string, pane?: number, from?: string) => Promise<void>;
  selectTab: (id: string, slot: number) => void;
  dropTab: (id: string, slot: number, placement?: number | Edge) => void;
  closeTab: (slot: number, id: string) => void;
  closeTabs: (slot: number, ids: readonly string[]) => void;
  /** Open a new session draft in a free pane, optionally prefilled with a prompt */
  /** `pc`: the linked computer it is for (null or absent: this one) */
  /** `pc`: the computer it starts on (null: this one); without it, the one the sidebar shows */
  newDraft: (initialPrompt?: string, slot?: number, fresh?: boolean, pc?: string | null) => void;
  /** Start it on another computer, with the folder and profile used there last */
  moveDraft: (id: string, pc: string | null) => void;
  /** Per-profile usage over the last 30 days (shown on the new session screen). null until fetched */
  usage: ProfileUsage[] | null;
  loadUsage: () => Promise<void>;
  updateDraft: (id: string, patch: Partial<Draft>) => void;
  /** Start a draft as a real session (swapped in place in the same pane) */
  /** Start the draft's session (with a first prompt, if any); the new session's id, or null when it did not start */
  startDraft: (id: string, prompt: string, attachments?: Attached[], recipients?: SessionRecipient[], title?: string) => Promise<string | null>;
  /** Start the draft's session without a prompt and ask it for an Ultra Workflow, whose tab takes the draft's place */
  startUltraDraft: (id: string, request: UltraRequest, form: UltraForm, attachments?: Attached[]) => Promise<void>;
  closePane: (pane: number) => void;
  /** The changes or Git of a session: in its side panel where it is on screen, else (or `asPane`) in a pane. With `file`, that file's diff is shown */
  openDiff: (id: string, scope?: "working" | "session" | "git", file?: string, asPane?: boolean) => void;
  /** The file a diff pane was asked to show (by openDiff), until it has shown it */
  diffFile: { pane: string; path: string; seq: number } | null;
  /** Branches kept when their worktree was deleted, because they hold unmerged commits (shown until dismissed) */
  keptBranches: KeptBranch[];
  noteKeptBranches: (more: KeptBranch[]) => void;
  dismissKeptBranches: () => void;
  /** What one turn changed, next to the session */
  openTurnDiff: (id: string, before: string, after: string) => void;
  /** The files the session read or edited, as a pane beside it */
  openFiles: (id: string) => void;
  /** Open a local file (e.g. from a `file://` link) in a viewer pane, optionally jumping to a line range */
  openFile: (path: string, line?: number, endLine?: number) => void;
  /** Opens the session's terminal beside its pane. */
  openTerminal: (id: string, anchor?: string) => void;
  /** The comparison a session belongs to, as a pane beside it (it grows out of that session's compare button) */
  openCompare: (group: string, from: string) => void;
  /** An Ultra Workflow's own tab */
  openUltra: (sessionId: string, workflowId: string) => void;
  /** Start one session per chosen profile, each in a worktree of its own, with the same prompt, side by side */
  startCompare: (draftId: string, prompt: string, attachments?: Attached[]) => Promise<void>;
  /** Run a finished session's first instruction again with another profile (and model) in a new worktree, side by side with it */
  rerunSession: (id: string, profile: string, model?: string) => Promise<void>;
  /** Bumped after worktree operations (so panes refetch their diff counts) */
  diffVersion: number;
  bumpDiff: () => void;
  comparisonHistoryVersion: number;
  refreshComparisonHistory: () => void;
  /** Profiles screen (kept mounted during the close animation, like the diff screen) */
  profilesView: { closing: boolean } | null;
  settingsView: { closing: boolean } | null;
  /** Plugins screen. It covers the same area as the other screens, so opening one closes the others */
  pluginsView: boolean;
  /** Repositories screen, and the repository whose settings it shows (null: what goes for all of them) */
  reposView: { repo: string | null } | null;
  /** Plyfold Remote's screen */
  remoteView: boolean;
  /** Per-profile config options from the last session (used by drafts) */
  infoCache: InfoCache;
  effort: EffortPreferences;
  /** Sessions whose turn finished while unseen (cleared when opened in a pane). Value is the finish time */
  unread: Record<string, { at: number; error: boolean }>;
  backgroundNotices: BackgroundNotice[];
  prNotices: PrNotice[];
  /** List one, in place of an older one about the same */
  notePr: (notice: PrNotice) => void;
  readAttention: Record<string, { status: SessionRecord["status"]; at: number }>;
  markNotificationsRead: (targets: NotificationReadTarget[]) => void;
  openSettings: () => void;
  settings: AppSettings;
  saveSettings: (patch: Partial<AppSettings>) => Promise<void>;
  reloadSessions: () => Promise<void>;
  /** Move a session working in a folder directly to another folder (/cd); the error, if any */
  changeFolder: (id: string, path: string) => Promise<string | null>;
  openProfiles: () => void;
  openPlugins: () => void;
  /** `repo`: the path of the repository whose settings to show */
  openRepos: (repo?: string) => void;
  openRemote: () => void;
  /** To the panes, from whichever screen is open. Opening something in a pane goes there too */
  goHome: () => void;
  refreshProfiles: () => Promise<void>;
  focusPane: (pane: number) => void;
  setSearchOpen: (open: boolean) => void;
  /** Open the find bar, or close it if it is already open for this session */
  toggleFind: (sessionId: string) => void;
  /** Open the bar on a match (from ⌘K). `active` is an index into findMatches for this session */
  showFind: (sessionId: string, query: string, active: number) => void;
  setFindQuery: (query: string) => void;
  /** Move to another match. `count` is how many matches the open session has */
  stepFind: (delta: number, count: number) => void;
  closeFind: () => void;
  startSession: (args: { profile: string; repo: string; title: string; worktree: boolean; prompt?: string }) => Promise<void>;
  /** Fork into a new session. newWorktree is false only when the source agent is stopped */
  /** Hand the session over to another profile in the same workspace; the new session replaces it in its pane */
  handOver: (id: string, profile: string) => Promise<void>;
  forkSession: (id: string, newWorktree: boolean) => Promise<void>;
  /** Rewind to the person's message at `itemIndex`: a new session continues the conversation from just before it,
   * with the message back in its input. `files` also resets its worktree to the folder before that turn. The source
   * session is left as it is; a failure is noted on it */
  rewindSession: (id: string, itemIndex: number, files: boolean, attachments?: Attached[]) => Promise<void>;
  /** Fork at the agent's reply at `itemIndex`: each profile gets a new session that continues the conversation from
   * there, in a worktree holding the folder after that turn (the session's own profile when `profiles` is empty). With
   * one, `prompt` (when not blank) is sent as its first message; with several, they share a run group and get `prompt`
   * together, and the comparison opens. The source session is left as it is; a failure is noted on it */
  forkAtReply: (id: string, itemIndex: number, profiles: string[], prompt: string) => Promise<void>;
  /** Side chats, by the session they belong to. `id` is null while the fork starts */
  sideChats: Record<string, SideChat>;
  /** Open (or show again) the side chat of a session */
  openSideChat: (mainId: string) => Promise<void>;
  /**
   * Read what a profile's agent offers now, once per run of the app, when no session of it has reported yet. The
   * remembered options are what pickers show before a session starts; a CLI or provider update can add a model
   */
  refreshProfileOptions: (profile: string, again?: boolean) => void;
  /** Reading a profile's options from its agent: under way, or why the last try failed */
  optionReads: Record<string, { reading: boolean; error: string | null }>;
  /** Open the side chat and put a quote of an answer in its input, ready for a question about it */
  askSideChat: (mainId: string, answer: string) => Promise<void>;
  /** What the next message of a session replies to (in a side chat, the answer the question is about), by session id */
  quotes: Record<string, string>;
  setQuote: (id: string, text: string | null) => void;
  /** Quote a message, or a part of it, in the session's input */
  replyTo: (id: string, text: string) => void;
  /** Hide the side chat while keeping its conversation */
  closeSideChat: (mainId: string) => Promise<void>;
  /** Clear the side conversation and fork again from the main conversation */
  refreshSideChat: (mainId: string) => Promise<void>;
  /** Text to add to a session's input (an answer from its side chat); `n` makes each request distinct */
  composerInsert: { scope: string; text: string; n: number } | null;
  insertIntoComposer: (scope: string, text: string) => void;
  /** It is in the box now: one that is shown again does not take it a second time */
  insertTaken: (n: number) => void;
  /** Open a conversation the CLI already has. The draft pane is replaced by the new session */
  adoptCliSession: (draftId: string, acpSessionId: string, title: string) => Promise<void>;
  sendPrompt: (id: string, text: string, attachments?: Attached[]) => Promise<string | null>;
  /** Run `!command` in the session's folder. The output stays in the conversation view only */
  runShell: (id: string, command: string) => Promise<void>;
  stopShell: (run: number) => void;
  /** Send a finished shell run to the agent as the next instruction (queued mid-turn) */
  sendShellOn: (id: string, run: number) => void;
  /** Instructions sent mid-turn (sent in order once the turn ends) */
  queues: Record<string, Queued[]>;
  enqueue: (id: string, text: string, attachments: Attached[], ownTurn?: boolean) => void;
  /** Submit composer input, respecting a running turn and a pending steering acknowledgement */
  submitPrompt: (id: string, text: string, attachments?: Attached[]) => void;
  unqueue: (id: string, key: string) => void;
  /** Start or stop editing a queued message (cancelling keeps the text it had) */
  editQueued: (id: string, key: string, editing: boolean) => void;
  /**
   * Save an edited queued message, with the files and recipients it has now when given. If the agent is idle and it is
   * first, it goes now. The error, if any: the message is still being edited then
   */
  saveQueued: (id: string, key: string, text: string, now?: { attachments: Attached[]; recipients: SessionRecipient[] }) => Promise<string | null>;
  /** Send the first message of the queue if it is ready, optionally as an addition to the current turn */
  sendQueued: (id: string, duringTurn?: boolean) => void;
  /** Whether a folder is inside a git repository (checked once per folder; a missing entry is not known yet) */
  gitFolders: Record<string, boolean>;
  checkGitFolder: (path: string) => Promise<boolean>;
  /** Send this queued message first, stopping the current turn if one is running */
  sendQueuedNow: (id: string, key: string) => Promise<void>;
  /** Stop what the session is doing so a waiting message from another session goes in now */
  sendMailNow: (id: string, mail: string) => Promise<void>;
  /** Do not deliver a waiting message from another session */
  dropMail: (id: string, mail: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  respondPermission: (id: string, permissionId: string, optionId: string | null) => Promise<void>;
  setCategory: (id: string, category: Category, value: string) => Promise<void>;
  /** Go to the next mode, as ⇧⇥ in the message box does */
  switchMode: (id: string) => Promise<void>;
  /** Per-session approval mode for everyday chats and side chats (default "ask") */
  approvalModes: Record<string, ApprovalMode>;
  setApprovalMode: (id: string, mode: ApprovalMode) => Promise<void>;
  /** Workflows by id (loaded per session, then kept current by events) */
  workflows: Record<string, WorkflowRecord>;
  /** Workflow ids by the session that asked, so per-session lookups do not scan every workflow */
  workflowsBySession: Record<string, string[]>;
  /** Workflows seen failing while the app ran, and when: the inbox lists them until the person sets them aside */
  failedWorkflows: Record<string, number>;
  dismissFailedWorkflow: (id: string) => void;
  loadWorkflows: (sessionId: string) => Promise<void>;
  /** Every Ultra Workflow by id, as the sidebar lists it (see ultraRuns.ts) */
  ultraRuns: Record<string, UltraRun>;
  /** Read them again, from this computer or a linked one */
  loadUltraRuns: (pc?: string | null) => Promise<void>;
  renameUltra: (run: UltraRun, title: string) => Promise<void>;
  reopen: (id: string) => Promise<void>;
  renameSession: (id: string, title: string) => Promise<void>;
  /** Stop the agent (the log and worktree remain) */
  stopSession: (id: string) => Promise<void>;
  /** Stop an idle session's agent now, as the idle timer would (refused, with the reason, while work is going on) */
  suspendSession: (id: string) => Promise<void>;
  /** Restart the agent and reopen the same conversation, so it loads its MCP servers and settings again */
  restartSession: (id: string) => Promise<void>;
  /** Handoff notes on their way: null while the agent writes, then the note to check before the reset */
  handoffs: Record<string, string | null>;
  /** Have the agent write a handoff note, kept in `handoffs` until used or dropped */
  writeHandoff: (id: string) => Promise<void>;
  dropHandoff: (id: string) => void;
  /** The agent starts over with an empty context, given `handoff` with its next prompt */
  resetContext: (id: string, handoff?: string) => Promise<void>;
  /** Load the conversation from before the context was reset as well */
  showEarlier: (id: string) => Promise<void>;
  /** Delete along with the log. With removeWorktree, also delete the worktree and branch */
  /** Sessions whose prompt waits for a usage limit to lift, and when it goes out (ms) */
  resumes: Record<string, number>;
  /** Messages from other sessions that are waiting for the session to finish what it is doing */
  mail: Record<string, PendingMail[]>;
  /** Prompts waiting to start as sessions, first first */
  tasks: QueuedTask[];
  /** Put the draft's prompt in the queue instead of starting it now */
  queueTask: (draftId: string, prompt: string, attachments?: Attached[]) => Promise<boolean>;
  cancelTask: (id: string) => Promise<void>;
  /** Start a queued task now, whatever is running */
  startTaskNow: (id: string) => Promise<void>;
  /** Start queued tasks while fewer than max_parallel sessions are busy */
  pumpTasks: () => Promise<void>;
  /** Names given to repositories' sidebar groups (path → name) */
  repoNames: Record<string, string>;
  loadRepoNames: () => Promise<void>;
  /** Rename a repository's group ("" goes back to the folder's name) */
  renameRepoGroup: (path: string, name: string) => Promise<void>;
  /** Delete for good (from the trash) */
  removeSession: (id: string, removeWorktree: boolean) => Promise<KeptBranch | null>;
  /** Move to the trash: stops the agent and closes its panes; the record and worktree stay */
  trashSession: (id: string) => Promise<void>;
  restoreSession: (id: string) => Promise<void>;
  /** Pin, unpin and place sessions in the sidebar (each entry says whether it is pinned and its rank; null leaves it unplaced) */
  arrangeSessions: (updates: { id: string; pinned: boolean; rank: number | null }[]) => Promise<void>;
  /** Resolves to the branches kept because they hold unmerged commits */
  /** `computers`: whose trash; null is this one */
  emptyTrash: (removeWorktree: boolean, computers?: readonly (string | null)[]) => Promise<KeptBranch[]>;
}

export type EffortPreferences = { profiles: Record<string, string>; sessions: Record<string, string> };

export type SetState = StoreApi<State>["setState"];
export type GetState = StoreApi<State>["getState"];
