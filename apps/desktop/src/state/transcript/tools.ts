// Tool calls: laying an update over the call it belongs to, and how much of its output is kept

import { lineDiff } from "@/lib/lineDiff";
import type { AcpUpdate } from "@/lib/types";
import { t as translate } from "@/i18n";
import type { DiffPreview, ToolCall } from "./types";
import { str } from "./items";

/** The most of a file's old and new text an edit keeps in the transcript; a bigger edit keeps only its counts */
const DIFF_KEEP = 200_000;

/** An edit as the transcript keeps it: whole while small, its line counts only when large */
export function keptDiff(path: string, oldText: string | null, newText: string): DiffPreview {
  if ((oldText?.length ?? 0) + newText.length <= DIFF_KEEP) return { path, oldText, newText };
  const { added, removed } = lineDiff(oldText, newText, 0);
  return { path, oldText: null, newText: "", omitted: { added, removed, created: oldText === null } };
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
export function contentText(content: unknown): string | null {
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

export function resultOf(raw: unknown): string | null {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const o = raw as { output?: unknown; stdout?: unknown; stderr?: unknown };
    if (typeof o.output === "string") return o.output;
    if (typeof o.stdout === "string") return [o.stdout, typeof o.stderr === "string" ? o.stderr : ""].filter(Boolean).join("\n");
  }
  return null;
}

/** Overlay a tool_call or tool_call_update onto the current state (per ACP, only the fields present are replaced) */
export function mergeTool(prev: ToolCall | null, update: AcpUpdate, now: number | null): ToolCall {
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
