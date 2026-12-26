// How engine events change sessions, subagents and workflows. Pure functions only

import { type EngineEvent, type SessionDetails, type SessionInfo, isStopped, type SessionRecord, type LiveTurn, type WorkflowRecord } from "@/lib/types";
import type { SessionView, BackgroundNotice, State } from "./types";
import { type SubagentView, ensureSubagentEntry } from "../subagentViews";
import {
  canonicalSubagentId,
  sessionMessageText,
  applySubagentHandbackMessage,
  applySubagentPromptMessage,
  applyUpdate,
  syncParentSubagentCard,
  applySubagentSpawnedToChild,
  isBackgroundTaskOutcome,
  interruptSubagentCalls,
  cancelPendingQuestions,
  recordFormRequested,
  recordFormResolved,
  endTurn,
  addNotice,
} from "../transcript";
import { subagentPaneOf } from "../paneIds";
import { isListed, newView } from "./sessions";

/** An ACP update field that should be a string, or "" when the agent left it out or sent something else */
const stringField = (v: unknown) => (typeof v === "string" ? v : "");

export type StreamEvent = Extract<EngineEvent, { type: "update" | "subagent_update" }>;

export function applyStreamEvents(
  baseSessions: Record<string, SessionView>,
  baseSubagents: Record<string, SubagentView>,
  baseSubagentsByParent: Record<string, string[]>,
  baseBackgroundNotices: BackgroundNotice[],
  events: StreamEvent[],
): {
  sessions: Record<string, SessionView>;
  subagents: Record<string, SubagentView>;
  subagentsByParent: Record<string, string[]>;
  backgroundNotices: BackgroundNotice[];
  toolSessions: Set<string>;
} {
  let sessions = baseSessions;
  let subagents = baseSubagents;
  let subagentsByParent = baseSubagentsByParent;
  // Clone each session/subagent's `items` array at most once per flush so multi-event batches do not re-copy long arrays.
  const ownedSessionItems = new Set<string>();
  const ownedSubagentItems = new Set<string>();
  const putSession = (id: string, view: SessionView) => {
    if (sessions === baseSessions) sessions = { ...baseSessions };
    sessions[id] = view;
  };
  const putSubagent = (paneId: string, view: SubagentView, source: Record<string, SubagentView>) => {
    if (source !== subagents) subagents = source;
    if (subagents === baseSubagents) subagents = { ...baseSubagents };
    subagents[paneId] = view;
  };
  const notices: BackgroundNotice[] = [];
  const toolSessions = new Set<string>();
  for (const e of events) {
    if (e.type === "subagent_update") {
      const canonicalId = canonicalSubagentId(e.subagent_id);
      const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, canonicalId);
      const parentAcpSid = sessions[e.session_id]?.record.acp_session_id;
      const prevItems = ensured.entry.transcript.items;
      const inPlace = ownedSubagentItems.has(ensured.paneId);
      let transcript = ensured.entry.transcript;
      let deliveredReply: string | null = null;
      if (e.update.sessionUpdate === "session_message" || e.update.sessionUpdate === "session_message_chunk") {
        const msgText = sessionMessageText(e.update);
        const rawSender = stringField(e.update.senderSessionId);
        const rawRecipient = stringField(e.update.recipientSessionId);
        const isChunk = e.update.sessionUpdate === "session_message_chunk";
        if (msgText && rawSender && canonicalSubagentId(rawSender) === canonicalId && (!rawRecipient || rawRecipient === parentAcpSid)) {
          const msgId = stringField(e.update.messageId) || `handback-${transcript.items.length}`;
          transcript = applySubagentHandbackMessage(transcript, msgId, msgText, isChunk, Date.now(), inPlace);
          deliveredReply = msgText;
        } else if (msgText && rawRecipient && canonicalSubagentId(rawRecipient) === canonicalId) {
          transcript = applySubagentPromptMessage(transcript, msgText, isChunk, Date.now(), inPlace);
        }
      } else {
        transcript = applyUpdate(transcript, e.update, Date.now(), inPlace);
        if (e.update.sessionUpdate === "tool_call" || e.update.sessionUpdate === "tool_call_update") {
          const toolId = stringField(e.update.toolCallId);
          if (toolId) {
            for (let i = transcript.items.length - 1; i >= 0; i--) {
              const it = transcript.items[i];
              if (it.kind === "subagent_handback" && it.id === toolId) {
                if (it.status === "delivered") deliveredReply = it.message;
                break;
              }
            }
          }
        }
      }
      if (transcript.items !== prevItems) ownedSubagentItems.add(ensured.paneId);
      subagentsByParent = ensured.subagentsByParent;
      if (transcript !== ensured.entry.transcript || ensured.subagents !== subagents || (deliveredReply !== null && !ensured.entry.info.handed_back)) {
        const info = deliveredReply !== null && !ensured.entry.info.handed_back ? { ...ensured.entry.info, handed_back: true } : ensured.entry.info;
        putSubagent(ensured.paneId, { ...ensured.entry, info, transcript }, ensured.subagents);
      }
      if (deliveredReply !== null) {
        const parentView = sessions[e.session_id];
        if (parentView) {
          const parentPrevItems = parentView.transcript.items;
          const parentTranscript = syncParentSubagentCard(
            parentView.transcript,
            canonicalId,
            { handedBack: true, reply: deliveredReply || null },
            ownedSessionItems.has(e.session_id),
          );
          if (parentTranscript !== parentView.transcript) {
            if (parentTranscript.items !== parentPrevItems) ownedSessionItems.add(e.session_id);
            putSession(e.session_id, { ...parentView, transcript: parentTranscript });
          }
        }
      }
      continue;
    }
    const before = sessions[e.session_id];
    if (before) {
      const prevItems = before.transcript.items;
      const transcript = applyUpdate(before.transcript, e.update, Date.now(), ownedSessionItems.has(e.session_id));
      const kind = String(e.update.sessionUpdate);
      const quiet = kind === "usage_update" ? true : MAIN_OUTPUT.has(kind) ? false : !!before.quiet;
      if (transcript !== before.transcript || quiet !== !!before.quiet) {
        if (transcript.items !== prevItems) ownedSessionItems.add(e.session_id);
        putSession(e.session_id, quiet !== !!before.quiet ? { ...before, transcript, quiet } : { ...before, transcript });
      }
    }
    if (e.update.sessionUpdate === "subagent_spawned") {
      const rawChildId = stringField(e.update.subagentSessionId);
      if (rawChildId) {
        const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, rawChildId);
        const prevItems = ensured.entry.transcript.items;
        const transcript = applySubagentSpawnedToChild(ensured.entry.transcript, e.update, Date.now(), ownedSubagentItems.has(ensured.paneId));
        if (transcript.items !== prevItems) ownedSubagentItems.add(ensured.paneId);
        subagentsByParent = ensured.subagentsByParent;
        if (transcript !== ensured.entry.transcript || ensured.subagents !== subagents) {
          putSubagent(ensured.paneId, { ...ensured.entry, transcript }, ensured.subagents);
        }
      }
    } else if (e.update.sessionUpdate === "session_message" || e.update.sessionUpdate === "session_message_chunk") {
      const rawSender = stringField(e.update.senderSessionId);
      const rawRecipient = stringField(e.update.recipientSessionId);
      const msgText = sessionMessageText(e.update);
      const parentAcpSid = before?.record.acp_session_id;
      const isChunk = e.update.sessionUpdate === "session_message_chunk";
      const senderSubKey = rawSender ? subagentPaneOf(e.session_id, canonicalSubagentId(rawSender)) : "";
      if (
        rawSender &&
        msgText &&
        ((parentAcpSid && rawSender !== parentAcpSid && rawRecipient === parentAcpSid) || (!parentAcpSid && subagents[senderSubKey]))
      ) {
        const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, rawSender);
        const msgId = stringField(e.update.messageId) || `handback-${ensured.entry.transcript.items.length}`;
        const prevItems = ensured.entry.transcript.items;
        const transcript = applySubagentHandbackMessage(ensured.entry.transcript, msgId, msgText, isChunk, Date.now(), ownedSubagentItems.has(ensured.paneId));
        if (transcript.items !== prevItems) ownedSubagentItems.add(ensured.paneId);
        subagentsByParent = ensured.subagentsByParent;
        const info = ensured.entry.info.handed_back ? ensured.entry.info : { ...ensured.entry.info, handed_back: true };
        if (transcript !== ensured.entry.transcript || info !== ensured.entry.info || ensured.subagents !== subagents) {
          putSubagent(ensured.paneId, { ...ensured.entry, info, transcript }, ensured.subagents);
        }
      } else if (rawRecipient && rawRecipient !== parentAcpSid && msgText) {
        const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, rawRecipient);
        const prevItems = ensured.entry.transcript.items;
        const transcript = applySubagentPromptMessage(ensured.entry.transcript, msgText, isChunk, Date.now(), ownedSubagentItems.has(ensured.paneId));
        if (transcript.items !== prevItems) ownedSubagentItems.add(ensured.paneId);
        subagentsByParent = ensured.subagentsByParent;
        if (transcript !== ensured.entry.transcript || ensured.subagents !== subagents) {
          putSubagent(ensured.paneId, { ...ensured.entry, transcript }, ensured.subagents);
        }
      }
    }
    if (e.update.sessionUpdate === "tool_call_update" || e.update.sessionUpdate === "tool_call") {
      toolSessions.add(e.session_id);
    }
    if (!before || !isListed(before) || e.update.sessionUpdate !== "async_task_state_update" || !isBackgroundTaskOutcome(e.update.state)) continue;
    const previous = before.transcript.backgroundTasks.find((task) => task.id === e.update.asyncTaskId);
    if (previous && !isBackgroundTaskOutcome(previous.state)) {
      notices.push({ sessionId: e.session_id, taskId: previous.id, at: Date.now() });
    }
  }
  const backgroundNotices = notices.length ? [...baseBackgroundNotices, ...notices].slice(-100) : baseBackgroundNotices;
  return { sessions, subagents, subagentsByParent, backgroundNotices, toolSessions };
}

/** What the main agent sends while it works itself (text, thoughts, its own tools) */
const MAIN_OUTPUT = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "plan"]);

/**
 * New info, reusing the old one's commands, config and modes where they did not change: the transcript and the
 * composer compare those by reference, so a fresh array of the same commands would re-render every turn
 */
export function keepUnchanged(prev: SessionDetails | null | undefined, { live: _live, ...next }: SessionInfo): SessionDetails {
  if (!prev) return next;
  const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
  return {
    ...next,
    commands: same(prev.commands, next.commands) ? prev.commands : next.commands,
    config: same(prev.config, next.config) ? prev.config : next.config,
    modes: same(prev.modes, next.modes) ? prev.modes : next.modes,
  };
}

const inTurnStatus = (status: string) => status === "working" || status === "stalled" || status === "awaiting_permission";

/** Apply an engine event to the state (pure) */
export function reduceEvent(sessions: Record<string, SessionView>, e: EngineEvent): Record<string, SessionView> {
  if (e.type === "workspace_changed") {
    const v = sessions[e.session.id];
    return v ? { ...sessions, [e.session.id]: { ...v, record: e.session } } : sessions;
  }
  if (e.type === "session_created") {
    if (sessions[e.session.id]?.sendingFirstPrompt) return sessions;
    return { ...sessions, [e.session.id]: { ...newView(e.session), historyLoaded: true } };
  }
  if (e.type === "workflow" || e.type === "live_turn") return sessions;
  const id = e.session_id;
  const v = sessions[id];
  if (!v) return sessions;
  const next = { ...v };
  switch (e.type) {
    case "status":
      next.record = { ...v.record, status: e.status, updated_at: Date.now() };
      // A turn starts or ends: whether its message has ended starts over
      if (inTurnStatus(e.status) !== inTurnStatus(v.record.status)) next.quiet = false;
      if (isStopped(e.status)) {
        next.permissions = [];
        next.forms = [];
        next.transcript = interruptSubagentCalls(cancelPendingQuestions(v.transcript), Date.now());
      }
      break;
    case "update": {
      const transcript = applyUpdate(v.transcript, e.update);
      // Claude Code reports usage when a message of the main agent ends: after that, until it sends more, it is not
      // generating (a slow API mid-message sends no usage, so it still counts as generating)
      const kind = String(e.update.sessionUpdate);
      const quiet = kind === "usage_update" ? true : MAIN_OUTPUT.has(kind) ? false : !!v.quiet;
      if (transcript === v.transcript && quiet === !!v.quiet) return sessions;
      next.transcript = transcript;
      if (quiet !== !!v.quiet) next.quiet = quiet;
      break;
    }
    case "subagent_updated": {
      const active = e.subagent.state === "running" || e.subagent.state === "waiting" || e.subagent.state === "requires_action";
      const transcript = syncParentSubagentCard(v.transcript, e.subagent.id, {
        state: e.subagent.state,
        stopReason: e.subagent.stop_reason,
        ...(e.subagent.handed_back ? { handedBack: true } : {}),
        ...(active ? { endedAt: null } : {}),
      });
      if (transcript === v.transcript) return sessions;
      next.transcript = transcript;
      break;
    }
    case "subagent_update":
      return sessions;
    case "permission_requested":
      next.permissions = [
        ...v.permissions,
        {
          permissionId: e.permission_id,
          title: e.title,
          toolCall: e.tool_call,
          options: e.options,
          ...(e.subagent_id ? { subagentId: e.subagent_id } : {}),
          at: Date.now(),
        },
      ];
      break;
    case "permission_resolved":
      next.permissions = v.permissions.filter((permission) => permission.permissionId !== e.permission_id);
      break;
    case "form_requested":
      next.forms = [...v.forms, { id: e.form_id, message: e.message, schema: e.schema, at: Date.now() }];
      next.transcript = recordFormRequested(v.transcript, {
        id: e.form_id,
        toolCallId: e.tool_call_id ?? null,
        message: e.message,
        schema: e.schema,
      });
      break;
    case "form_resolved":
      next.forms = v.forms.filter((form) => form.id !== e.form_id);
      next.transcript = recordFormResolved(v.transcript, e.form_id, e.outcome);
      break;
    case "turn_ended":
      next.transcript = endTurn(v.transcript, v.info?.last_turn ?? null, e.stop_reason, e.error);
      next.permissions = [];
      next.forms = [];
      break;
    case "notice":
      if (e.message.startsWith("起動:")) return sessions;
      next.transcript = addNotice(v.transcript, e.message, e.level);
      break;
    case "info": {
      next.info = keepUnchanged(v.info, e.info);
      const model = e.info.config.find((o) => o.category === "model")?.current;
      const effort = e.info.config.find((o) => o.category === "thought_level")?.current;
      if ((model && model !== v.record.model) || (effort && effort !== v.record.effort)) {
        next.record = {
          ...v.record,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        };
      }
      break;
    }
    case "renamed":
      next.record = { ...v.record, title: e.title };
      break;
  }
  return { ...sessions, [id]: next };
}

export function syncRecords(
  prevSessions: Record<string, SessionView>,
  nextSessions: Record<string, SessionView>,
  prevRecords: Record<string, SessionRecord>,
): Record<string, SessionRecord> {
  if (nextSessions === prevSessions) return prevRecords;
  let count = 0;
  let same = true;
  for (const id in nextSessions) {
    count++;
    if (prevSessions[id]?.record !== nextSessions[id].record) same = false;
  }
  if (same && count === Object.keys(prevRecords).length) return prevRecords;
  const records: Record<string, SessionRecord> = {};
  for (const id in nextSessions) records[id] = nextSessions[id].record;
  return records;
}

export function syncPending(
  prevSessions: Record<string, SessionView>,
  nextSessions: Record<string, SessionView>,
  prevPending: State["pending"],
): State["pending"] {
  if (nextSessions === prevSessions) return prevPending;
  let count = 0;
  let same = true;
  for (const id in nextSessions) {
    const v = nextSessions[id];
    if (v.permissions.length || v.forms.length) {
      count++;
      const prev = prevPending[id];
      if (!prev || prev.permissions !== v.permissions || prev.forms !== v.forms) same = false;
    } else if (prevPending[id]) {
      same = false;
    }
  }
  if (same && count === Object.keys(prevPending).length) return prevPending;
  const pending: State["pending"] = {};
  for (const id in nextSessions) {
    const v = nextSessions[id];
    if (!v.permissions.length && !v.forms.length) continue;
    const prev = prevPending[id];
    pending[id] = prev && prev.permissions === v.permissions && prev.forms === v.forms ? prev : { permissions: v.permissions, forms: v.forms };
  }
  return pending;
}

/**
 * A clock read with a session's info can be older than live_turn events that arrived while it was being read: keep
 * the newer one (a later turn, or more time in the same turn). The info event at the end of a turn clears it
 */
export function fresherLiveTurn(current: LiveTurn | undefined, read: LiveTurn | null): LiveTurn | null {
  if (!current) return read;
  if (!read) return current;
  const [readStart, currentStart] = [read.started_at_ms ?? 0, current.started_at_ms ?? 0];
  if (readStart !== currentStart) return readStart > currentStart ? read : current;
  return read.elapsed_ms >= current.elapsed_ms ? read : current;
}

export function updateLiveTurn(turns: State["liveTurns"], id: string, live: LiveTurn | null): State["liveTurns"] {
  if (live === (turns[id] ?? null)) return turns;
  const next = { ...turns };
  if (live) next[id] = live;
  else delete next[id];
  return next;
}

/** A waiting workflow keeps the script it already has; once it runs, the script is not kept (it can be long) */
export function mergeWorkflow(prev: WorkflowRecord | undefined, next: WorkflowRecord): WorkflowRecord {
  return next.status === "pending" && prev?.script && !next.script ? { ...next, script: prev.script } : next;
}

/** The index of workflows by asking session, with `ids` added (oldest first, as they come) */
export function indexWorkflows(index: Record<string, string[]>, records: WorkflowRecord[]): Record<string, string[]> {
  let next = index;
  for (const w of records) {
    const ids = next[w.session_id] ?? [];
    if (ids.includes(w.id)) continue;
    if (next === index) next = { ...index };
    next[w.session_id] = [...ids, w.id];
  }
  return next;
}
