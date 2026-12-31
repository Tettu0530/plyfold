// What a session's conversation is made of

import type { AgentForm, NoticeLevel, PermissionChoice, SubagentInfo, SubagentState, TurnStats } from "@/lib/types";
import type { AttachmentPreview } from "@/lib/attachments";
import type { SessionPeer, SessionRecipient } from "@/lib/sessionAddress";

export interface DiffPreview {
  path: string;
  oldText: string | null;
  newText: string;
  /**
   * The texts were too large to keep (see DIFF_KEEP): only the counts of lines added and removed are left. oldText is
   * then null and newText empty
   */
  omitted?: { added: number; removed: number; created: boolean };
}

export type QuestionStatus = "pending" | "answered" | "declined" | "cancelled" | "withdrawn";

export interface QuestionEntry {
  key: string;
  label: string;
  description?: string;
  options?: string[];
  answer?: string;
  booleanAnswer?: boolean;
}

export interface QuestionCallItem {
  kind: "question";
  id: string;
  toolCallId?: string | null;
  question: string;
  entries: QuestionEntry[];
  schema?: AgentForm["schema"];
  status: QuestionStatus;
  rawResult?: string;
}

export interface SubagentCallItem {
  kind: "subagent";
  subagentId: string;
  title: string | null;
  description: string | null;
  state: SubagentState;
  stopReason: string | null;
  canCancel: boolean;
  prompt: string | null;
  reply: string | null;
  handedBack?: boolean;
  startedAt: number | null;
  endedAt: number | null;
}

export type SubagentHandbackStatus = "sending" | "delivered" | "failed";

/** Report delivered from a child subagent back to its caller (SubagentHandback tool call or RFD handback message). */
export interface SubagentHandbackItem {
  kind: "subagent_handback";
  id: string;
  message: string;
  status: SubagentHandbackStatus;
  startedAt: number | null;
  endedAt: number | null;
}

export interface SubagentAwaitedTask {
  id: string;
  label: string;
  taskType: string;
}

/** Subagent lifecycle transitions: yielding to wait for background events, or resuming when an event arrives. */
export interface SubagentEventItem {
  kind: "subagent_event";
  event: "waiting" | "resumed";
  tasks?: SubagentAwaitedTask[];
  summary?: string | null;
  at: number | null;
}

export interface HistorySubagent {
  info: SubagentInfo;
  transcript: Transcript;
}

export type TranscriptItem =
  /** `at` is when it was sent (ms) */
  | {
      kind: "user";
      text: string;
      /** Went into a turn that was already running */
      joined?: boolean;
      attachments?: AttachmentPreview[];
      at?: number;
      recipient?: SessionPeer;
      /** Profiles the message hands work to, named in its text */ profiles?: SessionRecipient[];
    }
  | { kind: "session_received"; sender: SessionPeer; reply: boolean; text: string; at: number | null }
  | { kind: "agent"; text: string }
  | { kind: "thought"; text: string }
  | ToolCall
  | QuestionCallItem
  | SubagentCallItem
  | SubagentHandbackItem
  | SubagentEventItem
  | { kind: "plan"; entries: { content: string; status: string }[] }
  | { kind: "stats"; stats: TurnStats | null; stopReason: string | null; error: string | null; endedAt: number | null; changes?: TurnChanges }
  | { kind: "notice"; text: string; level?: NoticeLevel }
  /** The agent started over with an empty context here. `note`: the handoff its next prompt carried */
  | { kind: "reset"; note: string | null }
  | BackgroundTaskResult
  | ShellRun;

/** A `!command` run from the composer: local to the app, never sent to the agent unless the user sends it on */
export interface ShellRun {
  kind: "shell";
  /** Backend run id, to stop it */
  run: number;
  command: string;
  output: string;
  status: "running" | "done";
  code: number | null;
  truncated: boolean;
}

/** A tool call. Agents report these differently, so keep only what we display */
export interface ToolCall {
  kind: "tool";
  id: string;
  title: string;
  toolKind: string;
  status: string;
  diffs: DiffPreview[];
  /** Command that was run (execute) */
  command: string | null;
  /** Files touched */
  path: string | null;
  /** Description supplied by the agent (Claude's description) */
  note: string | null;
  /** Terminal output received incrementally (Codex's terminal_output_delta) */
  stream: string;
  /** Result text (rawOutput, or the text in content) */
  result: string;
  exitCode: number | null;
  /** Tool name (Claude's Bash, TaskOutput, etc.; null if unknown) */
  toolName: string | null;
  /** Run in the background (run_in_background on Claude's Bash) */
  background: boolean;
  /** Background ID referenced in the input (shell_id, bash_id, task_id) */
  refs: string[];
  /** When it first arrived and when it finished (became completed / failed), in ms */
  startedAt: number | null;
  endedAt: number | null;
  /** A message to another session (plyfold-mailbox send_message): the recipient it named (null: the grant's) and the text */
  mail?: { to: string | null; text: string };
}

export interface PendingPermission {
  permissionId: string;
  title: string;
  toolCall: Record<string, unknown>;
  options: PermissionChoice[];
  subagentId?: string | null;
  /** When it arrived (ms) */
  at?: number;
}

export type BackgroundTaskOutcome = "completed" | "failed" | "stopped";
type BackgroundTaskState = BackgroundTaskOutcome | "running" | "paused";

export interface BackgroundTaskResult {
  kind: "background_result";
  taskId: string;
  taskType: string;
  state: BackgroundTaskOutcome;
  description: string;
  summary: string;
}

export interface BackgroundTask {
  id: string;
  type: string;
  toolCallId: string | null;
  name: string;
  description: string;
  summary: string;
  state: BackgroundTaskState;
}

export function isBackgroundTaskOutcome(state: unknown): state is BackgroundTaskOutcome {
  return state === "completed" || state === "failed" || state === "stopped";
}

export interface Transcript {
  items: TranscriptItem[];
  backgroundTasks: BackgroundTask[];
  /** Whether a turn is in progress (to skip echoes of prompts the UI sent) */
  inTurn: boolean;
  /** Incremented only when tool calls, plans, or background tasks change (unchanged on text/thought chunks) */
  toolsVersion: number;
  /**
   * The async task standing for a turn the agent started on its own (claude-agent-acp's autonomous turns, woken by a
   * background task or an event). The turn is on until that task ends
   */
  autonomousTurn?: string;
}

export const emptyTranscript = (): Transcript => ({ items: [], backgroundTasks: [], inTurn: false, toolsVersion: 0 });

/** What a turn changed in the session's folder: the folder's git trees before and after it, and counts */
export interface TurnChanges {
  before: string;
  after: string;
  files: number;
  added: number;
  removed: number;
}

/** Stop reason for a turn cut off by the agent stopping (the app quit or crashed, or the agent exited) */
export const INTERRUPTED = "interrupted";
