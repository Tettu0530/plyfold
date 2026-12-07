// Builds a session's conversation from engine events (or the saved log). Pure functions only

import { previewsOfPrompt, type AttachmentPreview } from "@/lib/attachments";
import { mailboxPrompt, type SessionPeer } from "@/lib/sessionAddress";
import type { AcpUpdate, EventRecord, NoticeLevel, PermissionChoice, TurnStats } from "@/lib/types";

export interface DiffPreview {
  path: string;
  oldText: string | null;
  newText: string;
}

export type TranscriptItem =
  /** `at` is when it was sent (ms) */
  | { kind: "user"; text: string; attachments?: AttachmentPreview[]; at?: number; recipient?: SessionPeer }
  | { kind: "session_received"; sender: SessionPeer; reply: boolean; text: string; at: number | null }
  | { kind: "agent"; text: string }
  | { kind: "thought"; text: string }
  | ToolCall
  | { kind: "plan"; entries: { content: string; status: string }[] }
  | { kind: "stats"; stats: TurnStats | null; stopReason: string | null; error: string | null; endedAt: number | null }
  | { kind: "notice"; text: string; level?: NoticeLevel }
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
}

export interface PendingPermission {
  permissionId: string;
  title: string;
  toolCall: Record<string, unknown>;
  options: PermissionChoice[];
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
}

export const emptyTranscript = (): Transcript => ({ items: [], backgroundTasks: [], inTurn: false, toolsVersion: 0 });

// While replaying a log, the item array belongs to this reconstruction alone. Live updates still copy it
// so the UI can detect changes by reference and keep earlier snapshots intact.
function appendItem(items: TranscriptItem[], item: TranscriptItem, replay = false): TranscriptItem[] {
  if (!replay) return [...items, item];
  items.push(item);
  return items;
}

function replaceItem(items: TranscriptItem[], index: number, item: TranscriptItem, replay: boolean): TranscriptItem[] {
  const next = replay ? items : items.slice();
  next[index] = item;
  return next;
}

function text(update: AcpUpdate): string {
  const c = update.content as { type?: string; text?: string } | undefined;
  return c && c.type === "text" && typeof c.text === "string" ? c.text : "";
}

/** Merge consecutive text chunks of the same kind */
function appendText(items: TranscriptItem[], kind: "user" | "agent" | "thought", t: string, replay: boolean): TranscriptItem[] {
  if (!t) return items;
  const index = lastConversationItemIndex(items);
  const last = items[index];
  if (last?.kind === kind) return replaceItem(items, index, { kind, text: last.text + t }, replay);
  return appendItem(items, { kind, text: t }, replay);
}

/** Background results can arrive between chunks of a single answer. Keep that answer together. */
export function lastConversationItemIndex(items: TranscriptItem[]): number {
  let index = items.length - 1;
  while (items[index]?.kind === "background_result") index -= 1;
  return index;
}

function diffsOf(update: AcpUpdate): DiffPreview[] {
  const content = update.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter(
      (c): c is { type: string; path: string; oldText?: string | null; newText: string } =>
        typeof c === "object" && c !== null && (c as { type?: string }).type === "diff",
    )
    .map((c) => ({ path: c.path, oldText: c.oldText ?? null, newText: c.newText }));
}

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

function updateBackgroundTask(tasks: BackgroundTask[], update: AcpUpdate): BackgroundTask[] {
  const id = str(update.asyncTaskId);
  if (!id) return tasks;
  const index = tasks.findIndex((task) => task.id === id);
  const previous = tasks[index];
  const kind = update.sessionUpdate;
  if (!previous) {
    if (kind !== "async_task_spawned" || update.taskType === "turn") return tasks;
    return [
      ...tasks,
      {
        id,
        type: str(update.taskType) ?? "task",
        toolCallId: str(update.toolCallId),
        name: str(update.name) ?? "",
        description: str(update.description) ?? "",
        summary: "",
        state: "running",
      },
    ];
  }
  if (kind === "async_task_spawned") return tasks;
  let state = previous.state;
  if (kind === "async_task_state_update") {
    const reported = update.state;
    if (reported !== "running" && reported !== "paused" && !isBackgroundTaskOutcome(reported)) return tasks;
    // A late terminal report can refine a provisional stop. Older progress cannot reopen a finished task.
    if (isBackgroundTaskOutcome(state) && reported !== state && !(state === "stopped" && isBackgroundTaskOutcome(reported))) return tasks;
    state = reported;
  }
  const next = tasks.slice();
  next[index] = {
    ...previous,
    toolCallId: str(update.toolCallId) ?? previous.toolCallId,
    description: str(update.description) ?? previous.description,
    summary: str(update.summary) ?? previous.summary,
    state,
  };
  return next;
}

function recordBackgroundResult(items: TranscriptItem[], task: BackgroundTask, replay: boolean): TranscriptItem[] {
  if (!isBackgroundTaskOutcome(task.state)) return items;
  const description = task.description || task.name || task.id;
  const result: BackgroundTaskResult = {
    kind: "background_result",
    taskId: task.id,
    taskType: task.type,
    state: task.state,
    description,
    summary: task.summary === description ? "" : task.summary,
  };
  const index = items.findIndex((item) => item.kind === "background_result" && item.taskId === task.id);
  if (index < 0) return appendItem(items, result, replay);
  const previous = items[index] as BackgroundTaskResult;
  if (previous.state === result.state && previous.description === result.description && previous.summary === result.summary) return items;
  return replaceItem(items, index, result, replay);
}

/** Strip wrappers like `/bin/zsh -lc 'cat a'` */
export function unwrapShell(cmd: string): string {
  const m = cmd.match(/^\/bin\/(?:ba|z)?sh -l?c '([\s\S]*)'$/);
  return m ? m[1].replace(/'\\''/g, "'") : cmd;
}

function commandOf(input: Record<string, unknown>): string | null {
  const c = input.command ?? input.cmd;
  if (typeof c === "string" && c) return unwrapShell(c);
  if (Array.isArray(c) && c.every((x) => typeof x === "string")) {
    // The ["bash", "-lc", "…"] form
    const a = c as string[];
    if (a.length === 3 && /sh$/.test(a[0]) && /^-l?c$/.test(a[1])) return a[2];
    return a.join(" ");
  }
  return null;
}

/** Text chunks in content. Claude wraps them in ```console … ``` */
function contentText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  const texts = content
    .map((c) =>
      (c as { type?: string; content?: { type?: string; text?: unknown } })?.type === "content"
        ? (c as { content?: { text?: unknown } }).content?.text
        : undefined,
    )
    .filter((x): x is string => typeof x === "string");
  if (texts.length === 0) return null;
  return texts.map((x) => x.replace(/^```[\w-]*\n([\s\S]*?)\n?```$/, "$1")).join("\n");
}

function resultOf(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const o = raw as { output?: unknown; stdout?: unknown; stderr?: unknown };
    if (typeof o.output === "string") return o.output;
    if (typeof o.stdout === "string") return [o.stdout, typeof o.stderr === "string" ? o.stderr : ""].filter(Boolean).join("\n");
  }
  return null;
}

/** Overlay a tool_call or tool_call_update onto the current state (per ACP, only the fields present are replaced) */
function mergeTool(prev: ToolCall | null, update: AcpUpdate, now: number | null): ToolCall {
  const base: ToolCall = prev ?? {
    kind: "tool",
    id: String(update.toolCallId ?? ""),
    title: "",
    toolKind: "other",
    status: "pending",
    diffs: [],
    command: null,
    path: null,
    note: null,
    stream: "",
    result: "",
    exitCode: null,
    toolName: null,
    background: false,
    refs: [],
    startedAt: now,
    endedAt: null,
  };
  const next: ToolCall = { ...base };
  if (str(update.title)) next.title = update.title as string;
  if (str(update.kind)) next.toolKind = update.kind as string;
  if (str(update.status)) next.status = update.status as string;
  const input = update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput) ? (update.rawInput as Record<string, unknown>) : null;
  const meta0 = update._meta as { claudeCode?: { toolName?: unknown } } | undefined;
  next.toolName = str(meta0?.claudeCode?.toolName) ?? str(update.name) ?? next.toolName;
  if (input) {
    if (input.run_in_background === true) next.background = true;
    const refs = ["shell_id", "bash_id", "task_id"].map((k) => str(input[k])).filter((x): x is string => !!x);
    if (refs.length) next.refs = refs;
    next.command = commandOf(input) ?? next.command;
    next.path = str(input.file_path) ?? str(input.path) ?? str(input.filePath) ?? next.path;
    next.note = str(input.description) ?? next.note;
  }
  const locs = Array.isArray(update.locations) ? (update.locations as { path?: unknown }[]) : [];
  if (locs.length && str(locs[0]?.path)) next.path = locs[0].path as string;
  if (Array.isArray(update.content)) {
    const diffs = diffsOf(update);
    // Keep diffs even if a later update replaces content (Claude sends only the result text at the end)
    if (diffs.length) next.diffs = diffs;
    const text = contentText(update.content);
    // Don't use text identical to the description as the result
    if (text && text !== next.note) next.result = text;
  }
  const raw = resultOf(update.rawOutput);
  if (raw) next.result = raw;
  const meta = (update._meta ?? {}) as { terminal_output_delta?: { data?: unknown }; terminal_exit?: { exit_code?: unknown } };
  if (typeof meta.terminal_output_delta?.data === "string") next.stream = base.stream + meta.terminal_output_delta.data;
  if (typeof meta.terminal_exit?.exit_code === "number") next.exitCode = meta.terminal_exit.exit_code;
  if (next.endedAt == null && (next.status === "completed" || next.status === "failed")) next.endedAt = now;
  return next;
}

/** now is the event time (ms). When rebuilding from the log, pass the logged time */
export function applyUpdate(t: Transcript, update: AcpUpdate, now: number | null = Date.now()): Transcript {
  return reduceUpdate(t, update, now);
}

function reduceUpdate(t: Transcript, update: AcpUpdate, now: number | null, historyTools?: Map<string, number>): Transcript {
  const replay = historyTools !== undefined;
  const kind = update.sessionUpdate;
  switch (kind) {
    case "plyfold_mailbox_turn":
      return typeof update.text === "string" ? beginTurn(t, update.text, [], now) : t;
    case "plyfold_prompt_injected":
      return addPromptBlocks(t, update.prompt, now, replay);
    case "user_message_chunk":
      // Skip your own messages echoed back during a turn; they were added when sent
      if (t.inTurn) return t;
      return { ...t, items: appendText(t.items, "user", text(update), replay) };
    case "agent_message_chunk":
      return { ...t, items: appendText(t.items, "agent", text(update), replay) };
    case "agent_thought_chunk":
      return { ...t, items: appendText(t.items, "thought", text(update), replay) };
    case "async_task_spawned":
    case "async_task_progress":
    case "async_task_state_update": {
      const backgroundTasks = updateBackgroundTask(t.backgroundTasks, update);
      if (backgroundTasks === t.backgroundTasks) return t;
      const task = kind === "async_task_state_update" ? backgroundTasks.find((task) => task.id === update.asyncTaskId) : undefined;
      return {
        ...t,
        backgroundTasks,
        items: task ? recordBackgroundResult(t.items, task, replay) : t.items,
        toolsVersion: t.toolsVersion + 1,
      };
    }
    case "tool_call":
    case "tool_call_update": {
      const id = String(update.toolCallId ?? "");
      // The same tool_call id can arrive twice (e.g. history replayed on reload); merge in that case.
      // Search from the end during live updates since active tool calls are almost always near the tail.
      let at = -1;
      if (historyTools) {
        at = historyTools.get(id) ?? -1;
      } else {
        for (let i = t.items.length - 1; i >= 0; i--) {
          const it = t.items[i];
          if (it.kind === "tool" && it.id === id) {
            at = i;
            break;
          }
        }
      }
      if (at < 0) {
        if (kind === "tool_call_update" && !id) return t;
        historyTools?.set(id, t.items.length);
        return { ...t, items: appendItem(t.items, mergeTool(null, update, now), replay), toolsVersion: t.toolsVersion + 1 };
      }
      return { ...t, items: replaceItem(t.items, at, mergeTool(t.items[at] as ToolCall, update, now), replay), toolsVersion: t.toolsVersion + 1 };
    }
    case "plan": {
      const entries = (Array.isArray(update.entries) ? update.entries : []).map((e) => ({
        content: String((e as { content?: unknown }).content ?? ""),
        status: String((e as { status?: unknown }).status ?? "pending"),
      }));
      // Keep a single plan and replace it on update
      const rest: TranscriptItem[] = t.items.filter((it) => it.kind !== "plan");
      if (historyTools && rest.length !== t.items.length) {
        historyTools.clear();
        rest.forEach((item, index) => {
          if (item.kind === "tool") historyTools.set(item.id, index);
        });
      }
      rest.push({ kind: "plan", entries });
      return { ...t, items: rest, toolsVersion: t.toolsVersion + 1 };
    }
    default:
      return t;
  }
}

function addUserPrompt(t: Transcript, prompt: string, attachments: AttachmentPreview[], at: number | null, replay = false): Transcript {
  const message = mailboxPrompt(prompt);
  if (message && message.kind !== "handoff") {
    return {
      ...t,
      items: appendItem(t.items, { kind: "session_received", sender: message.peer, reply: message.kind === "reply", text: message.text, at }, replay),
    };
  }
  const item: TranscriptItem = {
    kind: "user",
    text: message?.text ?? prompt,
    ...(message ? { recipient: message.peer } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(at ? { at } : {}),
  };
  return { ...t, items: appendItem(t.items, item, replay) };
}

function addPromptBlocks(t: Transcript, prompt: unknown, at: number | null, replay: boolean): Transcript {
  const blocks = Array.isArray(prompt) ? (prompt as { type?: string; text?: string }[]) : [];
  const text = blocks.map((b) => (b.type === undefined || b.type === "text" ? (b.text ?? "") : "")).join("");
  return addUserPrompt(t, text, previewsOfPrompt(blocks), at, replay);
}

export function beginTurn(t: Transcript, prompt: string, attachments: AttachmentPreview[] = [], at: number | null = Date.now()): Transcript {
  return addUserPrompt({ ...t, inTurn: true }, prompt, attachments, at);
}

export function endTurn(
  t: Transcript,
  stats: TurnStats | null,
  stopReason: string | null,
  error: string | null,
  endedAt: number | null = Date.now(),
): Transcript {
  return finishTurn(t, stats, stopReason, error, endedAt, false);
}

function finishTurn(
  t: Transcript,
  stats: TurnStats | null,
  stopReason: string | null,
  error: string | null,
  endedAt: number | null,
  replay: boolean,
): Transcript {
  return { ...t, inTurn: false, items: appendItem(t.items, { kind: "stats", stats, stopReason, error, endedAt }, replay) };
}

export function addNotice(t: Transcript, message: string, level: NoticeLevel = "info"): Transcript {
  return { ...t, items: appendItem(t.items, noticeItem(message, level)) };
}

function noticeItem(message: string, level: NoticeLevel): TranscriptItem {
  return level === "info" ? { kind: "notice", text: message } : { kind: "notice", text: message, level };
}

export function addShell(t: Transcript, run: number, command: string): Transcript {
  return { ...t, items: [...t.items, { kind: "shell", run, command, output: "", status: "running", code: null, truncated: false }] };
}

/** Change one shell run (output arriving, or its end) */
export function updateShell(t: Transcript, run: number, change: (s: ShellRun) => ShellRun): Transcript {
  let at = -1;
  for (let i = t.items.length - 1; i >= 0; i--) {
    const it = t.items[i];
    if (it.kind === "shell" && it.run === run) {
      at = i;
      break;
    }
  }
  if (at < 0) return t;
  const items = [...t.items];
  items[at] = change(items[at] as ShellRun);
  return { ...t, items };
}

/** Stop reason for a turn cut off by the agent stopping (the app quit or crashed, or the agent exited) */
export const INTERRUPTED = "interrupted";

/** Rebuild the conversation from the saved ACP traffic (readable even when the agent is stopped) */
/** Event-log notes written by the engine around a session/load history resend (plyfold-core REPLAY_BEGIN / REPLAY_END) */
export const REPLAY_BEGIN = "replay:begin";
export const REPLAY_END = "replay:end";

/** Rebuild the conversation from stored ACP traffic (readable even when the agent is not running) */
export function fromHistory(events: EventRecord[]): Transcript {
  let t = emptyTranscript();
  const historyTools = new Map<string, number>();
  // Between these notes the agent was resending history for session/load; the conversation is already here once
  let replaying = false;
  let loadId: unknown = null;
  const steering = new Map<unknown, unknown>();
  let startedAt = 0;
  // First streamed text and the characters since, as the engine's turn clock counts them (message and thought chunks)
  let firstTextAt = 0;
  let chars = 0;
  for (const e of events) {
    if (e.kind === "note" && (e.payload === REPLAY_BEGIN || e.payload === REPLAY_END)) {
      replaying = e.payload === REPLAY_BEGIN;
      continue;
    }
    // The agent stopped (or the app quit, and marked it closed on the next start) in the middle of a turn: that turn
    // will never get its answer, so close it as interrupted rather than leave it looking like it is still generating
    if (e.kind === "status") {
      if (t.inTurn && (e.payload === "closed" || e.payload === "error")) {
        t = finishTurn(t, null, INTERRUPTED, null, e.ts || null, true);
        startedAt = 0;
      }
      continue;
    }
    if (e.kind.startsWith("note")) {
      // Skip boilerplate like the startup note
      if (!e.payload.startsWith("起動:")) {
        appendItem(t.items, noticeItem(e.payload, e.kind === "note" ? "info" : (e.kind.slice(5) as NoticeLevel)), true);
      }
      continue;
    }
    const inbound = e.kind === "frame_in" || e.kind === "fork_in";
    const outbound = e.kind === "frame_out" || e.kind === "fork_out";
    if (!inbound && !outbound) continue;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(e.payload);
    } catch {
      continue;
    }
    // The frames themselves also bracket the resend: from the session/load request to its response.
    // This catches logs written before the markers existed
    if (outbound && msg.method === "session/load") {
      loadId = msg.id ?? null;
      continue;
    }
    if (loadId !== null && inbound && msg.id === loadId && (msg.result !== undefined || msg.error !== undefined)) {
      loadId = null;
      continue;
    }
    if (replaying || loadId !== null) continue;
    const params = msg.params as { prompt?: unknown } | undefined;
    if (outbound && msg.method === "initialize") steering.clear();
    if (outbound && msg.method === "_session/steering") {
      steering.set(msg.id, params?.prompt);
    } else if (inbound && !msg.method && steering.has(msg.id)) {
      if ((msg.result as { outcome?: string } | undefined)?.outcome === "injected") t = addPromptBlocks(t, steering.get(msg.id), e.ts || null, true);
      steering.delete(msg.id);
    } else if (outbound && msg.method === "session/prompt") {
      t = addPromptBlocks({ ...t, inTurn: true }, params?.prompt, e.ts || null, true);
      startedAt = e.ts;
      firstTextAt = 0;
      chars = 0;
    } else if (inbound && msg.method === "session/update") {
      const params = msg.params as { update?: AcpUpdate } | undefined;
      if (params?.update) {
        t = reduceUpdate(t, params.update, e.ts || null, historyTools);
        const u = params.update as { sessionUpdate?: string; content?: { text?: unknown } };
        if ((u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") && typeof u.content?.text === "string") {
          if (firstTextAt === 0) firstTextAt = e.ts;
          chars += [...u.content.text].length;
        }
      }
    } else if (inbound && t.inTurn && msg.result && typeof msg.result === "object") {
      const result = msg.result as { stopReason?: string; usage?: Record<string, number> };
      if (typeof result.stopReason === "string") {
        const u = result.usage;
        const elapsed = startedAt > 0 ? Math.max(0, e.ts - startedAt) : 0;
        // Same rule as the engine: tokens over the time since the first text, or characters / 4 when no count came
        const genSecs = firstTextAt > 0 ? Math.max(0, e.ts - firstTextAt) / 1000 : 0;
        const ttft = firstTextAt > 0 && startedAt > 0 ? Math.max(0, firstTextAt - startedAt) : null;
        const outTokens = u?.outputTokens ?? 0;
        const estimated = !(outTokens > 0);
        const rate = genSecs < 0.2 ? null : outTokens > 0 ? outTokens / genSecs : chars > 0 ? chars / 4 / genSecs : null;
        const stats: TurnStats | null =
          u || elapsed > 0
            ? {
                usage: u
                  ? {
                      input: u.inputTokens ?? 0,
                      output: u.outputTokens ?? 0,
                      cached_read: u.cachedReadTokens ?? 0,
                      cached_write: u.cachedWriteTokens ?? 0,
                      thought: u.thoughtTokens ?? 0,
                      total: u.totalTokens ?? 0,
                    }
                  : null,
                elapsed_ms: elapsed,
                ttft_ms: ttft,
                tokens_per_sec: rate,
                estimated: rate != null && estimated,
              }
            : null;
        t = finishTurn(t, stats, result.stopReason, null, e.ts || null, true);
        startedAt = 0;
        firstTextAt = 0;
        chars = 0;
      }
    }
  }
  return t;
}
