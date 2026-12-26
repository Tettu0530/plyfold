// What can be read off sessions and their records. Lists and flags keep their reference while the data is the same

import type { SessionRecord, SessionStatus } from "@/lib/types";
import type { SessionView, State } from "./types";
import { type TranscriptItem, waitingOnSubagents, emptyTranscript } from "../transcript";

/** Sessions listed in the UI (side chats live only inside their pane) */
export const isListedRecord = (r: SessionRecord) => !r.side_of && !r.trashed_at;
const listedByRecords = new WeakMap<Record<string, SessionRecord>, SessionRecord[]>();
export function listedRecords(records: Record<string, SessionRecord>): SessionRecord[] {
  let listed = listedByRecords.get(records);
  if (!listed) {
    listed = Object.values(records).filter(isListedRecord);
    listedByRecords.set(records, listed);
  }
  return listed;
}

/**
 * A session another session's agent started (the delegate tool). It shows under that session, like a subagent, while
 * that session is there; on its own once it is gone
 */
export const isDelegatedUnder = (r: SessionRecord, records: Record<string, SessionRecord>) => !!r.delegate_of && !!records[r.delegate_of];
/** In the side panel's subagent tab, a delegated session is named by this prefix and its session id */
const DELEGATED = "session:";
/** The subagent tab's list itself, chosen with the back button (null opens the only child directly when there is one) */
export const CHILD_LIST = "";
export const delegatedPaneId = (sessionId: string) => `${DELEGATED}${sessionId}`;
export const delegatedSessionOf = (subagentId: string | null) => (subagentId?.startsWith(DELEGATED) ? subagentId.slice(DELEGATED.length) : null);
const NO_CHILDREN: SessionRecord[] = [];
/** Children by parent, built once per records object (the sidebar asks for every row on every change) */
const childIndex = new WeakMap<Record<string, SessionRecord>, Map<string, SessionRecord[]>>();
/** The sessions `parentId`'s agent delegated to, oldest first */
export function delegatedChildren(records: Record<string, SessionRecord>, parentId: string): SessionRecord[] {
  let index = childIndex.get(records);
  if (!index) {
    index = new Map();
    for (const r of Object.values(records)) {
      if (!r.delegate_of || r.trashed_at) continue;
      const list = index.get(r.delegate_of);
      if (list) list.push(r);
      else index.set(r.delegate_of, [r]);
    }
    for (const list of index.values()) list.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
    childIndex.set(records, index);
  }
  return index.get(parentId) ?? NO_CHILDREN;
}
/** A session that is doing something (or waiting on the person) */
export const isBusyStatus = (status: SessionRecord["status"]) => status === "starting" || status === "working" || status === "awaiting_permission";
/** In the trash (restorable; shown in the sidebar's trash group) */
export const isTrashedRecord = (r: SessionRecord) => !r.side_of && !!r.trashed_at;
export const isListed = (v: SessionView) => isListedRecord(v.record);
/** Whether a session waits for the person to allow a workflow or answer its question: shown like a permission
 * request */
export const awaitsWorkflow = (s: Pick<State, "workflows" | "workflowsBySession">, sessionId: string) =>
  (s.workflowsBySession[sessionId] ?? []).some((id) => {
    const w = s.workflows[id];
    return w?.status === "pending" || (w?.status === "running" && !!w.question);
  });

export const isAsking = (v?: Pick<SessionView, "forms" | "permissions"> | null) => !!v && v.forms.length > 0 && v.permissions.length === 0;
const restingByItems = new WeakMap<TranscriptItem[], { quiet: boolean; resting: boolean }>();
/** Working, but only waiting for its subagents (see waitingOnSubagents) */
export function isResting(v?: Pick<SessionView, "record" | "transcript" | "quiet"> | null): boolean {
  if (v?.record.status !== "working") return false;
  const items = v.transcript.items;
  const quiet = !!v.quiet;
  const cached = restingByItems.get(items);
  if (cached?.quiet === quiet) return cached.resting;
  const resting = waitingOnSubagents(items, quiet);
  restingByItems.set(items, { quiet, resting });
  return resting;
}

export const newView = (record: SessionRecord): SessionView => ({
  record,
  info: null,
  transcript: emptyTranscript(),
  permissions: [],
  forms: [],
  historyLoaded: false,
  lastError: null,
  pending: {},
});

export const RUNNING: SessionStatus[] = ["idle", "working", "awaiting_permission", "stalled"];

const NO_WORKFLOWS: string[] = [];
/** The ids of the workflows a session asked for (a stable empty list when none) */
export const workflowIdsOf = (s: Pick<State, "workflowsBySession">, sessionId: string) => s.workflowsBySession[sessionId] ?? NO_WORKFLOWS;

// ---- the task queue

export const BUSY: SessionStatus[] = ["starting", "working", "awaiting_permission", "stalled"];

/** Remove one key from each id in `ids`, copying the map only when something goes */
export function withoutKeys<T>(map: Record<string, T>, ids: ReadonlySet<string>): Record<string, T> {
  let next = map;
  for (const id of ids) {
    if (!(id in next)) continue;
    if (next === map) next = { ...map };
    delete next[id];
  }
  return next;
}
