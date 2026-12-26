// Builds a session's conversation from engine events (or the saved log). Pure functions only

import { t as translate } from "@/i18n";
import { lineDiff } from "@/lib/lineDiff";
import { previewsOfPrompt, type AttachmentPreview } from "@/lib/attachments";
import { mailboxPrompt, profilePrompt, type SessionPeer, type SessionRecipient } from "@/lib/sessionAddress";
import { isRewindContext } from "./rewind";
import type {
  AcpUpdate,
  AgentForm,
  EventRecord,
  FormChoice,
  FormField,
  FormOutcome,
  FormValue,
  NoticeLevel,
  PermissionChoice,
  SubagentInfo,
  SubagentState,
  TurnStats,
} from "@/lib/types";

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

/** The most of a file's old and new text an edit keeps in the transcript; a bigger edit keeps only its counts */
const DIFF_KEEP = 200_000;

/** An edit as the transcript keeps it: whole while small, its line counts only when large */
export function keptDiff(path: string, oldText: string | null, newText: string): DiffPreview {
  if ((oldText?.length ?? 0) + newText.length <= DIFF_KEEP) return { path, oldText, newText };
  const { added, removed } = lineDiff(oldText, newText, 0);
  return { path, oldText: null, newText: "", omitted: { added, removed, created: oldText === null } };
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

/** Extract text from a session_message / session_message_chunk (content can be a single block or an array of blocks). */
export function sessionMessageText(update: AcpUpdate): string {
  const c = update.content;
  if (Array.isArray(c)) {
    return c
      .map((b) => {
        if (!b || typeof b !== "object") return "";
        const blk = b as { type?: unknown; text?: unknown };
        return (blk.type === undefined || blk.type === "text") && typeof blk.text === "string" ? blk.text : "";
      })
      .join("");
  }
  return text(update);
}

/** Merge consecutive text chunks of the same kind */
function appendText(items: TranscriptItem[], kind: "user" | "agent" | "thought", t: string, replay: boolean): TranscriptItem[] {
  if (!t) return items;
  const index = lastConversationItemIndex(items);
  const last = items[index];
  if (last?.kind === kind) return replaceItem(items, index, { kind, text: last.text + t }, replay);
  return appendItem(items, { kind, text: t }, replay);
}

/**
 * The main agent of this turn is only waiting for its subagents: one of them is still active, the main agent runs no
 * tool of its own, and it has not written anything since. The turn is still open, but nothing is happening in it.
 * `quiet`: the main agent's message has ended and it has sent nothing since, so text it wrote after starting a subagent
 * no longer counts as work (it often says what it is waiting for, then stops)
 */
export function waitingOnSubagents(items: TranscriptItem[], quiet = false): boolean {
  let active = false;
  for (let i = items.length - 1; i >= 0 && items[i].kind !== "user" && items[i].kind !== "session_received"; i--) {
    const it = items[i];
    if (it.kind === "tool" && (it.status === "pending" || it.status === "in_progress")) return false;
    // Text after the last subagent card: the main agent is at work again
    if (!active && !quiet && (it.kind === "agent" || it.kind === "thought")) return false;
    if (it.kind === "subagent" && (it.state === "running" || it.state === "waiting" || it.state === "requires_action")) active = true;
  }
  return active;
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
    .map((c) => keptDiff(c.path, c.oldText ?? null, c.newText));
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
function unwrapShell(cmd: string): string {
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

const QUESTION_TOOL_NAMES = new Set(["askuserquestion", "ask_question", "request_user_input", "ask_user", "ask_followup_question"]);

function normalizeToolName(name: string | null): string {
  if (!name) return "";
  const lower = name.toLowerCase();
  const afterColon = lower.includes(":") ? lower.slice(lower.lastIndexOf(":") + 1) : lower;
  return afterColon.includes("__") ? afterColon.slice(afterColon.lastIndexOf("__") + 2) : afterColon;
}

function formChoicesOf(field: FormField | undefined): FormChoice[] | undefined {
  if (!field || (field.type !== "array" && field.type !== "string")) return;
  const titled = field.type === "array" ? field.items?.anyOf : field.oneOf;
  const values = field.type === "array" ? field.items?.enum : field.enum;
  if (Array.isArray(titled)) return titled.filter((option): option is FormChoice => typeof option?.const === "string");
  if (Array.isArray(values)) return values.filter((value): value is string => typeof value === "string").map((value) => ({ const: value }));
}

function optionTitle(choice: FormChoice): string {
  return typeof choice.title === "string" && choice.title ? choice.title : choice.const;
}

function entriesFromSchema(schema: AgentForm["schema"] | undefined): QuestionEntry[] {
  if (!schema?.properties || typeof schema.properties !== "object") return [];
  return Object.entries(schema.properties).map(([key, field]) => {
    const options = formChoicesOf(field)?.map(optionTitle);
    return {
      key,
      label: typeof field?.title === "string" && field.title ? field.title : key,
      ...(typeof field?.description === "string" && field.description ? { description: field.description } : {}),
      ...(options?.length ? { options } : {}),
    };
  });
}

function formatFormValue(field: FormField | undefined, value: FormValue): { answer?: string; booleanAnswer?: boolean } {
  if (typeof value === "boolean") return { booleanAnswer: value };
  if (typeof value === "number") return { answer: String(value) };
  const choices = formChoicesOf(field);
  const labelOf = (raw: string) => {
    const match = choices?.find((c) => c.const === raw);
    return match ? optionTitle(match) : raw;
  };
  if (Array.isArray(value)) return { answer: value.map(labelOf).join(", ") };
  return { answer: labelOf(value) };
}

function applyFormAnswers(entries: QuestionEntry[], schema: AgentForm["schema"] | undefined, content: Record<string, FormValue>): QuestionEntry[] {
  const props = schema?.properties ?? {};
  const seen = new Set<string>();
  const next = entries.map((entry) => {
    seen.add(entry.key);
    const val = content[entry.key];
    if (val === undefined) return entry;
    const formatted = formatFormValue(props[entry.key], val);
    return { ...entry, answer: formatted.answer, booleanAnswer: formatted.booleanAnswer };
  });
  for (const [key, val] of Object.entries(content)) {
    if (seen.has(key) || val === undefined) continue;
    const formatted = formatFormValue(props[key], val);
    next.push({ key, label: props[key]?.title || key, answer: formatted.answer, booleanAnswer: formatted.booleanAnswer });
  }
  return next;
}

function isQuestionToolInput(input: Record<string, unknown> | null): boolean {
  if (!input || !Array.isArray(input.questions) || input.questions.length === 0) return false;
  return input.questions.some((q) => typeof q === "object" && q !== null && typeof (q as { question?: unknown }).question === "string");
}

function isQuestionToolUpdate(update: AcpUpdate, prevTool: ToolCall | null): boolean {
  const input = update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput) ? (update.rawInput as Record<string, unknown>) : null;
  const meta0 = update._meta as { claudeCode?: { toolName?: unknown } } | undefined;
  const rawName = str(meta0?.claudeCode?.toolName) ?? str(update.name) ?? prevTool?.toolName ?? null;
  const normalized = normalizeToolName(rawName);
  if (QUESTION_TOOL_NAMES.has(normalized)) return true;
  const kind = str(update.kind) ?? prevTool?.toolKind ?? "other";
  if (normalized === "question" && (isQuestionToolInput(input) || kind === "other")) return true;
  return kind === "other" && isQuestionToolInput(input);
}

function entriesFromToolInput(input: Record<string, unknown> | null): QuestionEntry[] {
  if (!input || !Array.isArray(input.questions)) return [];
  const entries: QuestionEntry[] = [];
  input.questions.forEach((raw, index) => {
    if (!raw || typeof raw !== "object") return;
    const q = raw as { id?: unknown; question?: unknown; header?: unknown; description?: unknown; options?: unknown };
    const question = str(q.question) ?? "";
    const header = str(q.header);
    const label = question || header || String(index + 1);
    const description = header && header !== label ? header : (str(q.description) ?? undefined);
    let options: string[] | undefined;
    if (Array.isArray(q.options)) {
      const parsed = q.options
        .map((opt) => {
          if (typeof opt === "string") return opt;
          if (opt && typeof opt === "object") {
            const o = opt as { label?: unknown; title?: unknown; const?: unknown };
            return str(o.label) ?? str(o.title) ?? str(o.const);
          }
          return null;
        })
        .filter((x): x is string => !!x);
      if (parsed.length) options = parsed;
    }
    entries.push({
      key: str(q.id) ?? header ?? String(index),
      label,
      ...(description ? { description } : {}),
      ...(options ? { options } : {}),
    });
  });
  return entries;
}

function parseIndexedAnswers(text: string): Map<number, string> | null {
  const lines = text.split("\n");
  const out = new Map<number, string>();
  let current: number | null = null;
  for (const line of lines) {
    const match = line.match(/^A(\d+):\s?(.*)$/);
    if (match) {
      current = Number(match[1]) - 1;
      out.set(current, match[2]);
    } else if (current !== null) {
      out.set(current, `${out.get(current) ?? ""}\n${line}`);
    }
  }
  return out.size > 0 ? out : null;
}

function parseClaudeAnsweredText(text: string): Map<string, string> | null {
  const prefix = "User has answered your questions:";
  const idx = text.indexOf(prefix);
  if (idx < 0) return null;
  const body = text.slice(idx + prefix.length);
  const out = new Map<string, string>();
  const re = /"((?:\\.|[^"\\])*)"="((?:\\.|[^"\\])*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(body)) !== null) {
    out.set(match[1].replace(/\\"/g, '"'), match[2].replace(/\\"/g, '"'));
  }
  return out.size > 0 ? out : null;
}

function applyToolAnswers(entries: QuestionEntry[], rawOutput: unknown, resultText: string | null): { entries: QuestionEntry[]; rawResult?: string } {
  const answersObj =
    rawOutput && typeof rawOutput === "object" && !Array.isArray(rawOutput) && (rawOutput as { answers?: unknown }).answers
      ? (rawOutput as { answers: unknown }).answers
      : null;
  if (answersObj && typeof answersObj === "object" && !Array.isArray(answersObj)) {
    const map = answersObj as Record<string, unknown>;
    if (entries.length === 0) {
      const created = Object.entries(map)
        .filter(([, v]) => v != null)
        .map(([k, v]) => ({ key: k, label: k, answer: Array.isArray(v) ? v.map(String).join(", ") : String(v) }));
      return { entries: created };
    }
    let matched = false;
    const next = entries.map((entry, index) => {
      const val = map[entry.label] ?? map[entry.key] ?? (entry.description ? map[entry.description] : undefined) ?? map[String(index)];
      if (val == null) return entry;
      matched = true;
      return { ...entry, answer: Array.isArray(val) ? val.map(String).join(", ") : String(val) };
    });
    if (matched) return { entries: next };
  }
  if (resultText) {
    const indexed = parseIndexedAnswers(resultText);
    if (indexed) {
      if (entries.length === 0) {
        return {
          entries: [...indexed.entries()].map(([i, answer]) => ({ key: String(i), label: `Q${i + 1}`, answer })),
        };
      }
      const next = entries.map((entry, index) => {
        const answer = indexed.get(index);
        return answer !== undefined ? { ...entry, answer } : entry;
      });
      return { entries: next };
    }
    const claude = parseClaudeAnsweredText(resultText);
    if (claude) {
      if (entries.length === 0) {
        return { entries: [...claude.entries()].map(([label, answer], i) => ({ key: String(i), label, answer })) };
      }
      let matched = false;
      const next = entries.map((entry) => {
        const answer = claude.get(entry.label) ?? claude.get(entry.key) ?? (entry.description ? claude.get(entry.description) : undefined);
        if (answer === undefined) return entry;
        matched = true;
        return { ...entry, answer };
      });
      if (matched) return { entries: next };
    }
    return { entries, rawResult: resultText };
  }
  return { entries };
}

function mergeQuestionTool(prev: QuestionCallItem | null, prevTool: ToolCall | null, update: AcpUpdate): QuestionCallItem {
  const id = String(update.toolCallId ?? prev?.toolCallId ?? prevTool?.id ?? "");
  const input = update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput) ? (update.rawInput as Record<string, unknown>) : null;
  const parsedEntries = entriesFromToolInput(input);
  // If a form already populated entries/schema and resolved the question, keep the structured form answers.
  const resolvedByForm = !!prev?.schema && prev.status !== "pending";
  let entries = prev?.entries ?? [];
  if (!prev?.schema && parsedEntries.length > 0) {
    entries = parsedEntries.map((entry, i) => ({
      ...entry,
      ...(entries[i]?.answer !== undefined ? { answer: entries[i].answer } : {}),
      ...(entries[i]?.booleanAnswer !== undefined ? { booleanAnswer: entries[i].booleanAnswer } : {}),
    }));
  }
  const text = Array.isArray(update.content) ? contentText(update.content) : null;
  const raw = resultOf(update.rawOutput);
  const resultText = raw ?? text ?? prevTool?.result ?? null;
  let rawResult = prev?.rawResult;
  if (!resolvedByForm && (update.rawOutput !== undefined || resultText)) {
    const applied = applyToolAnswers(entries, update.rawOutput, resultText || null);
    entries = applied.entries;
    if (applied.rawResult) rawResult = applied.rawResult;
  }
  const rawStatus = str(update.status) ?? prevTool?.status ?? null;
  let status: QuestionStatus = prev?.status ?? "pending";
  if (!resolvedByForm && rawStatus) {
    if (rawStatus === "completed") status = "answered";
    else if (rawStatus === "failed") status = "cancelled";
    else if (rawStatus === "pending" || rawStatus === "in_progress") status = "pending";
  }
  const title = str(update.title) ?? prevTool?.title ?? "";
  const question = prev?.schema && prev.question ? prev.question : entries[0]?.label || prev?.question || title;
  return {
    kind: "question",
    id: prev?.id ?? id,
    toolCallId: id || prev?.toolCallId || null,
    question,
    entries,
    ...(prev?.schema ? { schema: prev.schema } : {}),
    status,
    ...(rawResult ? { rawResult } : {}),
  };
}

/** Record an agent form question (ACP elicitation or Antigravity fixed choices) in the transcript */
export function recordFormRequested(
  t: Transcript,
  form: { id: string; toolCallId?: string | null; message: string; schema?: AgentForm["schema"] },
  replay = false,
  historyTools?: Map<string, number>,
): Transcript {
  const entries = entriesFromSchema(form.schema);
  const question = form.message || entries[0]?.label || "";
  // 1. Replace an existing tool or question item with the same toolCallId (e.g. Antigravity interaction_...).
  if (form.toolCallId) {
    let at = historyTools ? (historyTools.get(form.toolCallId) ?? -1) : -1;
    if (at < 0) {
      for (let i = t.items.length - 1; i >= 0; i--) {
        const it = t.items[i];
        if ((it.kind === "tool" && it.id === form.toolCallId) || (it.kind === "question" && it.toolCallId === form.toolCallId)) {
          at = i;
          break;
        }
      }
    }
    if (at >= 0) {
      const existing = t.items[at];
      const item: QuestionCallItem = {
        kind: "question",
        id: form.id,
        toolCallId: form.toolCallId,
        question: question || (existing.kind === "question" ? existing.question : existing.kind === "tool" ? existing.title : ""),
        entries: entries.length ? entries : existing.kind === "question" ? existing.entries : [],
        ...(form.schema ? { schema: form.schema } : {}),
        status: "pending",
      };
      historyTools?.set(form.toolCallId, at);
      return { ...t, items: replaceItem(t.items, at, item, replay), toolsVersion: t.toolsVersion + 1 };
    }
  } else {
    // 2. If a question tool call (without a form attached yet) is currently pending, pair this form with it to avoid duplicates.
    for (let i = t.items.length - 1; i >= 0; i--) {
      const it = t.items[i];
      if (it.kind === "user" || it.kind === "session_received" || it.kind === "stats") break;
      if (it.kind === "question" && it.status === "pending" && it.toolCallId && !it.schema) {
        const item: QuestionCallItem = {
          ...it,
          id: form.id,
          question: question || it.question,
          entries: entries.length ? entries : it.entries,
          ...(form.schema ? { schema: form.schema } : {}),
        };
        return { ...t, items: replaceItem(t.items, i, item, replay), toolsVersion: t.toolsVersion + 1 };
      }
    }
  }
  const item: QuestionCallItem = {
    kind: "question",
    id: form.id,
    ...(form.toolCallId ? { toolCallId: form.toolCallId } : {}),
    question,
    entries,
    ...(form.schema ? { schema: form.schema } : {}),
    status: "pending",
  };
  if (form.toolCallId) historyTools?.set(form.toolCallId, t.items.length);
  return { ...t, items: appendItem(t.items, item, replay), toolsVersion: t.toolsVersion + 1 };
}

/** Update a recorded form question once answered, skipped, cancelled, or withdrawn */
export function recordFormResolved(t: Transcript, formId: string, outcome?: FormOutcome, replay = false): Transcript {
  let at = -1;
  for (let i = t.items.length - 1; i >= 0; i--) {
    const it = t.items[i];
    if (it.kind === "question" && it.id === formId) {
      at = i;
      break;
    }
  }
  // Fallback when a pending question was loaded from history under a synthetic ID and resolved live.
  if (at < 0) {
    for (let i = t.items.length - 1; i >= 0; i--) {
      const it = t.items[i];
      if (it.kind === "question" && it.status === "pending") {
        at = i;
        break;
      }
    }
  }
  if (at < 0) return t;
  const prev = t.items[at] as QuestionCallItem;
  let status: QuestionStatus = "answered";
  let entries = prev.entries;
  if (outcome?.action === "accept") {
    status = "answered";
    entries = applyFormAnswers(prev.entries, prev.schema, outcome.content);
  } else if (outcome?.action === "decline") {
    status = "declined";
  } else if (outcome?.action === "cancel") {
    status = "cancelled";
  } else if (outcome?.action === "withdrawn") {
    status = "withdrawn";
  }
  const next: QuestionCallItem = { ...prev, status, entries };
  return { ...t, items: replaceItem(t.items, at, next, replay), toolsVersion: t.toolsVersion + 1 };
}

/** Mark any still-pending questions as cancelled when a turn ends or the session closes */
export function cancelPendingQuestions(t: Transcript, replay = false): Transcript {
  let items = t.items;
  let changed = false;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "question" && it.status === "pending") {
      items = replaceItem(items, i, { ...it, status: "cancelled" }, replay || changed);
      changed = true;
    }
  }
  return changed ? { ...t, items, toolsVersion: t.toolsVersion + 1 } : t;
}

/** Align pending questions loaded from history with live form IDs so subsequent form_resolved updates them */
export function reconcilePendingForms(t: Transcript, forms: AgentForm[]): Transcript {
  if (!forms.length) return t;
  let next = t;
  const used = new Set<number>();
  for (const form of forms) {
    const exact = next.items.some((it) => it.kind === "question" && it.id === form.id);
    if (exact) continue;
    let matched = -1;
    for (let i = next.items.length - 1; i >= 0; i--) {
      if (used.has(i)) continue;
      const it = next.items[i];
      if (it.kind === "question" && it.status === "pending" && (!form.message || it.question === form.message)) {
        matched = i;
        break;
      }
    }
    if (matched >= 0) {
      used.add(matched);
      const prev = next.items[matched] as QuestionCallItem;
      next = { ...next, items: replaceItem(next.items, matched, { ...prev, id: form.id, schema: form.schema }, false) };
    } else {
      next = recordFormRequested(next, form, false);
    }
  }
  return next;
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
    if (typeof input.text === "string" && ("grant" in input || "session" in input)) next.mail = { to: str(input.session) ?? null, text: input.text };
  }
  const locs = Array.isArray(update.locations) ? (update.locations as { path?: unknown }[]) : [];
  if (locs.length && str(locs[0]?.path)) next.path = locs[0].path as string;
  if (Array.isArray(update.content)) {
    const diffs = diffsOf(update);
    // Keep diffs even if a later update replaces content (Claude sends only the result text at the end)
    if (diffs.length) next.diffs = diffs;
    const text = contentText(update.content);
    // Don't use text identical to the description as the result
    if (text && text !== next.note) next.result = capOutput(text);
  }
  const raw = resultOf(update.rawOutput);
  if (raw) next.result = capOutput(raw);
  const meta = (update._meta ?? {}) as { terminal_output_delta?: { data?: unknown }; terminal_exit?: { exit_code?: unknown } };
  if (typeof meta.terminal_output_delta?.data === "string") next.stream = capStream(base.stream + meta.terminal_output_delta.data);
  if (typeof meta.terminal_exit?.exit_code === "number") next.exitCode = meta.terminal_exit.exit_code;
  if (next.endedAt == null && (next.status === "completed" || next.status === "failed")) next.endedAt = now;
  return next;
}

/**
 * How much of a tool's output the transcript keeps. A file read or a test log can be megabytes, the view shows a
 * few screens of it, and every open session holds its whole transcript
 */
const OUTPUT_KEEP = 64_000;

/** The start and the end of a long output (where a file begins and where a failure is printed), with the middle left out */
export function capOutput(text: string, keep = OUTPUT_KEEP): string {
  if (text.length <= keep) return text;
  const half = Math.floor(keep / 2);
  const omitted = text.length - half * 2;
  return `${text.slice(0, half)}\n\n${translate("transcript.outputOmitted", { count: omitted.toLocaleString() })}\n\n${text.slice(text.length - half)}`;
}

/** Live terminal output: only the end matters while it is still coming in */
function capStream(text: string, keep = OUTPUT_KEEP): string {
  return text.length <= keep ? text : text.slice(text.length - keep);
}

const subagentToolKey = (subagentId: string) => `subagent:${subagentId}`;
const GENERATION_SUFFIX = /:generation:\d+$/;

/** Strip trailing `:generation:<N>` suffix used by `claude-agent-acp` AIR mode when resuming a subagent. */
export function canonicalSubagentId(id: string): string {
  const base = id.replace(GENERATION_SUFFIX, "");
  return base || id;
}

function isSubagentGeneration(id: string): boolean {
  return GENERATION_SUFFIX.test(id) && canonicalSubagentId(id) !== id;
}

/** Parse `<task-notification>...</task-notification>` XML injected when a background task wakes a subagent. */
function parseTaskNotification(raw: string): { taskId: string | null; status: string | null; summary: string | null } | null {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith("<task-notification>")) return null;
  const tag = (name: string) => {
    const match = trimmed.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
    return match ? match[1].trim() || null : null;
  };
  return {
    taskId: tag("task-id"),
    status: tag("status"),
    summary: tag("summary"),
  };
}

function isSubagentHandbackTool(update: AcpUpdate, prev: ToolCall | null): boolean {
  const claudeName = str((update._meta as { claudeCode?: { toolName?: unknown } } | undefined)?.claudeCode?.toolName);
  const name = claudeName ?? str(update.name) ?? str(update.title) ?? prev?.toolName ?? null;
  return name === "SubagentHandback";
}

function mergeSubagentHandback(prev: SubagentHandbackItem | null, prevTool: ToolCall | null, update: AcpUpdate, now: number | null): SubagentHandbackItem {
  const id = String(update.toolCallId ?? prev?.id ?? prevTool?.id ?? "");
  const rawInput =
    update.rawInput && typeof update.rawInput === "object" && !Array.isArray(update.rawInput) ? (update.rawInput as { message?: unknown }) : null;
  const message = str(rawInput?.message) ?? prev?.message ?? "";
  const rawStatus = str(update.status) ?? prevTool?.status ?? "pending";
  const status: SubagentHandbackStatus = rawStatus === "completed" ? "delivered" : rawStatus === "failed" ? "failed" : (prev?.status ?? "sending");
  const startedAt = prev?.startedAt ?? prevTool?.startedAt ?? now;
  const endedAt = status === "delivered" || status === "failed" ? (prev?.endedAt ?? now) : null;
  return { kind: "subagent_handback", id, message, status, startedAt, endedAt };
}

function rebuildHistoryTools(items: TranscriptItem[], historyTools: Map<string, number>) {
  historyTools.clear();
  items.forEach((item, index) => {
    if (item.kind === "tool") historyTools.set(item.id, index);
    else if (item.kind === "subagent_handback") historyTools.set(item.id, index);
    else if (item.kind === "question" && item.toolCallId) historyTools.set(item.toolCallId, index);
    else if (item.kind === "subagent") historyTools.set(subagentToolKey(item.subagentId), index);
  });
}

function parseSubagentState(rawState: unknown): { state: SubagentState; stopReason: string | null } {
  if (!rawState || typeof rawState !== "object") return { state: "unknown", stopReason: null };
  const s = rawState as { state?: unknown; stopReason?: unknown };
  const stopReason = typeof s.stopReason === "string" ? s.stopReason : null;
  if (s.state === "running") return { state: "running", stopReason: null };
  if (s.state === "waiting") return { state: "waiting", stopReason: null };
  if (s.state === "idle") return { state: "idle", stopReason };
  if (s.state === "requires_action") return { state: "requires_action", stopReason: null };
  return { state: "unknown", stopReason: null };
}

function parseAirSubagentState(rawState: unknown): { state: SubagentState; stopReason: string | null } | null {
  switch (rawState) {
    case "running":
      return { state: "running", stopReason: null };
    case "completed":
      return { state: "idle", stopReason: "end_turn" };
    case "failed":
      return { state: "idle", stopReason: "error" };
    case "stopped":
    case "cancelled":
      return { state: "idle", stopReason: "cancelled" };
    default:
      return null;
  }
}

function mergeSubagentCall(prev: SubagentCallItem | null, update: AcpUpdate, now: number | null): SubagentCallItem {
  const rawId = str(update.sessionId);
  const subagentId = rawId ? canonicalSubagentId(rawId) : (prev?.subagentId ?? "");
  let title = prev?.title ?? null;
  if ("title" in update) title = update.title === null ? null : (str(update.title) ?? title);
  let description = prev?.description ?? null;
  if ("description" in update) description = update.description === null ? null : (str(update.description) ?? description);
  let canCancel = prev?.canCancel ?? false;
  if ("capabilities" in update) {
    canCancel = Boolean(update.capabilities && typeof update.capabilities === "object" && (update.capabilities as { cancel?: unknown }).cancel != null);
  }
  let state: SubagentState = prev?.state ?? "running";
  let stopReason: string | null = prev?.stopReason ?? null;
  if ("state" in update) {
    if (update.state === null) {
      state = "unknown";
      stopReason = null;
    } else {
      const parsed = parseSubagentState(update.state);
      state = parsed.state;
      stopReason = parsed.stopReason;
    }
  }
  const startedAt = prev?.startedAt ?? now;
  const endedAt =
    state === "idle" ? (prev?.endedAt ?? now) : state === "running" || state === "waiting" || state === "requires_action" ? null : (prev?.endedAt ?? null);
  return {
    kind: "subagent",
    subagentId,
    title,
    description,
    state,
    stopReason,
    canCancel,
    prompt: prev?.prompt ?? null,
    reply: prev?.reply ?? null,
    handedBack: prev?.handedBack,
    startedAt,
    endedAt,
  };
}

function mergeSubagentSpawned(prev: SubagentCallItem | null, update: AcpUpdate, now: number | null): SubagentCallItem {
  const rawId = str(update.subagentSessionId) ?? prev?.subagentId ?? "";
  const subagentId = canonicalSubagentId(rawId);
  const isGen = isSubagentGeneration(rawId);
  const name = str(update.name)?.trim() || null;
  const rawTask = str(update.task)?.trim() || null;
  const rawPrompt = str(update.prompt)?.trim() || null;
  const taskIsNotif = rawTask ? parseTaskNotification(rawTask) !== null : false;
  const promptIsNotif = rawPrompt ? parseTaskNotification(rawPrompt) !== null : false;
  const title = !isGen || !prev?.title ? (name ?? prev?.title ?? null) : prev.title;
  const description = !taskIsNotif && (!isGen || !prev?.description) ? (rawTask ?? prev?.description ?? null) : (prev?.description ?? null);
  const prompt = !promptIsNotif && !taskIsNotif && (!isGen || !prev?.prompt) ? (rawPrompt ?? rawTask ?? prev?.prompt ?? null) : (prev?.prompt ?? null);
  const canCancel =
    "capabilities" in update
      ? Boolean(update.capabilities && typeof update.capabilities === "object" && (update.capabilities as { cancel?: unknown }).cancel != null)
      : (prev?.canCancel ?? false);
  return {
    kind: "subagent",
    subagentId,
    title,
    description,
    state: "running",
    stopReason: null,
    canCancel,
    prompt,
    reply: prev?.reply ?? null,
    handedBack: prev?.handedBack,
    startedAt: prev?.startedAt ?? now,
    endedAt: null,
  };
}

function mergeSubagentStateUpdate(prev: SubagentCallItem | null, subagentId: string, update: AcpUpdate, now: number | null): SubagentCallItem | null {
  const parsed = parseAirSubagentState(update.state);
  if (!parsed) return prev;
  const startedAt = prev?.startedAt ?? now;
  const endedAt = parsed.state === "idle" ? (prev?.endedAt ?? now) : null;
  return {
    kind: "subagent",
    subagentId,
    title: prev?.title ?? null,
    description: prev?.description ?? null,
    state: parsed.state,
    stopReason: parsed.stopReason,
    canCancel: prev?.canCancel ?? false,
    prompt: prev?.prompt ?? null,
    reply: prev?.reply ?? null,
    handedBack: prev?.handedBack,
    startedAt,
    endedAt,
  };
}

function findSubagentIndex(items: TranscriptItem[], subagentId: string, historyTools?: Map<string, number>): number {
  const canonical = canonicalSubagentId(subagentId);
  if (historyTools) return historyTools.get(subagentToolKey(canonical)) ?? -1;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.kind === "subagent" && it.subagentId === canonical) return i;
  }
  return -1;
}

/** Update an existing SubagentCallItem in the parent transcript (e.g. waiting state or handback delivery). */
export function syncParentSubagentCard(
  t: Transcript,
  subagentId: string,
  patch: Partial<Pick<SubagentCallItem, "state" | "stopReason" | "handedBack" | "reply" | "endedAt">>,
  replay = false,
  historyTools?: Map<string, number>,
): Transcript {
  const at = findSubagentIndex(t.items, subagentId, historyTools);
  if (at < 0) return t;
  const prev = t.items[at] as SubagentCallItem;
  const next: SubagentCallItem = { ...prev, ...patch };
  if (
    next.state === prev.state &&
    next.stopReason === prev.stopReason &&
    next.handedBack === prev.handedBack &&
    next.reply === prev.reply &&
    next.endedAt === prev.endedAt
  ) {
    return t;
  }
  return { ...t, items: replaceItem(t.items, at, next, replay), toolsVersion: t.toolsVersion + 1 };
}

/** Record an incoming parent→child prompt message on a subagent's own transcript. */
export function applySubagentPromptMessage(t: Transcript, content: string, isChunk: boolean, at: number | null, replay = false): Transcript {
  if (!content) return t;
  const last = t.items[t.items.length - 1];
  if (isChunk && last?.kind === "user") {
    return { ...t, items: replaceItem(t.items, t.items.length - 1, { ...last, text: last.text + content }, replay) };
  }
  if (!isChunk && last?.kind === "user" && last.text === content) return t;
  const item: TranscriptItem = at ? { kind: "user", text: content, at } : { kind: "user", text: content };
  return { ...t, items: appendItem(t.items, item, replay) };
}

/** Record an outgoing child→parent handback message on a subagent's own transcript (ACP RFD session_message). */
export function applySubagentHandbackMessage(t: Transcript, id: string, content: string, isChunk: boolean, at: number | null, replay = false): Transcript {
  if (!content) return t;
  const lastIdx = t.items.length - 1;
  const last = t.items[lastIdx];
  if (last?.kind === "subagent_handback" && last.id === id) {
    const message = isChunk ? last.message + content : content;
    if (message === last.message && last.status === "delivered") return t;
    return {
      ...t,
      items: replaceItem(t.items, lastIdx, { ...last, message, status: "delivered", endedAt: last.endedAt ?? at }, replay),
      toolsVersion: t.toolsVersion + 1,
    };
  }
  const item: SubagentHandbackItem = { kind: "subagent_handback", id, message: content, status: "delivered", startedAt: at, endedAt: at };
  return { ...t, items: appendItem(t.items, item, replay), toolsVersion: t.toolsVersion + 1 };
}

/** Record that a subagent yielded its turn to wait for running background tasks/events. */
export function applySubagentWaitingEvent(t: Transcript, at: number | null, replay = false): Transcript {
  const active = t.backgroundTasks
    .filter((task) => !isBackgroundTaskOutcome(task.state))
    .map((task) => ({ id: task.id, label: task.description || task.name || task.id, taskType: task.type }));
  if (!active.length) return t;
  const lastIdx = t.items.length - 1;
  const last = t.items[lastIdx];
  const item: SubagentEventItem = { kind: "subagent_event", event: "waiting", tasks: active, at };
  if (last?.kind === "subagent_event" && last.event === "waiting") {
    return { ...t, items: replaceItem(t.items, lastIdx, item, replay), toolsVersion: t.toolsVersion + 1 };
  }
  return { ...t, items: appendItem(t.items, item, replay), toolsVersion: t.toolsVersion + 1 };
}

/** Record that a subagent resumed after receiving a background task/event notification. */
function applySubagentResumedEvent(t: Transcript, summary: string | null, at: number | null, replay = false): Transcript {
  const last = t.items[t.items.length - 1];
  if (last?.kind === "subagent_event" && last.event === "resumed" && last.summary === summary) return t;
  const item: SubagentEventItem = { kind: "subagent_event", event: "resumed", summary, at };
  return { ...t, items: appendItem(t.items, item, replay), toolsVersion: t.toolsVersion + 1 };
}

/** Mark any running/waiting subagent cards in a parent transcript as interrupted (e.g. when the session closes). */
export function interruptSubagentCalls(t: Transcript, endedAt: number | null, replay = false): Transcript {
  let changed = false;
  let items = t.items;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.kind === "subagent" && (it.state === "running" || it.state === "waiting" || it.state === "requires_action")) {
      const next: SubagentCallItem = { ...it, state: "idle", stopReason: INTERRUPTED, endedAt: it.endedAt ?? endedAt };
      items = replaceItem(items, i, next, replay);
      changed = true;
    }
  }
  return changed ? { ...t, items, toolsVersion: t.toolsVersion + 1 } : t;
}

/**
 * now is the event time (ms). When rebuilding from the log, pass the logged time.
 * `mutateItems`: when true, `t.items` is already a fresh array owned by the current batch and may be updated in place.
 */
export function applyUpdate(t: Transcript, update: AcpUpdate, now: number | null = Date.now(), mutateItems = false): Transcript {
  return reduceUpdate(t, update, now, undefined, mutateItems);
}

function reduceUpdate(t: Transcript, update: AcpUpdate, now: number | null, historyTools?: Map<string, number>, mutateItems = false): Transcript {
  const replay = historyTools !== undefined;
  const inPlace = replay || mutateItems;
  const kind = update.sessionUpdate;
  switch (kind) {
    case "plyfold_mailbox_turn":
      return typeof update.text === "string" ? beginTurn(t, update.text, Array.isArray(update.prompt) ? previewsOfPrompt(update.prompt) : [], now) : t;
    case "plyfold_prompt_injected":
      return addPromptBlocks(t, update.prompt, now, inPlace);
    case "plyfold_turn_changes": {
      const changes = parseTurnChanges(update);
      return changes ? attachTurnChanges(t, changes, inPlace) : t;
    }
    case "user_message_chunk":
      // Skip your own messages echoed back during a turn; they were added when sent
      if (t.inTurn) return t;
      return { ...t, items: appendText(t.items, "user", text(update), inPlace) };
    case "agent_message_chunk":
      return { ...t, items: appendText(t.items, "agent", text(update), inPlace) };
    case "agent_thought_chunk":
      return { ...t, items: appendText(t.items, "thought", text(update), inPlace) };
    case "subagent_update": {
      const rawId = str(update.sessionId);
      if (!rawId) return t;
      const subagentId = canonicalSubagentId(rawId);
      const at = findSubagentIndex(t.items, subagentId, historyTools);
      if (at < 0) {
        const item = mergeSubagentCall(null, update, now);
        historyTools?.set(subagentToolKey(subagentId), t.items.length);
        return { ...t, items: appendItem(t.items, item, inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      const prev = t.items[at] as SubagentCallItem;
      return { ...t, items: replaceItem(t.items, at, mergeSubagentCall(prev, update, now), inPlace), toolsVersion: t.toolsVersion + 1 };
    }
    case "subagent_spawned": {
      const rawId = str(update.subagentSessionId);
      if (!rawId) return t;
      const subagentId = canonicalSubagentId(rawId);
      const at = findSubagentIndex(t.items, subagentId, historyTools);
      if (at < 0) {
        const item = mergeSubagentSpawned(null, update, now);
        historyTools?.set(subagentToolKey(subagentId), t.items.length);
        return { ...t, items: appendItem(t.items, item, inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      const prev = t.items[at] as SubagentCallItem;
      return { ...t, items: replaceItem(t.items, at, mergeSubagentSpawned(prev, update, now), inPlace), toolsVersion: t.toolsVersion + 1 };
    }
    case "subagent_state_update": {
      const rawId = str(update.subagentSessionId);
      if (!rawId) return t;
      const subagentId = canonicalSubagentId(rawId);
      const at = findSubagentIndex(t.items, subagentId, historyTools);
      const prev = at >= 0 ? (t.items[at] as SubagentCallItem) : null;
      const next = mergeSubagentStateUpdate(prev, subagentId, update, now);
      if (!next) return t;
      if (at < 0) {
        historyTools?.set(subagentToolKey(subagentId), t.items.length);
        return { ...t, items: appendItem(t.items, next, inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      return { ...t, items: replaceItem(t.items, at, next, inPlace), toolsVersion: t.toolsVersion + 1 };
    }
    case "session_message":
    case "session_message_chunk": {
      const content = sessionMessageText(update);
      if (!content) return t;
      const isChunk = kind === "session_message_chunk";
      const rawRecipient = str(update.recipientSessionId);
      if (rawRecipient) {
        const recipient = canonicalSubagentId(rawRecipient);
        const at = findSubagentIndex(t.items, recipient, historyTools);
        if (at >= 0) {
          const prev = t.items[at] as SubagentCallItem;
          const prompt = isChunk && prev.prompt ? prev.prompt + content : content;
          return { ...t, items: replaceItem(t.items, at, { ...prev, prompt }, inPlace), toolsVersion: t.toolsVersion + 1 };
        }
      }
      const rawSender = str(update.senderSessionId);
      if (rawSender) {
        const sender = canonicalSubagentId(rawSender);
        const at = findSubagentIndex(t.items, sender, historyTools);
        if (at >= 0) {
          const prev = t.items[at] as SubagentCallItem;
          const reply = isChunk && prev.reply ? prev.reply + content : content;
          return { ...t, items: replaceItem(t.items, at, { ...prev, reply, handedBack: true }, inPlace), toolsVersion: t.toolsVersion + 1 };
        }
      }
      return t;
    }
    case "async_task_spawned":
    case "async_task_progress":
    case "async_task_state_update": {
      const taskId = str(update.asyncTaskId);
      if (kind === "async_task_spawned" && update.taskType === "turn" && taskId) {
        // A turn without a prompt: on like a prompted one (a prompted turn already is)
        return t.inTurn ? t : { ...t, inTurn: true, autonomousTurn: taskId };
      }
      if (kind === "async_task_state_update" && taskId && taskId === t.autonomousTurn && isBackgroundTaskOutcome(update.state)) {
        const rest = { ...t, autonomousTurn: undefined };
        // Live, the engine reports the turn's end (turn_ended); a log has no such event, so its end is here
        if (!replay) return rest;
        const error = update.state === "failed" ? (str(update.summary) ?? "failed") : null;
        return finishTurn(rest, null, update.state === "stopped" ? "cancelled" : "end_turn", error, now, true);
      }
      const backgroundTasks = updateBackgroundTask(t.backgroundTasks, update);
      if (backgroundTasks === t.backgroundTasks) return t;
      const task = kind === "async_task_state_update" ? backgroundTasks.find((task) => task.id === update.asyncTaskId) : undefined;
      return {
        ...t,
        backgroundTasks,
        items: task ? recordBackgroundResult(t.items, task, inPlace) : t.items,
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
          if ((it.kind === "tool" && it.id === id) || (it.kind === "question" && it.toolCallId === id) || (it.kind === "subagent_handback" && it.id === id)) {
            at = i;
            break;
          }
        }
      }
      if (at < 0) {
        if (kind === "tool_call_update" && !id) return t;
        const item = isQuestionToolUpdate(update, null)
          ? mergeQuestionTool(null, null, update)
          : isSubagentHandbackTool(update, null)
            ? mergeSubagentHandback(null, null, update, now)
            : mergeTool(null, update, now);
        historyTools?.set(id, t.items.length);
        return { ...t, items: appendItem(t.items, item, inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      const existing = t.items[at];
      if (existing.kind === "question") {
        return { ...t, items: replaceItem(t.items, at, mergeQuestionTool(existing, null, update), inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      if (existing.kind === "subagent_handback") {
        return { ...t, items: replaceItem(t.items, at, mergeSubagentHandback(existing, null, update, now), inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      const prevTool = existing as ToolCall;
      const updated = isQuestionToolUpdate(update, prevTool)
        ? mergeQuestionTool(null, prevTool, update)
        : isSubagentHandbackTool(update, prevTool)
          ? mergeSubagentHandback(null, prevTool, update, now)
          : mergeTool(prevTool, update, now);
      return { ...t, items: replaceItem(t.items, at, updated, inPlace), toolsVersion: t.toolsVersion + 1 };
    }
    case "plan": {
      const entries = (Array.isArray(update.entries) ? update.entries : []).map((e) => ({
        content: String((e as { content?: unknown }).content ?? ""),
        status: String((e as { status?: unknown }).status ?? "pending"),
      }));
      // Keep a single plan and replace it on update
      const rest: TranscriptItem[] = t.items.filter((it) => it.kind !== "plan");
      if (historyTools && rest.length !== t.items.length) {
        rebuildHistoryTools(rest, historyTools);
      }
      rest.push({ kind: "plan", entries });
      return { ...t, items: rest, toolsVersion: t.toolsVersion + 1 };
    }
    default:
      return t;
  }
}

/** The log item for a user prompt (a message from another session becomes a received message) */
export function promptItem(prompt: string, attachments: AttachmentPreview[], at: number | null): TranscriptItem {
  const message = mailboxPrompt(prompt);
  if (message && message.kind !== "handoff") {
    return { kind: "session_received", sender: message.peer, reply: message.kind === "reply", text: message.text, at };
  }
  const task = message ? null : profilePrompt(prompt);
  return {
    kind: "user",
    text: message?.text ?? task?.text ?? prompt,
    ...(message ? { recipient: message.peer } : {}),
    ...(task ? { profiles: task.profiles } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(at ? { at } : {}),
  };
}

function addUserPrompt(t: Transcript, prompt: string, attachments: AttachmentPreview[], at: number | null, replay = false): Transcript {
  return { ...t, items: appendItem(t.items, promptItem(prompt, attachments, at), replay) };
}

/** `event`: the log event the prompt is in, when rebuilding from the log (its images are then referred to, not copied) */
function addPromptBlocks(t: Transcript, prompt: unknown, at: number | null, replay: boolean, event?: number): Transcript {
  const blocks = Array.isArray(prompt) ? (prompt as { type?: string; text?: string }[]) : [];
  // A rewound session's first prompt carries the conversation before it in a block of its own, not shown
  const text = blocks.map((b) => (b.type === undefined || b.type === "text" ? (isRewindContext(b.text ?? "") ? "" : (b.text ?? "")) : "")).join("");
  return addUserPrompt(t, text, previewsOfPrompt(blocks, event), at, replay);
}

export function beginTurn(t: Transcript, prompt: string, attachments: AttachmentPreview[] = [], at: number | null = Date.now()): Transcript {
  return addUserPrompt({ ...t, inTurn: true }, prompt, attachments, at);
}

/** What a turn changed in the session's folder: the folder's git trees before and after it, and counts */
export interface TurnChanges {
  before: string;
  after: string;
  files: number;
  added: number;
  removed: number;
}

function parseTurnChanges(v: unknown): TurnChanges | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const id = (x: unknown) => typeof x === "string" && /^[0-9a-f]{40,64}$/.test(x);
  if (!id(o.before) || !id(o.after) || typeof o.files !== "number" || o.files <= 0) return null;
  return { before: o.before as string, after: o.after as string, files: o.files, added: Number(o.added) || 0, removed: Number(o.removed) || 0 };
}

/** Put a turn's changes on its stats row (the last one: the note comes right after the turn ends) */
function attachTurnChanges(t: Transcript, changes: TurnChanges, replay = false): Transcript {
  for (let i = t.items.length - 1; i >= 0; i--) {
    const it = t.items[i];
    if (it.kind === "user" || it.kind === "session_received") break;
    if (it.kind === "stats") {
      const next = { ...it, changes };
      if (replay) {
        t.items[i] = next;
        return t;
      }
      const items = t.items.slice();
      items[i] = next;
      return { ...t, items };
    }
  }
  return t;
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
  const closed = cancelPendingQuestions(t, replay);
  return { ...closed, inTurn: false, items: appendItem(closed.items, { kind: "stats", stats, stopReason, error, endedAt }, replay) };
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
const REPLAY_BEGIN = "replay:begin";
/** The note where a session's context was reset, with a handoff on the next lines (CONTEXT_RESET in plyfold-store) */
const CONTEXT_RESET = "context:reset";
const REPLAY_END = "replay:end";

function requestKey(id: unknown): string | null {
  return id === undefined || id === null ? null : JSON.stringify(id);
}

/** Matches Antigravity's fixed-choice question permission request shape (crates/plyfold-core/src/elicitation.rs). */
function parseAntigravityQuestion(params: unknown): { toolCallId: string; message: string; schema: AgentForm["schema"] } | null {
  if (!params || typeof params !== "object") return null;
  const p = params as {
    toolCall?: { toolCallId?: unknown; title?: unknown; kind?: unknown; rawInput?: unknown; locations?: unknown };
    options?: unknown;
  };
  const call = p.toolCall;
  if (!call || typeof call !== "object") return null;
  const toolCallId = typeof call.toolCallId === "string" ? call.toolCallId : "";
  if (!/^interaction_[0-9a-f]{8}$/i.test(toolCallId)) return null;
  if (call.kind !== undefined && call.kind !== null && call.kind !== "other") return null;
  if (call.rawInput !== undefined && call.rawInput !== null) {
    if (typeof call.rawInput !== "object" || Array.isArray(call.rawInput) || Object.keys(call.rawInput as Record<string, unknown>).length > 0) return null;
  }
  if (Array.isArray(call.locations) && call.locations.length > 0) return null;
  if (!Array.isArray(p.options) || p.options.length === 0) return null;
  const oneOf: FormChoice[] = [];
  const seen = new Set<string>();
  for (const raw of p.options) {
    if (!raw || typeof raw !== "object") return null;
    const opt = raw as { optionId?: unknown; name?: unknown; kind?: unknown };
    if (opt.kind !== "allow_once" || typeof opt.optionId !== "string" || !/^\d+$/.test(opt.optionId) || seen.has(opt.optionId)) return null;
    seen.add(opt.optionId);
    oneOf.push({ const: opt.optionId, title: typeof opt.name === "string" ? opt.name : opt.optionId });
  }
  return {
    toolCallId,
    message: typeof call.title === "string" ? call.title : "",
    schema: {
      properties: {
        choice: { type: "string", oneOf },
      },
      required: ["choice"],
    },
  };
}

function emptySubagentInfo(id: string): SubagentInfo {
  return {
    id,
    title: null,
    description: null,
    can_cancel: false,
    state: "unknown",
    stop_reason: null,
    cwd: null,
    model: null,
    mode: null,
    handed_back: false,
  };
}

function hasActiveBackgroundTasks(t: Transcript): boolean {
  return t.backgroundTasks.some((task) => !isBackgroundTaskOutcome(task.state));
}

/** Apply a parent `subagent_spawned` payload to the child's own transcript (initial prompt or task-notification wake-up). */
export function applySubagentSpawnedToChild(t: Transcript, update: AcpUpdate, at: number | null, replay = false): Transcript {
  const rawPrompt = str(update.prompt)?.trim() || str(update.task)?.trim() || "";
  if (!rawPrompt) return t;
  const notif = parseTaskNotification(rawPrompt);
  if (notif) {
    return applySubagentResumedEvent(t, notif.summary ?? notif.taskId, at, replay);
  }
  return applySubagentPromptMessage(t, rawPrompt, false, at, replay);
}

function applySubagentInfoPatch(info: SubagentInfo, update: AcpUpdate, activeTasks: boolean): boolean {
  const prevState = info.state;
  if ("title" in update) info.title = update.title === null ? null : (str(update.title) ?? info.title);
  if ("description" in update) info.description = update.description === null ? null : (str(update.description) ?? info.description);
  if ("capabilities" in update) {
    info.can_cancel = Boolean(update.capabilities && typeof update.capabilities === "object" && (update.capabilities as { cancel?: unknown }).cancel != null);
  }
  if ("state" in update) {
    if (update.state === null) {
      info.state = "unknown";
      info.stop_reason = null;
    } else {
      const parsed = parseSubagentState(update.state);
      const normalEnd = parsed.state === "idle" && (parsed.stopReason === null || parsed.stopReason === "end_turn");
      if (normalEnd && activeTasks && !info.handed_back) {
        info.state = "waiting";
        info.stop_reason = null;
      } else {
        info.state = parsed.state;
        info.stop_reason = parsed.stopReason;
      }
    }
  }
  if ("cwd" in update) info.cwd = update.cwd === null ? null : (str(update.cwd) ?? info.cwd);
  return prevState !== "waiting" && info.state === "waiting";
}

function applySubagentSpawnedPatch(info: SubagentInfo, rawChildId: string, update: AcpUpdate) {
  const isGen = isSubagentGeneration(rawChildId);
  const name = str(update.name)?.trim();
  if (name && (!isGen || !info.title)) info.title = name;
  const rawTask = str(update.task)?.trim();
  if (rawTask && !parseTaskNotification(rawTask) && (!isGen || !info.description)) info.description = rawTask;
  if ("capabilities" in update) {
    info.can_cancel = Boolean(update.capabilities && typeof update.capabilities === "object" && (update.capabilities as { cancel?: unknown }).cancel != null);
  }
  info.state = "running";
  info.stop_reason = null;
}

function applySubagentStateUpdatePatch(info: SubagentInfo, update: AcpUpdate, activeTasks: boolean): boolean {
  const parsed = parseAirSubagentState(update.state);
  if (!parsed) return false;
  const prevState = info.state;
  const normalEnd = parsed.state === "idle" && (parsed.stopReason === null || parsed.stopReason === "end_turn");
  if (normalEnd && activeTasks && !info.handed_back) {
    info.state = "waiting";
    info.stop_reason = null;
  } else {
    info.state = parsed.state;
    info.stop_reason = parsed.stopReason;
  }
  return prevState !== "waiting" && info.state === "waiting";
}

function applySubagentConfigPatch(info: SubagentInfo, update: AcpUpdate) {
  if (update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
    for (const raw of update.configOptions) {
      if (!raw || typeof raw !== "object") continue;
      const opt = raw as { id?: unknown; category?: unknown; currentValue?: unknown };
      const value = str(opt.currentValue);
      if (!value) continue;
      const key = str(opt.category) ?? str(opt.id);
      if (key === "model") info.model = value;
      else if (key === "mode") info.mode = value;
    }
  } else if (update.sessionUpdate === "current_mode_update") {
    const mode = str(update.currentModeId);
    if (mode) info.mode = mode;
  }
}

interface HistoryReader {
  add(events: EventRecord[]): void;
  finish(): { transcript: Transcript; subagents: HistorySubagent[] };
}

/** Rebuild both the parent conversation and any child subagent transcripts from stored ACP traffic, given in order and
 * in as many parts as it comes in. */
export function historyReader(): HistoryReader {
  let t = emptyTranscript();
  const historyTools = new Map<string, number>();
  const subagentsMap = new Map<string, { info: SubagentInfo; transcript: Transcript; tools: Map<string, number> }>();
  const ensureSubagent = (rawId: string) => {
    const id = canonicalSubagentId(rawId);
    let entry = subagentsMap.get(id);
    if (!entry) {
      entry = { info: emptySubagentInfo(id), transcript: emptyTranscript(), tools: new Map() };
      subagentsMap.set(id, entry);
    }
    return entry;
  };
  let parentAcpSid: string | null = null;
  const sessionCreateIds = new Set<string>();
  // Between these notes the agent was resending history for session/load; the conversation is already here once
  let replaying = false;
  let loadId: unknown = null;
  const steering = new Map<unknown, { prompt: unknown; event: number }>();
  const pendingForms = new Map<string, { itemId: string; antigravity: boolean }>();
  let formSeq = 0;
  let startedAt = 0;
  // First streamed text and the characters since, as the engine's turn clock counts them (message and thought chunks)
  let firstTextAt = 0;
  let chars = 0;
  const read = (e: EventRecord) => {
    if (e.kind === "note" && (e.payload === REPLAY_BEGIN || e.payload === REPLAY_END)) {
      replaying = e.payload === REPLAY_BEGIN;
      return;
    }
    // The agent stopped (or the app quit, and marked it closed on the next start) in the middle of a turn: that turn
    // will never get its answer, so close it as interrupted rather than leave it looking like it is still generating
    if (e.kind === "status") {
      if (e.payload === "closed" || e.payload === "error" || e.payload === "suspended") {
        pendingForms.clear();
        if (t.inTurn) {
          t = finishTurn(t, null, INTERRUPTED, null, e.ts || null, true);
          startedAt = 0;
        } else {
          t = cancelPendingQuestions(t, true);
        }
        t = interruptSubagentCalls(t, e.ts || null, true);
        for (const sub of subagentsMap.values()) {
          if (sub.info.state === "running" || sub.info.state === "waiting" || sub.info.state === "requires_action") {
            sub.info.state = "idle";
            sub.info.stop_reason = INTERRUPTED;
          }
        }
      }
      return;
    }
    if (e.kind === "turn_changes") {
      try {
        const changes = parseTurnChanges(JSON.parse(e.payload));
        if (changes) t = attachTurnChanges(t, changes, true);
      } catch {
        // An unreadable note shows nothing
      }
      return;
    }
    if (e.kind === "note" && (e.payload === CONTEXT_RESET || e.payload.startsWith(`${CONTEXT_RESET}\n`))) {
      appendItem(t.items, { kind: "reset", note: e.payload.slice(CONTEXT_RESET.length + 1) || null }, true);
      return;
    }
    if (e.kind.startsWith("note")) {
      // Skip boilerplate like the startup note, and the "reopened with session/load" note older logs have (it said nothing a person needs)
      const reopened = e.kind === "note_success" && e.payload.includes("session/load");
      if (!e.payload.startsWith("起動:") && !reopened) {
        appendItem(t.items, noticeItem(e.payload, e.kind === "note" ? "info" : (e.kind.slice(5) as NoticeLevel)), true);
      }
      return;
    }
    const inbound = e.kind === "frame_in" || e.kind === "fork_in";
    const outbound = e.kind === "frame_out" || e.kind === "fork_out";
    if (!inbound && !outbound) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(e.payload);
    } catch {
      return;
    }
    const key = requestKey(msg.id);
    if (outbound && (msg.method === "session/new" || msg.method === "session/fork") && key !== null) {
      sessionCreateIds.add(key);
    } else if (inbound && !msg.method && key !== null && sessionCreateIds.has(key)) {
      sessionCreateIds.delete(key);
      const sid = str((msg.result as { sessionId?: unknown } | undefined)?.sessionId);
      if (sid) parentAcpSid = sid;
    }
    // The frames themselves also bracket the resend: from the session/load request to its response.
    // This catches logs written before the markers existed
    if (outbound && msg.method === "session/load") {
      const sid = str((msg.params as { sessionId?: unknown } | undefined)?.sessionId);
      if (sid) parentAcpSid = sid;
      loadId = msg.id ?? null;
      return;
    }
    if (loadId !== null && inbound && msg.id === loadId && (msg.result !== undefined || msg.error !== undefined)) {
      loadId = null;
      return;
    }
    if (replaying || loadId !== null) return;
    const params = msg.params as { sessionId?: unknown; prompt?: unknown } | undefined;
    if (outbound && msg.method === "initialize") {
      steering.clear();
      pendingForms.clear();
      sessionCreateIds.clear();
    }
    if (outbound && msg.method === "_session/steering") {
      const sid = str(params?.sessionId);
      if (sid) parentAcpSid = sid;
      steering.set(msg.id, { prompt: params?.prompt, event: e.id });
    } else if (inbound && !msg.method && steering.has(msg.id)) {
      const sent = steering.get(msg.id);
      if ((msg.result as { outcome?: string } | undefined)?.outcome === "injected" && sent) t = addPromptBlocks(t, sent.prompt, e.ts || null, true, sent.event);
      steering.delete(msg.id);
    } else if (outbound && msg.method === "session/prompt") {
      const sid = str(params?.sessionId);
      if (sid) parentAcpSid = sid;
      t = addPromptBlocks({ ...t, inTurn: true }, params?.prompt, e.ts || null, true, e.id);
      startedAt = e.ts;
      firstTextAt = 0;
      chars = 0;
    } else if (inbound && msg.method === "elicitation/create" && key !== null) {
      const p = msg.params as { mode?: unknown; message?: unknown; requestedSchema?: AgentForm["schema"] } | undefined;
      if (p?.mode === "form" && p.requestedSchema && typeof p.requestedSchema.properties === "object") {
        const itemId = `form-history-${++formSeq}`;
        t = recordFormRequested(t, { id: itemId, message: typeof p.message === "string" ? p.message : "", schema: p.requestedSchema }, true, historyTools);
        pendingForms.set(key, { itemId, antigravity: false });
      }
    } else if (inbound && msg.method === "session/request_permission" && key !== null) {
      const reqSid = str(params?.sessionId);
      const isParentPerm = !reqSid || !parentAcpSid || reqSid === parentAcpSid;
      const ag = isParentPerm ? parseAntigravityQuestion(msg.params) : null;
      if (ag) {
        const itemId = `form-history-${++formSeq}`;
        t = recordFormRequested(t, { id: itemId, toolCallId: ag.toolCallId, message: ag.message, schema: ag.schema }, true, historyTools);
        pendingForms.set(key, { itemId, antigravity: true });
      }
    } else if (inbound && msg.method === "$/cancel_request") {
      const reqKey = requestKey((msg.params as { requestId?: unknown } | undefined)?.requestId);
      const pending = reqKey !== null ? pendingForms.get(reqKey) : undefined;
      if (pending && reqKey !== null) {
        pendingForms.delete(reqKey);
        t = recordFormResolved(t, pending.itemId, { action: "withdrawn" }, true);
      }
    } else if (outbound && !msg.method && key !== null && pendingForms.has(key)) {
      const pending = pendingForms.get(key)!;
      pendingForms.delete(key);
      if (msg.error !== undefined) {
        const at = t.items.findIndex((it) => it.kind === "question" && it.id === pending.itemId);
        if (at >= 0) {
          t.items.splice(at, 1);
          rebuildHistoryTools(t.items, historyTools);
        }
      } else if (pending.antigravity) {
        const outcome = (msg.result as { outcome?: { outcome?: string; optionId?: string } } | undefined)?.outcome;
        if (outcome?.outcome === "selected" && typeof outcome.optionId === "string") {
          t = recordFormResolved(t, pending.itemId, { action: "accept", content: { choice: outcome.optionId } }, true);
        } else {
          t = recordFormResolved(t, pending.itemId, { action: "decline" }, true);
        }
      } else {
        const res = msg.result as { action?: string; content?: Record<string, FormValue> } | undefined;
        if (res?.action === "accept") {
          t = recordFormResolved(t, pending.itemId, { action: "accept", content: res.content ?? {} }, true);
        } else if (res?.action === "decline") {
          t = recordFormResolved(t, pending.itemId, { action: "decline" }, true);
        } else {
          t = recordFormResolved(t, pending.itemId, { action: "cancel" }, true);
        }
      }
    } else if (inbound && msg.method === "session/update") {
      const updParams = msg.params as { sessionId?: unknown; update?: AcpUpdate } | undefined;
      const update = updParams?.update;
      if (update) {
        const frameSid = str(updParams?.sessionId);
        const canonicalFrameSid = frameSid ? canonicalSubagentId(frameSid) : null;
        const isChild = Boolean(canonicalFrameSid && ((parentAcpSid && frameSid !== parentAcpSid) || subagentsMap.has(canonicalFrameSid)));
        if (isChild && canonicalFrameSid) {
          const sub = ensureSubagent(canonicalFrameSid);
          applySubagentConfigPatch(sub.info, update);
          if (update.sessionUpdate === "session_message" || update.sessionUpdate === "session_message_chunk") {
            const content = sessionMessageText(update);
            const rawSender = str(update.senderSessionId);
            const rawRecipient = str(update.recipientSessionId);
            const isChunk = update.sessionUpdate === "session_message_chunk";
            if (content && rawSender && canonicalSubagentId(rawSender) === canonicalFrameSid && (!rawRecipient || rawRecipient === parentAcpSid)) {
              const msgId = str(update.messageId) ?? `handback-${sub.transcript.items.length}`;
              sub.transcript = applySubagentHandbackMessage(sub.transcript, msgId, content, isChunk, e.ts || null, true);
              sub.info.handed_back = true;
              t = syncParentSubagentCard(t, canonicalFrameSid, { handedBack: true, reply: content }, true, historyTools);
            } else if (content && rawRecipient && canonicalSubagentId(rawRecipient) === canonicalFrameSid) {
              sub.transcript = applySubagentPromptMessage(sub.transcript, content, isChunk, e.ts || null, true);
            }
          } else {
            sub.transcript = reduceUpdate(sub.transcript, update, e.ts || null, sub.tools);
            if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
              const toolId = str(update.toolCallId);
              const idx = toolId ? (sub.tools.get(toolId) ?? -1) : -1;
              const item = idx >= 0 ? sub.transcript.items[idx] : undefined;
              if (item?.kind === "subagent_handback" && item.status === "delivered") {
                sub.info.handed_back = true;
                t = syncParentSubagentCard(t, canonicalFrameSid, { handedBack: true, reply: item.message || null }, true, historyTools);
              }
            }
          }
        } else {
          if (!parentAcpSid && frameSid) parentAcpSid = frameSid;
          let enteredWaitingSub: string | null = null;
          if (update.sessionUpdate === "subagent_update") {
            const rawChildId = str(update.sessionId);
            if (rawChildId) {
              const sub = ensureSubagent(rawChildId);
              if (applySubagentInfoPatch(sub.info, update, hasActiveBackgroundTasks(sub.transcript))) {
                sub.transcript = applySubagentWaitingEvent(sub.transcript, e.ts || null, true);
                enteredWaitingSub = sub.info.id;
              }
            }
          } else if (update.sessionUpdate === "subagent_spawned") {
            const rawChildId = str(update.subagentSessionId);
            if (rawChildId) {
              const sub = ensureSubagent(rawChildId);
              applySubagentSpawnedPatch(sub.info, rawChildId, update);
              sub.transcript = applySubagentSpawnedToChild(sub.transcript, update, e.ts || null, true);
            }
          } else if (update.sessionUpdate === "subagent_state_update") {
            const rawChildId = str(update.subagentSessionId);
            if (rawChildId) {
              const sub = ensureSubagent(rawChildId);
              if (applySubagentStateUpdatePatch(sub.info, update, hasActiveBackgroundTasks(sub.transcript))) {
                sub.transcript = applySubagentWaitingEvent(sub.transcript, e.ts || null, true);
                enteredWaitingSub = sub.info.id;
              }
            }
          } else if (update.sessionUpdate === "session_message" || update.sessionUpdate === "session_message_chunk") {
            const rawRecipient = str(update.recipientSessionId);
            const rawSender = str(update.senderSessionId);
            const content = sessionMessageText(update);
            if (rawRecipient && rawRecipient !== parentAcpSid && content) {
              const sub = ensureSubagent(rawRecipient);
              sub.transcript = applySubagentPromptMessage(sub.transcript, content, update.sessionUpdate === "session_message_chunk", e.ts || null, true);
            } else if (rawSender && rawSender !== parentAcpSid && content) {
              const sub = ensureSubagent(rawSender);
              const msgId = str(update.messageId) ?? `handback-${sub.transcript.items.length}`;
              sub.transcript = applySubagentHandbackMessage(
                sub.transcript,
                msgId,
                content,
                update.sessionUpdate === "session_message_chunk",
                e.ts || null,
                true,
              );
              sub.info.handed_back = true;
            }
          }
          t = reduceUpdate(t, update, e.ts || null, historyTools);
          if (enteredWaitingSub) {
            t = syncParentSubagentCard(t, enteredWaitingSub, { state: "waiting", stopReason: null, endedAt: null }, true, historyTools);
          }
          const u = update as { sessionUpdate?: string; content?: { text?: unknown } };
          if ((u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") && typeof u.content?.text === "string") {
            if (firstTextAt === 0) firstTextAt = e.ts;
            chars += [...u.content.text].length;
          }
        }
      }
    } else if (inbound && t.inTurn && msg.result && typeof msg.result === "object") {
      const result = msg.result as { stopReason?: string; usage?: Record<string, number> };
      if (typeof result.stopReason === "string") {
        const u = result.usage;
        const elapsed = startedAt > 0 ? Math.max(0, e.ts - startedAt) : 0;
        // Same rule as the engine: tokens over the whole turn, or characters / 4 when no count came
        const secs = elapsed / 1000;
        const ttft = firstTextAt > 0 && startedAt > 0 ? Math.max(0, firstTextAt - startedAt) : null;
        const outTokens = u?.outputTokens ?? 0;
        const estimated = !(outTokens > 0);
        const rate = secs < 0.2 ? null : outTokens > 0 ? outTokens / secs : chars > 0 ? chars / 4 / secs : null;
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
        pendingForms.clear();
        t = finishTurn(t, stats, result.stopReason, null, e.ts || null, true);
        startedAt = 0;
        firstTextAt = 0;
        chars = 0;
      }
    }
  };
  return {
    add: (events) => events.forEach(read),
    finish: () => ({ transcript: t, subagents: Array.from(subagentsMap.values()).map(({ info, transcript }) => ({ info, transcript })) }),
  };
}

/** The same, from a whole log at once */
export function fromHistoryWithSubagents(events: EventRecord[]): { transcript: Transcript; subagents: HistorySubagent[] } {
  const reader = historyReader();
  reader.add(events);
  return reader.finish();
}

/** Rebuild the conversation from stored ACP traffic (readable even when the agent is not running) */
export function fromHistory(events: EventRecord[]): Transcript {
  return fromHistoryWithSubagents(events).transcript;
}
