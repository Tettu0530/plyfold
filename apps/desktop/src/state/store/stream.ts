// Streamed updates, gathered and applied together every STREAM_FLUSH_MS, and the queued messages that go in between them

import { api } from "@/lib/api";
import { t } from "@/i18n";
import type { Queued, State } from "./types";
import { addNotice, type Transcript } from "../transcript";
import { storeApi } from "./access";
import { applyStreamEvents, type StreamEvent } from "./reduce";
import { scheduleEviction } from "./eviction";

export const steeringRequests = new Map<string, { sendAfterTurn: boolean }>();
export const deferredSteering = new Set<string>();

export function needsOwnTurn(item: Queued) {
  return item.now || item.ownTurn || /^\/[^\s/]+(?=\s|$)/.test(item.text);
}

export function hasForegroundTools(transcript: Transcript) {
  for (let index = transcript.items.length - 1; index >= 0; index--) {
    const item = transcript.items[index];
    if (item.kind === "stats") break;
    if (item.kind === "tool" && !item.background && (item.status === "pending" || item.status === "in_progress")) return true;
  }
  return false;
}

/**
 * The agent has just got a tool result back and is about to carry on. A follow-up goes in here, as in Claude Code, and
 * not while text is being written (it would cut that text off); without a tool call it waits for the turn to end.
 */
export function atToolBoundary(transcript: Transcript) {
  for (let index = transcript.items.length - 1; index >= 0; index--) {
    const item = transcript.items[index];
    // Things the app adds beside the conversation do not move the boundary
    if (item.kind === "notice" || item.kind === "plan" || item.kind === "shell" || item.kind === "background_result") continue;
    // Nor does a follow-up that has just gone in: the next one goes right after it
    if (item.kind === "user" && item.joined) continue;
    return item.kind === "tool" && !item.background && (item.status === "completed" || item.status === "failed");
  }
  return false;
}

export function scheduleSteering(id: string) {
  queueMicrotask(() => {
    if (!storeApi.getState().queues[id]?.length) return;
    flushStreamEvents();
    storeApi.getState().sendQueued(id, true);
  });
}

export async function deliverSteer(id: string, item: Queued) {
  const request = { sendAfterTurn: false };
  steeringRequests.set(id, request);
  let delivered = false;
  let deliveryUncertain = false;
  try {
    delivered = await api.steerPrompt(
      id,
      item.text,
      item.attachments.map((attachment) => attachment.wire),
    );
    if (!delivered && storeApi.getState().sessions[id]?.transcript.inTurn) deferredSteering.add(id);
  } catch {
    deliveryUncertain = true;
  } finally {
    steeringRequests.delete(id);
  }
  if (!delivered) {
    storeApi.setState((s) => {
      const view = s.sessions[id];
      if (!view) return s;
      const retry = deliveryUncertain ? { ...item, deliveryUncertain: true } : item;
      const [first, ...rest] = s.queues[id] ?? [];
      const queue = first?.now ? [first, retry, ...rest] : [retry, ...(s.queues[id] ?? [])];
      return {
        queues: { ...s.queues, [id]: queue },
        ...(deliveryUncertain
          ? { sessions: { ...s.sessions, [id]: { ...view, transcript: addNotice(view.transcript, t("composer.steerUnconfirmed"), "warning") } } }
          : {}),
      };
    });
  }
  if (request.sendAfterTurn) storeApi.getState().sendQueued(id);
  else if (delivered) scheduleSteering(id);
}

export const STREAM_FLUSH_MS = 40;
let pendingStreamEvents: StreamEvent[] = [];
let streamFlushTimer: ReturnType<typeof setTimeout> | null = null;

export function takePendingStreamEvents(): StreamEvent[] {
  if (streamFlushTimer !== null) clearTimeout(streamFlushTimer);
  streamFlushTimer = null;
  const events = pendingStreamEvents;
  pendingStreamEvents = [];
  return events;
}

function flushStreamEvents() {
  const events = takePendingStreamEvents();
  if (!events.length) return;
  let toolSessions = new Set<string>();
  let taskFinished = false;
  storeApi.setState((s) => {
    const applied = applyStreamEvents(s.sessions, s.subagents, s.subagentsByParent, s.backgroundNotices, events);
    toolSessions = applied.toolSessions;
    const patch: Partial<State> = {};
    if (applied.sessions !== s.sessions) {
      patch.sessions = applied.sessions;
      patch.records = s.records;
      patch.pending = s.pending;
    }
    if (applied.subagents !== s.subagents) patch.subagents = applied.subagents;
    if (applied.subagentsByParent !== s.subagentsByParent) patch.subagentsByParent = applied.subagentsByParent;
    if (applied.backgroundNotices !== s.backgroundNotices) {
      patch.backgroundNotices = applied.backgroundNotices;
      taskFinished = true;
    }
    return Object.keys(patch).length ? patch : s;
  });
  for (const id of toolSessions) scheduleSteering(id);
  // A background task that finished may have been all that kept a session busy
  if (taskFinished) scheduleEviction();
}

function streamTargetSubagent(e: StreamEvent): string | null {
  return e.type === "subagent_update" ? e.subagent_id : null;
}

/** Queue a streamed update for the next flush (exported for tests; the engine listener is the caller) */
export function scheduleStreamEvent(e: StreamEvent) {
  const update = e.update;
  const nextText = (update.content as { text?: string } | undefined)?.text;
  const subId = streamTargetSubagent(e);
  // Coalesce consecutive chunks of the same session/subagent & stream kind even when multiple streams interleave.
  if (typeof nextText === "string") {
    for (let i = pendingStreamEvents.length - 1; i >= 0; i--) {
      const prev = pendingStreamEvents[i];
      if (prev.session_id !== e.session_id || streamTargetSubagent(prev) !== subId) continue;
      if (prev.update.sessionUpdate === update.sessionUpdate) {
        const prevText = (prev.update.content as { text?: string } | undefined)?.text;
        if (typeof prevText === "string") {
          pendingStreamEvents[i] = {
            ...prev,
            update: { ...prev.update, content: { type: (update.content as { type?: string }).type, text: prevText + nextText } },
          };
          if (streamFlushTimer === null) streamFlushTimer = setTimeout(flushStreamEvents, STREAM_FLUSH_MS);
          return;
        }
      }
      // A different update kind occurred for this stream after earlier chunks: do not reorder across it.
      break;
    }
  }
  pendingStreamEvents.push(e);
  if (streamFlushTimer === null) streamFlushTimer = setTimeout(flushStreamEvents, STREAM_FLUSH_MS);
}
