// Subagents: their card in the parent's conversation, and what is recorded in their own

import type { AcpUpdate, SubagentState } from "@/lib/types";
import {
  INTERRUPTED,
  isBackgroundTaskOutcome,
  type SubagentCallItem,
  type SubagentEventItem,
  type SubagentHandbackItem,
  type SubagentHandbackStatus,
  type ToolCall,
  type Transcript,
  type TranscriptItem,
} from "./types";
import { appendItem, replaceItem, str } from "./items";

export const subagentToolKey = (subagentId: string) => `subagent:${subagentId}`;
const GENERATION_SUFFIX = /:generation:\d+$/;

/** Strip trailing `:generation:<N>` suffix used by `claude-agent-acp` AIR mode when resuming a subagent. */
export function canonicalSubagentId(id: string): string {
  const base = id.replace(GENERATION_SUFFIX, "");
  return base || id;
}

export function isSubagentGeneration(id: string): boolean {
  return GENERATION_SUFFIX.test(id) && canonicalSubagentId(id) !== id;
}

/** Parse `<task-notification>...</task-notification>` XML injected when a background task wakes a subagent. */
export function parseTaskNotification(raw: string): { taskId: string | null; status: string | null; summary: string | null } | null {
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

export function isSubagentHandbackTool(update: AcpUpdate, prev: ToolCall | null): boolean {
  const claudeName = str((update._meta as { claudeCode?: { toolName?: unknown } } | undefined)?.claudeCode?.toolName);
  const name = claudeName ?? str(update.name) ?? str(update.title) ?? prev?.toolName ?? null;
  return name === "SubagentHandback";
}

export function mergeSubagentHandback(
  prev: SubagentHandbackItem | null,
  prevTool: ToolCall | null,
  update: AcpUpdate,
  now: number | null,
): SubagentHandbackItem {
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

export function parseSubagentState(rawState: unknown): { state: SubagentState; stopReason: string | null } {
  if (!rawState || typeof rawState !== "object") return { state: "unknown", stopReason: null };
  const s = rawState as { state?: unknown; stopReason?: unknown };
  const stopReason = typeof s.stopReason === "string" ? s.stopReason : null;
  if (s.state === "running") return { state: "running", stopReason: null };
  if (s.state === "waiting") return { state: "waiting", stopReason: null };
  if (s.state === "idle") return { state: "idle", stopReason };
  if (s.state === "requires_action") return { state: "requires_action", stopReason: null };
  return { state: "unknown", stopReason: null };
}

export function parseAirSubagentState(rawState: unknown): { state: SubagentState; stopReason: string | null } | null {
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

export function mergeSubagentCall(prev: SubagentCallItem | null, update: AcpUpdate, now: number | null): SubagentCallItem {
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

export function mergeSubagentSpawned(prev: SubagentCallItem | null, update: AcpUpdate, now: number | null): SubagentCallItem {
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

export function mergeSubagentStateUpdate(prev: SubagentCallItem | null, subagentId: string, update: AcpUpdate, now: number | null): SubagentCallItem | null {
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

export function findSubagentIndex(items: TranscriptItem[], subagentId: string, historyTools?: Map<string, number>): number {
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
