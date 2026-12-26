// Rebuilding a conversation, and those of its subagents, from the event log

import type { AcpUpdate, AgentForm, EventRecord, FormChoice, FormValue, NoticeLevel, SubagentInfo, TurnStats } from "@/lib/types";
import { emptyTranscript, type HistorySubagent, INTERRUPTED, isBackgroundTaskOutcome, type Transcript } from "./types";
import { appendItem, sessionMessageText, str } from "./items";
import {
  applySubagentHandbackMessage,
  applySubagentPromptMessage,
  applySubagentSpawnedToChild,
  applySubagentWaitingEvent,
  canonicalSubagentId,
  interruptSubagentCalls,
  isSubagentGeneration,
  parseAirSubagentState,
  parseSubagentState,
  parseTaskNotification,
  syncParentSubagentCard,
} from "./subagents";
import { addPromptBlocks, attachTurnChanges, finishTurn, noticeItem, parseTurnChanges } from "./turns";
import { cancelPendingQuestions, recordFormRequested, recordFormResolved } from "./questions";
import { rebuildHistoryTools, reduceUpdate } from "./update";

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
