// Types matching the serde shapes on the Rust side (plyfold-core / plyfold-store)
import type { AttachmentWire } from "./attachments";
import type { ThemeSetting } from "./theme";
import type { LangSetting } from "@/i18n";

export type SessionStatus = "starting" | "idle" | "working" | "awaiting_permission" | "stalled" | "error" | "closed" | "suspended";

/** The agent is not running: stopped, failed, or suspended after sitting idle (a prompt reopens it) */
export function isStopped(status: SessionStatus | undefined): boolean {
  return status === "closed" || status === "error" || status === "suspended";
}

export interface SessionRecord {
  id: string;
  title: string;
  profile: string;
  agent: string;
  repo_path: string | null;
  worktree_path: string | null;
  branch: string | null;
  base_ref: string | null;
  acp_session_id: string | null;
  status: SessionStatus;
  created_at: number;
  updated_at: number;
  /** A side chat: the session it was forked from (read-only, not listed, deleted when closed) */
  side_of?: string | null;
  /** The profile that reviews this session after each turn */
  reviewer?: string | null;
  /** A side session that reviews the session in side_of */
  review?: boolean;
  /** When it was moved to the trash (ms); trashed sessions stay out of the list until restored */
  trashed_at?: number | null;
  /** The port its dev servers get (PORT in the agent's environment) */
  port?: number | null;
  /** Sessions started together from one prompt to compare share this id */
  run_group?: string | null;
  /** An everyday conversation (no repository; it may look things up but not edit or run commands) */
  chat?: boolean;
  /** When it was pinned to the top of the sidebar (ms) */
  pinned_at?: number | null;
  /** Place in the sidebar's manual order (smaller is higher) */
  sort_rank?: number | null;
  /** Last configured model value for this session (restored when reopening) */
  model?: string | null;
  /** Last configured thought_level / effort value for this session (restored when reopening) */
  effort?: string | null;
  /** The session whose agent started this one through Plyfold's delegate tool */
  delegate_of?: string | null;
  /** The branch its worktree started from ("origin/main"), which it merges into; null for sessions from before it was kept */
  base_branch?: string | null;
  /** The session this one was rewound from: it carries on that conversation from an earlier message */
  rewound_from?: string | null;
  /** The session this one was forked from at one of its agent's replies: it carries on that conversation from there */
  forked_from?: string | null;
  /** The address of the PR linked to it by hand, in place of the one of its branch */
  linked_pr?: string | null;
}

/** A session branch kept when its worktree was deleted, because it holds commits found nowhere else */
export interface KeptBranch {
  branch: string;
  /** Commits on the branch that `against` lacks */
  commits: number;
  /** The branch's upstream, or the branch checked out in the original repository */
  against: string;
}

/** A session's branch and how many of its commits are not merged (what deleting it would keep the branch for) */
export interface UnmergedBranch extends KeptBranch {
  id: string;
}

export interface EmptiedTrash {
  deleted: string[];
  kept: KeptBranch[];
}

/** One exchange before the message a session is rewound to: what the person sent and the agent's last answer */
export interface RewindTurn {
  user: string;
  agent: string;
}

export type Category = "model" | "thought_level" | "mode" | "other";

export interface Choice {
  value: string;
  name: string;
  description?: string;
}

export interface ConfigOption {
  id: string;
  name: string;
  category: Category;
  current: string | null;
  choices: Choice[];
}

export interface TokenUsage {
  input: number;
  output: number;
  cached_read: number;
  cached_write: number;
  thought: number;
  total: number;
}

export interface TurnStats {
  usage: TokenUsage | null;
  elapsed_ms: number;
  ttft_ms: number | null;
  tokens_per_sec: number | null;
  estimated: boolean;
}

export interface LiveTurn {
  /** When the turn started (ms since the epoch), so the time taken keeps counting between updates */
  started_at_ms?: number;
  elapsed_ms: number;
  ttft_ms: number | null;
  streamed_chars: number;
  est_tokens_per_sec: number | null;
}

export interface SessionInfo {
  config: ConfigOption[];
  modes: Choice[];
  current_mode: string | null;
  context_used: number | null;
  context_size: number | null;
  cost: { amount: number; currency: string } | null;
  reported_model: string | null;
  last_turn: TurnStats | null;
  total: TokenUsage;
  live: LiveTurn | null;
  supports_steering?: boolean;
  /** A running command can be sent to the background */
  supports_background?: boolean;
  /** The mode stays as Plyfold set it (a side chat, reviewer, workflow or delegated session) */
  mode_locked?: boolean;
  /** Slash commands the agent offers (missing in info remembered by older versions) */
  commands?: SlashCommand[];
}

export type SessionDetails = Omit<SessionInfo, "live">;

export interface SlashCommand {
  name: string;
  description: string;
  hint: string | null;
  /** The plugin that adds it (absent for the agent's own commands) */
  plugin?: string;
  /** Plyfold's own command, handled here rather than sent to the agent (/cd) */
  local?: boolean;
}

export type PluginState = { kind: "loaded" } | { kind: "shadowed" } | { kind: "needs_approval" } | { kind: "invalid"; reason: string };

export interface PluginProvider {
  id: string;
  name: string;
  icon: string | null;
  endpoints: Record<string, string>;
  models?: { url: string } | null;
  usage?: { url: string } | null;
}

/** A plugin folder as Plyfold found it (see docs/plugins.md) */
export interface PluginInfo {
  id: string;
  name: string;
  version: string | null;
  description: string | null;
  scope: "user" | "repo";
  repo: string | null;
  dir: string;
  state: PluginState;
  hash: string;
  commands: { name: string; description: string; hint: string | null }[];
  providers: PluginProvider[];
  /** What its hooks may do: "git:read", "checks:run", "session:prompt", "notify", "network:<host>" */
  permissions: PluginPermission[];
  hooks: PluginHook[];
  /** Whether its hooks run (they can be turned off in Settings → Plugins) */
  hooks_enabled: boolean;
  /** Values its hooks send to the hosts they may reach (schema 4), kept in the keychain */
  secrets?: PluginSecret[];
  /** Lists it reads to start a session from, such as a tracker's issues (schema 5) */
  sources?: PluginSource[];
  /** Verification commands whose output it reads into counts and failures (schema 2) */
  reports?: { id: string; name: string; commands: string[] }[];
  /** Agents whose context breakdown it reads, with the command sent for it (schema 6) */
  context?: { agents: string[]; command: string }[];
  /** Color themes it adds (schema 7), with every color filled in: custom property to value */
  themes?: { id: string; name: string; scheme: "dark" | "light"; colors: Record<string, string> }[];
}

export interface PluginSource {
  id: string;
  name: string;
  script: string;
}

/** One item a plugin's source returned */
export interface SourceItem {
  id: string;
  title: string;
  url: string | null;
  body: string;
}

export interface PluginSecret {
  name: string;
  label: string;
  url: string | null;
}

/** `network:<host>` (schema 4) reaches one host over HTTPS */
export type PluginPermission = "git:read" | "checks:run" | "session:prompt" | "notify" | `network:${string}`;
export type HookEvent = "turn_end" | "before_merge" | "session_created" | "compare_end" | "permission_request" | "pr_create" | "branch_status";

/** A handler a plugin runs when something happens (schema 3) */
export interface PluginHook {
  on: HookEvent;
  script: string;
}

/** A `.plyfold-plugin` unpacked and checked, waiting to be installed */
/** An official plugin in the registry (crates/plyfold-host/src/plugin_registry.rs Listed) */
export interface RegistryPlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  /** SVG text */
  thumbnail: string | null;
  source_url: string;
  /** It needs a newer Plyfold */
  needs_newer: boolean;
}

export interface PackagePreview {
  token: string;
  plugin: PluginInfo;
  /** The version already installed under the same id ("" when it has none); null when it is new */
  installed: string | null;
}

export interface PermissionChoice {
  option_id: string;
  name: string;
  kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

// The update part of session/update (raw JSON)
export type AcpUpdate = { sessionUpdate: string } & Record<string, unknown>;

export interface AgentForm {
  id: string;
  message: string;
  schema: { properties: Record<string, FormField>; required?: string[] };
  /** When it arrived (ms; set by the app, not the engine) */
  at?: number;
}

export interface FormChoice {
  const: string;
  title?: string;
  description?: string;
}

export interface FormField {
  type: string;
  title?: string;
  description?: string;
  default?: FormValue;
  enum?: string[];
  oneOf?: FormChoice[];
  items?: { enum?: string[]; anyOf?: FormChoice[] };
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  format?: string;
  pattern?: string;
}

export type FormValue = string | string[] | number | boolean;
export type FormAnswer = { action: "accept"; content: Record<string, FormValue> } | { action: "decline" };
export type FormOutcome = FormAnswer | { action: "cancel" } | { action: "withdrawn" };

export type SubagentState = "running" | "waiting" | "idle" | "requires_action" | "unknown";

export interface SubagentInfo {
  id: string;
  title: string | null;
  description: string | null;
  can_cancel: boolean;
  state: SubagentState;
  stop_reason: string | null;
  cwd: string | null;
  model: string | null;
  mode: string | null;
  handed_back?: boolean;
}

/** A message from another session, held until its recipient is free */
export interface PendingMail {
  id: string;
  from: { id: string; title: string };
  text: string;
  /** An answer to a message this session sent, not a request */
  reply: boolean;
}

export type EngineEvent =
  | { type: "session_created"; session: SessionRecord }
  | { type: "status"; session_id: string; status: SessionStatus }
  | { type: "update"; session_id: string; update: AcpUpdate }
  | { type: "subagent_updated"; session_id: string; subagent: SubagentInfo }
  | { type: "subagent_update"; session_id: string; subagent_id: string; update: AcpUpdate }
  | {
      type: "permission_requested";
      session_id: string;
      permission_id: string;
      title: string;
      tool_call: Record<string, unknown>;
      options: PermissionChoice[];
      subagent_id?: string | null;
    }
  | { type: "permission_resolved"; session_id: string; permission_id: string; option_id: string | null; subagent_id?: string | null }
  | { type: "form_requested"; session_id: string; form_id: string; tool_call_id?: string | null; message: string; schema: AgentForm["schema"] }
  | { type: "form_resolved"; session_id: string; form_id: string; outcome?: FormOutcome }
  | { type: "turn_ended"; session_id: string; stop_reason: string | null; error: string | null; limited?: boolean }
  | { type: "notice"; session_id: string; message: string; level?: NoticeLevel }
  /** The repository's declared setup (.plyfold.yaml) moved on; null when there is nothing to show */
  | { type: "setup"; session_id: string; progress: SetupProgress | null }
  /** A message from another session is waiting for this session to finish what it is doing */
  | { type: "mail_waiting"; session_id: string; mail: PendingMail }
  | { type: "mail_resolved"; session_id: string; mail_id: string }
  | { type: "info"; session_id: string; info: SessionInfo }
  /** The running turn's clock, every 0.5 s while text streams (the rest of the info comes with "info", when it changes) */
  | { type: "live_turn"; session_id: string; live: LiveTurn }
  | { type: "renamed"; session_id: string; title: string }
  /** Where the session works changed (its worktree folder was removed, so it continues in the repository) */
  | { type: "workspace_changed"; session: SessionRecord }
  /** A prompt stopped by a usage limit goes out again at `at` (ms); null when that is no longer planned */
  | { type: "resume_scheduled"; session_id: string; at: number | null }
  /** A plugin's hook asked for a notification about the session */
  | { type: "plugin_notify"; session_id: string; plugin: string; title: string; body: string }
  /** Approval mode for a conversation or side chat changed */
  | { type: "approval_mode"; session_id: string; mode: ApprovalMode }
  /** A workflow was requested or changed (the script only while it waits to be allowed) */
  | { type: "workflow"; workflow: WorkflowRecord };

export type WorkflowStatus = "pending" | "running" | "done" | "failed" | "stopped" | "denied";

/** A workflow run: a program an agent wrote, the sessions it started and what it returned */
/** One plyfold.agent call of a workflow */
export interface WorkflowAgent {
  /** The session it started; "pending:…" while it waits for a free place */
  session: string;
  /** The workflow's phase when it was called */
  phase: string | null;
  title: string;
  /** The start of what it was asked */
  prompt: string;
  profile: string;
  /** Model and effort the program asked for */
  model: string | null;
  effort: string | null;
  started_at: number | null;
  /** When its latest turn ended; null while one is under way */
  finished_at: number | null;
  /** Times it was asked again because its answer did not match the schema the program gave */
  reasks?: number;
  /** Times it was told to continue after a failed turn (`retries`) */
  retries?: number;
}

/** What a session did with its tools: calls by kind (read, edit, execute, …), and files read and changed */
export interface ToolActivity {
  tools: Record<string, number>;
  read: number;
  written: number;
}

export interface WorkflowRecord {
  id: string;
  session_id: string;
  title: string;
  /** Empty except while it waits to be allowed */
  script: string;
  inputs: unknown;
  profile: string | null;
  concurrency: number;
  status: WorkflowStatus;
  phase: string | null;
  log: string[];
  /** The sessions it started, in order, with what each was asked */
  agents: WorkflowAgent[];
  result: unknown;
  error: string | null;
  created_at: number;
  finished_at: number | null;
  governance: WorkflowGovernance;
  /** What happened, oldest first: allowed, started, ended, declined, budget, and how it finished */
  audit: AuditEntry[];
  /** Tokens its sessions used so far */
  tokens: number;
  /** Values the program and its sessions share (`plyfold.state` and the sessions' state tools) */
  state?: Record<string, unknown>;
  /** A question `plyfold.ask` put to the person, while the program waits for the answer */
  question?: WorkflowQuestion | null;
  /** An Ultra Workflow: an orchestrator session plans and runs the work instead of a script */
  ultra?: UltraState | null;
}

/** What starting an Ultra Workflow takes (run_ultra_workflow's arguments); absent fields take the engine's defaults */
export interface UltraRequest {
  goal: string;
  title?: string;
  /** The orchestrator's profile */
  profile?: string;
  /** The only profiles its tasks may use; absent for any */
  profiles?: string[];
  /** The access ceiling */
  access?: WorkflowAccess;
  commands?: string[];
  budget_tokens?: number;
  max_sessions?: number;
  concurrency?: number;
}

/** What an Ultra Workflow keeps besides a workflow's record */
export interface UltraState {
  goal: string;
  /** Files the person attached to it */
  files?: UltraFile[];
  /** The profile the orchestrator runs on */
  orchestrator_profile: string;
  /** The orchestrator's session, once it started */
  orchestrator: string | null;
  tasks: UltraTask[];
  /** When the wall-clock limit passes */
  deadline_at: number | null;
  /** Times Plyfold restarted, woke and nudged the orchestrator */
  restarts: number;
  wakes: number;
  nudges: number;
  /** Times the person carried it on after it had ended, oldest first */
  follow_ups?: UltraFollowUp[];
}

/** An Ultra Workflow as one row of the list of sessions */
export interface UltraRun {
  id: string;
  session_id: string;
  title: string;
  status: WorkflowStatus;
  /** It has a question for the person */
  asks: boolean;
  created_at: number;
  finished_at: number | null;
  /** Tasks settled, of those in the plan */
  done: number;
  total: number;
  /** Its session was started for it: nothing had been said there before */
  own: boolean;
}

/** A file the person attached; the engine keeps a copy of it */
export interface UltraFile {
  name: string;
  bytes: number;
}

export interface UltraFollowUp {
  /** Empty: to go on from where it stopped, or what the files say */
  prompt: string;
  files?: UltraFile[];
  at: number;
  /** How it had ended, and with what */
  before: "done" | "failed" | "stopped";
  summary: string | null;
  branches: string[];
  error: string | null;
  /** Sessions and tokens used by then: the limits count from here */
  sessions_before: number;
  tokens_before: number;
}

export type UltraTaskStatus = "planned" | "running" | "ended" | "done" | "skipped";

/** One task of an Ultra Workflow's plan */
export interface UltraTask {
  id: string;
  title: string;
  detail: string;
  depends_on: string[];
  profile: string | null;
  access: WorkflowAccess | null;
  workspace: string | null;
  status: UltraTaskStatus;
  /** The session working on it (the latest, when it was started again) */
  session: string | null;
  /** How its latest run ended: "done", "failed" or "stopped" */
  outcome: string | null;
  error: string | null;
  data: unknown;
  branch: string | null;
  changes: unknown;
  /** The orchestrator's note from task_done */
  note: string | null;
  unreported: boolean;
  runs: number;
}

/** A question a workflow's program asks the person */
export interface WorkflowQuestion {
  question: string;
  options: { label: string; description: string | null }[];
  /** Several choices may be picked */
  multiple: boolean;
  /** A written answer is accepted besides the choices (always, when there are none) */
  other: boolean;
}

/** What a workflow's sessions may do without asking */
export type WorkflowAccess = "read_only" | "workspace_write" | "full_access" | "unrestricted";

export interface WorkflowGovernance {
  access: WorkflowAccess;
  /** The only profiles plyfold.agent may use; empty for any */
  profiles: string[];
  max_sessions: number;
  budget_tokens: number | null;
  /** Commands `plyfold.run` may run, exactly as declared */
  commands?: string[];
}

export interface AuditEntry {
  at: number;
  kind: string;
  session: string | null;
  text: string;
}

/** Approval policy for everyday conversations and side chats */
export type ApprovalMode = "auto" | "ask";

/** A conversation the CLI already has, which Plyfold has not recorded */
export interface CliSession {
  acp_session_id: string;
  title: string | null;
  updated_at: string | null;
}

export interface EventRecord {
  id: number;
  session_id: string;
  ts: number;
  kind: "frame_in" | "frame_out" | "fork_in" | "fork_out" | "status" | "note" | `note_${Exclude<NoticeLevel, "info">}` | "turn_changes";
  payload: string;
}

/** Where the next part of a session's log starts */
export interface HistoryCursor {
  after: number;
  replaying: boolean;
}

export interface FileStat {
  path: string;
  added: number;
  removed: number;
  untracked: boolean;
  binary: boolean;
}

export type EditorChoice = "auto" | "zed" | "cursor" | "code" | "finder";
export interface AppSettings {
  /** Plyfold Remote: let paired phones view the sessions */
  remote: boolean;
  /** The folder repositories are cloned into from a GitHub link ("" = ~/Plyfold) */
  clone_dir?: string;
  editor: EditorChoice;
  cleanup_after_merge: boolean;
  stall_seconds: number;
  worktree_default: boolean;
  /** Key that sends from the input box */
  send_key: "enter" | "cmd_enter";
  /** UI language (auto follows macOS) */
  language: LangSetting;
  /** Sidebar density */
  sidebar_density: "comfortable" | "compact";
  /** Notify when a turn finishes in a session you are not looking at */
  notify_turn_end: boolean;
  /** Notify when an agent asks for permission in a session you are not looking at */
  notify_permission: boolean;
  /** Notify when a workflow finishes or fails */
  notify_workflow: boolean;
  /** Notify when a delegated session finishes its turn */
  notify_delegate: boolean;
  /** Notify when a session stops at a usage limit */
  notify_limit: boolean;
  /** Notify when a session stalls */
  notify_stalled: boolean;
  /** Notify when the checks of a session's PR end, or it gets a review */
  notify_pr: boolean;
  /** Changed keyboard shortcuts (action → combo; "" unbinds). See lib/keymap.ts */
  keybindings: Record<string, string>;
  /** Color theme; "system" is Light or Dark, as the OS is set */
  theme?: ThemeSetting;
  /** Size of the whole UI in percent */
  ui_scale: number;
  /** Show the agent's thinking expanded */
  thoughts_expanded: boolean;
  /** Profile for new sessions ("" = the one used last) */
  default_profile: string;
  /** Permission mode a new coding session starts in, when the agent has it ("" = the agent's own default) */
  default_mode?: string;
  /** Name of the sidebar group for everyday conversations ("" = the default) */
  chat_group_name?: string;
  /** Order of sessions inside a sidebar group: latest activity first, or placed by hand */
  sidebar_sort?: "recent" | "manual";
  /** Leave suspended sessions out of the sidebar (pinned ones and those open in a pane stay) */
  sidebar_hide_suspended?: boolean;
  /** Sidebar groups in the order the user placed them (repository paths) */
  sidebar_group_order?: string[];
  /** Sidebar groups put out of sight (the same names as in the order) */
  sidebar_hidden_groups?: string[];
  quota_summary_window?: "five_hour" | "week" | "lower" | "both";
  /** Add messages to a running turn when the agent supports it */
  steer_while_working?: boolean;
  /** How many queued tasks, and how many verification commands of comparisons, may run at once */
  max_parallel?: number;
  /** Minutes a session may sit idle before its agent is stopped (0: never) */
  suspend_after_minutes?: number;
  /** The longest time Claude Code may give one command, in hours */
  command_hours?: number;
  /** Send a prompt stopped by a usage limit again, with the same key, when the limit lifts */
  resume_after_limit?: boolean;
  subagents_via_plyfold?: boolean;
  /** How a Markdown file opens in the file view */
  markdown_mode?: MarkdownMode;
}

/** A Markdown file's view: rendered, the rich editor, or its text */
export type MarkdownMode = "preview" | "edit" | "source";

/** Settings → Info (plyfold-host app_info) */
export interface AppInfo {
  version: string;
  license: string;
  repository: string;
  tauri: string;
  /** "macOS" / "Windows" */
  os_name: string;
  os: string | null;
  arch: string;
}

export interface SettingsView {
  settings: AppSettings;
  config_path: string;
  state_dir: string;
}

export interface WtStatus {
  dirty: boolean;
  commits: number;
  /** Merge target: the local name of the start branch (or, for older sessions, what the original folder has checked out) */
  target: string | null;
  /** The branch checked out in the original folder; a merge runs only when it is the target */
  checked_out: string | null;
  merged: boolean;
  on_session_branch: boolean;
}

/** The branches a new session can start from (crates/plyfold-worktree/src/start.rs) */
/** What a GitHub link points at, and where its repository is or would go on this computer */
export interface GithubLink {
  owner: string;
  repo: string;
  target: { kind: "repo" } | { kind: "branch"; path: string } | { kind: "pull" | "issue"; number: number };
  /** A clone that is already here */
  existing: string | null;
  dest: string;
  /** `dest`, written with ~ */
  dest_label: string;
}

/** An issue or a pull request */
export interface GithubItem {
  title: string;
  body: string;
  url: string;
  /** A pull request's branch, when it is in the repository itself */
  head: string | null;
}

export type GithubListKind = "issues" | "pulls" | "branches";

export interface GithubRepo {
  /** owner/name */
  name: string;
  private: boolean;
}

/** An open issue or pull request, or a branch (without a number) */
export interface GithubEntry {
  number: number | null;
  title: string;
  link: string;
}

export interface GithubCloneProgress {
  /** The draft that asked for the clone */
  id: string;
  stage: "receiving" | "resolving" | "checking_out";
  percent: number;
}

export interface StartBranches {
  /** Picked unless another is: the remote's default branch, else the branch checked out in the folder */
  default: string | null;
  /** The branch checked out in the folder */
  current: string | null;
  local: string[];
  remote: string[];
  /** The remote was fetched just now */
  fetched: boolean;
}

/** crates/plyfold-worktree/src/remote.rs */
export interface GitCommit {
  sha: string;
  subject: string;
  author: string;
  time: number;
  pushed: boolean;
}

export interface GitInfo {
  branch: string | null;
  base: string | null;
  ahead_base: number;
  behind_base: number;
  upstream: string | null;
  /** The upstream it was pushed to, since deleted on the remote (typically after its PR was merged) */
  upstream_gone: string | null;
  ahead: number;
  behind: number;
  changed: number;
  commits: GitCommit[];
  remote_url: string | null;
  web_url: string | null;
  fetched_at: number | null;
  /** A merge or rebase that stopped on conflicts in this checkout */
  conflict: GitConflict | null;
}

/** A merge or rebase that stopped part way (crates/plyfold-worktree/src/remote.rs) */
export interface GitConflict {
  operation: "merge" | "rebase";
  /** Files with unresolved conflicts; empty once all are resolved and staged */
  files: string[];
}

/** What a sync (pull with rebase, then push) did: pushed, or stopped on conflicts left in the worktree */
export interface SyncOutcome {
  pushed: string | null;
  stopped: { conflict: GitConflict; output: string } | null;
}

/** crates/plyfold-worktree/src/history.rs */
export interface HistoryCommit {
  sha: string;
  short_sha: string;
  parents: string[];
  author: string;
  time: number;
  subject: string;
}

export interface GitHistory {
  branch: string | null;
  head: string | null;
  branches: { name: string; sha: string; remote: boolean }[];
  tags: { name: string; sha: string }[];
  commits: HistoryCommit[];
  truncated: boolean;
}

export type GitCheckout = { kind: "local" | "remote" | "new_branch"; name: string } | { kind: "commit"; sha: string };

/** Whether a PR can be opened with gh from a session's folder */
export type GhStatus = { state: "ready" } | { state: "missing" } | { state: "no_remote" } | { state: "signed_out"; host: string };

export interface PullRequest {
  number: number;
  url: string;
  title: string;
  state: "OPEN" | "MERGED" | "CLOSED" | string;
  draft: boolean;
  review: string | null;
  checks: { passed: number; failed: number; pending: number };
  /** The failed checks by name, with a link to their details when the host gave one */
  failing: FailedCheck[];
  /** The commit the checks are for */
  head?: string | null;
  /** The latest review by someone other than the PR's author */
  last_review?: { author: string; state: string; at: string } | null;
  /** Linked by hand, and not the PR of the branch the session works on */
  other_branch?: boolean;
}

export interface FailedCheck {
  name: string;
  url: string | null;
  /** The GitHub Actions job whose log can be read; null for a check of another service */
  job?: number | null;
}

/** The end of a failed check's log */
export interface CheckLog {
  step: string | null;
  text: string;
  cut: boolean;
}

/** One comment on a PR, or what was written with a review */
export interface PrRemark {
  id: string;
  author: string;
  text: string;
  cut: boolean;
  url: string | null;
  at: string;
  /** The verdict of a review ("APPROVED", "CHANGES_REQUESTED"…); null for a comment */
  review: string | null;
}

/** Review comments on a place in the changes */
export interface PrThread {
  id: string;
  path: string;
  line: number | null;
  resolved: boolean;
  outdated: boolean;
  comments: PrRemark[];
}

export interface PrFeedback {
  /** The unresolved first */
  threads: PrThread[];
  conversation: PrRemark[];
  /** GitHub has more than is listed */
  more: boolean;
}

export interface Diff {
  files: FileStat[];
  patch: string;
}

export type AuthKind = "login" | "api" | "custom";

export type McpTransport = "stdio" | "http" | "sse";

export type McpAuthKind = "none" | "bearer" | "headers";

export interface McpHeaderForm {
  name: string;
  original_name?: string;
  has_value: boolean;
  /** Write-only secret input when saving; omitted when returned by the backend */
  value?: string;
}

export interface McpEnvForm {
  name: string;
  original_name?: string;
  /** True: stored in OS keychain; False: stored in config.toml */
  secret: boolean;
  has_value: boolean;
  /** Plain value when secret is false; write-only secret input when secret is true */
  value?: string;
}

export interface McpServerForm {
  transport: McpTransport;
  name: string;
  original_name?: string;
  command: string;
  args: string[];
  url: string;
  auth_kind: McpAuthKind;
  bearer_set: boolean;
  /** Write-only bearer token when saving; omitted when returned by the backend */
  bearer_value?: string;
  headers: McpHeaderForm[];
  env: McpEnvForm[];
}

export interface ProfileForm {
  name: string;
  agent: string;
  label: string | null;
  auth: AuthKind;
  base_url: string | null;
  isolate: boolean;
  /** An existing config directory to use as it is (e.g. ~/.codex-work); takes the place of isolate */
  config_dir?: string | null;
  /** Program to launch instead of the agent's own (empty: the agent's standard) */
  command?: string | null;
  mcp: McpServerForm[];
  /** Profile to continue with when this one's key hits a rate or usage limit (same agent) */
  fallback?: string | null;
  /** Model name to send instead of the agent's own (a custom provider often has names of its own) */
  model?: string | null;
  /** The plugin provider behind the custom provider's base URL */
  provider?: string | null;
}

/** A model provider a user plugin adds (see docs/plugins.md) */
export interface Provider {
  id: string;
  name: string;
  icon: string | null;
  icon_svg: string | null;
  key: { prefix: string | null; url: string | null } | null;
  /** Base URL per API family: "anthropic" (Claude Code), "openai" (Codex, OpenCode) */
  endpoints: Record<string, string>;
  models: object | null;
  usage: object | null;
}

export interface ProviderModel {
  id: string;
  name: string | null;
  efforts: string[];
}

export interface ProfileDetail {
  form: ProfileForm;
  supported: AuthKind[];
  key_var: string | null;
  key_account: string | null;
  key_set: boolean;
  key_tail: string | null;
  shared_with: string[];
  config_dir_env: string | null;
}

export interface CheckResult {
  ok: boolean;
  first_text_ms: number | null;
  total_ms: number;
  reply: string;
  reported_model: string | null;
  configured_model: string | null;
  error: string | null;
  at: number;
}

export interface DailyLimit {
  tokens?: number | null;
  cost?: { amount: number; currency: string } | null;
}

export interface ProfileSummary {
  name: string;
  agent: string;
  label: string;
  isolate: boolean;
  keyed: boolean;
  /** Uses a key billed by use, so it can be another profile's fallback (not a sign-in or subscription token) */
  uses_key: boolean;
  custom_provider: boolean;
  /** Name of an agent added from the ACP Registry (built-in agents are named by the UI) */
  agent_name?: string | null;
  /** Its icon (SVG text), kept when it was added */
  agent_icon?: string | null;
  daily_limit?: DailyLimit | null;
  /** The plugin provider behind its custom endpoint */
  provider?: string | null;
  /** Environment variable that gives a profile of this agent its own config directory */
  config_dir_env?: string | null;
}

/** An agent Plyfold can start, as the agents screen shows it (crates/plyfold-host/src/registry.rs AgentInfo) */
export interface AgentInfo {
  id: string;
  name: string | null;
  /** built_in, registry (added from the ACP Registry) or custom (added by hand) */
  kind: "built_in" | "registry" | "custom";
  /** A built-in agent whose launch config.toml replaces: Reset puts it back */
  changed: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  version: string | null;
  /** The ACP Registry's version, when it has this agent */
  latest: string | null;
  used_by: string[];
}

/** How an agent starts, as saved from the agents screen */
export interface AgentLaunch {
  name?: string | null;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** An agent in the ACP Registry (crates/plyfold-host/src/registry.rs) */
export interface RegistryAgent {
  id: string;
  name: string;
  version: string;
  description: string;
  repository: string | null;
  website: string | null;
  license: string | null;
  icon_url: string | null;
  kind: "npx" | "uvx" | "binary";
  /** Can be added (not built in, and for a binary: a build for this system with a checksum) */
  addable: boolean;
  /** Why a binary cannot be added */
  unavailable: "platform" | "checksum" | null;
  /** The built-in agent it is, if any */
  built_in: string | null;
  /** The version added, if it was */
  added: string | null;
}

/** Per-profile usage (crates/plyfold-core/src/usage.rs) */
export interface ProfileUsage {
  profile: string;
  agent: string;
  sessions: number;
  turns: number;
  input: number | null;
  output: number | null;
  cost: number | null;
  currency: string | null;
  last_used: number | null;
}

/** Completion candidates for the repository picker (crates/plyfold-host/src/dirs.rs) */
/** A file offered for an @-mention (crates/plyfold-host/src/files.rs) */
/** Per repository (the Repositories screen): what a new worktree gets, and the kinds allowed without asking */
export interface RepoSettings {
  /** Name of its group in the sidebar ("" = the folder's name) */
  name: string;
  setup: string;
  copy: string[];
  /** "read" | "edit" | "execute" | "fetch" */
  allow: string[];
  /** What a reviewer should look for here ("" = nothing extra) */
  review: string;
  /** The profile that reviews each new session here from the start ("" = none) */
  reviewer: string;
  /** Shell commands that check a result; a comparison can run them in each candidate's worktree */
  checks: string[];
  /** Added by hand on a server: kept as it is when the rest is saved */
  added?: boolean;
}

/** Where a session's repository setup (the setup commands of .plyfold.yaml) stands. `pull`: the pull request from a fork
 * whose files the commands would run on; the answer is then for this session only */
export type SetupProgress =
  | { state: "asking"; commands: string[]; pull?: number }
  | { state: "running"; commands: string[]; current: number }
  | { state: "done"; commands: string[]; seconds: number }
  | { state: "failed"; commands: string[]; failed: number; output: string; timed_out: boolean }
  | { state: "skipped"; commands: string[] };

/** What a repository's .plyfold.yaml declares (all empty without the file) */
export interface RepoFileConfig {
  setup: string[];
  start_branch: string | null;
  checks: string[];
  /** Why the file could not be read */
  error: string | null;
}

export interface RepoEntry {
  path: string;
  settings: RepoSettings;
}

/** A prompt waiting to start as a session (the task queue) */
export interface QueuedTask {
  id: string;
  profile: string;
  repo: string;
  worktree: boolean;
  prompt: string;
  title: string;
  created_at: number;
  /** Picked on the start screen; absent in tasks queued by an older version */
  base?: string | null;
  choices?: Partial<Record<Category, string>>;
  attachments?: AttachmentWire[];
  /** Why it could not start; it then waits until started again by hand */
  error?: string | null;
}

/** A file's contents for the touched-files pane (read_text_file) */
export interface TextFile {
  /** null for a binary file */
  text: string | null;
  size: number;
  /** Only the first MiB was read */
  truncated: boolean;
  /** Hash of the bytes read: a save is refused when the file on disk no longer has it */
  hash?: string;
}

/** What a save did (plyfold-host write_text_file) */
export type WriteOutcome = { kind: "written"; hash: string } | { kind: "changed"; hash: string | null };

/** One run of a recorded comparison: its numbers as they were when it was taken */
export interface ComparisonRun {
  session_id: string;
  profile: string;
  agent: string;
  branch: string;
  elapsed_ms: number;
  input_tokens: number;
  output_tokens: number;
  tokens_available?: boolean;
  cost_amount: number | null;
  cost_currency: string | null;
  files: number;
  added: number;
  removed: number;
  diff_available?: boolean;
  /** How the verification commands went in this run's worktree (empty when none were run) */
  checks: VerifyResult[];
  verification_revision?: string;
}

/** One verification command's outcome. Passing is evidence, not a verdict on quality */
export interface CandidateChecks {
  revision: string;
  results: VerifyResult[];
}

export interface CandidateEvidence {
  revision: string | null;
  checks: CandidateChecks | null;
  reviews: Record<string, string>;
}

export interface VerifyResult {
  command: string;
  status: "passed" | "failed" | "timeout" | "interrupted" | "not_run" | "queued" | "canceled";
  exit_code: number | null;
  duration_ms: number;
  /** The end of what it printed */
  output: string;
  truncated: boolean;
  /** What a plugin report read from it, when a plugin reads this command */
  report?: CheckReport | null;
}

/** What fills a session's context window, as a plugin read it (see docs/plugin-guide.md) */
export interface ContextBreakdown {
  rows: { id: string | null; name: string; kind: "used" | "free" | "buffer"; tokens: number }[];
  used: number | null;
  size: number | null;
}

/** Counts and failures a plugin's report transform read from a check (see docs/plugins.md) */
export interface CheckReport {
  name: string;
  passed: number;
  failed: number;
  skipped: number;
  failures: { name: string; message: string | null; file: string | null; line: number | null }[];
}

export interface ComparisonSummary {
  session_id: string;
  candidates: {
    session_id: string;
    profile: string;
    branch: string | null;
    diff: "full" | "partial" | "unavailable";
    failed: boolean;
    has_checks: boolean;
  }[];
}

/** A comparison once one of its runs was taken (kept in the database, apart from the sessions) */
export interface ComparisonRecord {
  run_group: string;
  repo_path: string | null;
  title: string;
  instruction: string;
  /** 0 when sending: the backend fills in the time */
  recorded_at: number;
  taken_session: string | null;
  taken_reason: string | null;
  verdict_session: string | null;
  verdict_run: string | null;
  runs: ComparisonRun[];
}

export type ComparisonOutcome = "passed" | "failed" | "incomplete" | "unverified";

export interface ComparisonFilter {
  repo: string | null;
  profile: string | null;
  outcome: ComparisonOutcome | null;
  offset: number;
}

export interface ComparisonHistoryPage {
  records: ComparisonRecord[];
  repositories: string[];
  profiles: string[];
  has_more: boolean;
}

/** Events of a `!command` run */
export type ShellEvent = { kind: "output"; data: string } | { kind: "exit"; code: number | null; truncated: boolean };

/** One entry of a folder in the file explorer (plyfold-worktree explore.rs) */
export interface DirEntry {
  name: string;
  dir: boolean;
  /** Ignored by git */
  ignored: boolean;
}

export type GitFileState = "modified" | "added" | "untracked" | "deleted" | "renamed" | "conflict";

/** One program a repository would have git run: a setting of its own, or a hook file */
export type OwnProgram = { kind: "setting"; key: string; value: string } | { kind: "hook"; name: string };

/** A repository the person has to trust before git runs in it (plyfold-core trust.rs) */
export interface UntrustedRepo {
  path: string;
  programs: OwnProgram[];
  /** Its settings could not be read */
  unreadable: boolean;
}

/** What git thinks of one changed or new file, against the last commit */
export interface FileState {
  /** Relative to the folder, with `/` */
  path: string;
  state: GitFileState;
}

/** One matching line of a content search (plyfold-worktree search.rs) */
export interface ContentMatch {
  /** Relative to the folder, with `/` */
  path: string;
  /** 1-based */
  line: number;
  /** The line without its leading white space, cut around the first match when long */
  text: string;
  /** Matches in `text`, as UTF-16 offsets [start, end) */
  ranges: [number, number][];
}

export interface ContentSearch {
  matches: ContentMatch[];
  /** More lines matched than were returned */
  capped: boolean;
}

export interface FileHit {
  directory?: boolean;
  /** Relative to the session's working directory */
  path: string;
  abs: string;
}

/** A skill (a folder with a SKILL.md) that a message can name with @ */
export interface Skill {
  name: string;
  description: string;
  /** Its SKILL.md */
  path: string;
}

export interface DirCandidate {
  path: string;
  name: string;
  git: boolean;
}

/** How a notice in the conversation is shown */
export type NoticeLevel = "info" | "success" | "warning" | "error" | "commit" | "merge" | "push" | "pull" | "pull_request";

/** How much of a subscription's limit windows (5 hours, a week) a profile has used */
export interface QuotaWindow {
  minutes: number | null;
  used_percent: number;
  /** Epoch milliseconds */
  resets_at: number | null;
  /** The limit's own name when there is more than one (a model family) */
  name: string | null;
}

export interface QuotaReport {
  status: "ready" | "signed_out" | "unsupported" | "unavailable";
  plan: string | null;
  windows: QuotaWindow[];
  /** Why a plugin's usage could not be read */
  error?: string;
}

/** What a plugin's branch_status hook says about a session's branch */
export interface BranchStatus {
  plugin: string;
  state: "pass" | "fail" | "pending" | "neutral" | "error";
  label: string | null;
  url: string | null;
}

/** One hunk of a candidate's change to a file, as git diff prints it */
export interface CombineHunk {
  header: string;
  /** Lines with their " ", "+", "-" or "\\" prefix */
  lines: string[];
  added: number;
  removed: number;
}

/** How a file the source candidate changed stands in the base candidate */
export type CombineRelation = "same" | "base_untouched" | "both_changed";

export interface CombineFile {
  path: string;
  status: "added" | "modified" | "deleted";
  binary: boolean;
  relation: CombineRelation;
  /** Empty when the file can only be taken whole (binary or too large to split) */
  hunks: CombineHunk[];
}

export interface CandidateComparison {
  tree: string;
  files: CombineFile[];
}

/** A whole file (hunks null) or the hunks at these indexes */
export interface CombinePick {
  path: string;
  hunks: number[] | null;
}

export interface CombineOutcome {
  path: string;
  applies: boolean;
  conflict: boolean;
  message: string | null;
}

/** The Plyfold Remote screen */
/** What a paired device may do */
/** `full`: another computer, which works here as if someone sat at this one */
export type RemoteAccess = "view" | "operate" | "full";

/** Another of the person's computers, whose sessions are shown beside this one's */
export interface LinkedComputer {
  id: string;
  name: string;
  address: string;
  /** Its entry in this computer's list of devices */
  device: string;
  /** It asked to be linked, and waits for approval here */
  pending: boolean;
}
/** One that is on in the person's network and not linked: "waiting" (or "ready") when it can be */
export interface FoundComputer {
  address: string;
  name: string;
  state: LinkState;
}
export type LinkState = "ready" | "waiting" | "unreachable" | { version: { theirs: string; update_here: boolean } };

/** A phone or computer that entered the code and waits for approval here */
export interface WaitingDevice {
  id: string;
  name: string;
  computer: boolean;
  created_at: number;
}

export interface RemoteStatus {
  listening: boolean;
  error: string | null;
  tailscale: "missing" | "stopped" | "ready";
  /** Where Tailscale passes the person's devices on to Plyfold. Null while it does not */
  address: string | null;
  /** The address as a QR code (SVG) */
  qr: string | null;
  /** The address's certificate is being made */
  warming: boolean;
  /** Where the person allows serving in their network, once */
  consent: string | null;
  /** What Tailscale said when it refused */
  refused: string | null;
  devices: {
    id: string;
    name: string;
    created_at: number;
    last_seen: number;
    approved: boolean;
    access: RemoteAccess;
    computer: boolean;
    /** It gets notifications */ notifies: boolean;
  }[];
}
