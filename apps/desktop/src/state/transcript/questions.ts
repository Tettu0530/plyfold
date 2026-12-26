// Questions the agent asks: from its tool calls and from forms, with their answers

import type { AcpUpdate, AgentForm, FormChoice, FormField, FormOutcome, FormValue } from "@/lib/types";
import type { QuestionCallItem, QuestionEntry, QuestionStatus, ToolCall, Transcript } from "./types";
import { appendItem, replaceItem, str } from "./items";
import { contentText, resultOf } from "./tools";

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

export function isQuestionToolUpdate(update: AcpUpdate, prevTool: ToolCall | null): boolean {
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

export function mergeQuestionTool(prev: QuestionCallItem | null, prevTool: ToolCall | null, update: AcpUpdate): QuestionCallItem {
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
