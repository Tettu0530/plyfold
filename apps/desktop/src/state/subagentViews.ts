// Read-only views of the subagents a session's agent started, keyed by pane id (see subagentPaneOf); each parent keeps
// its children's pane ids in the order they first appeared. Whatever event first names a subagent creates its entry
// (ensureSubagentEntry), so no event depends on another having arrived before it.

import { isStopped, type EngineEvent, type SubagentInfo } from "@/lib/types";
import { subagentPaneOf } from "./paneIds";
import { applySubagentWaitingEvent, canonicalSubagentId, emptyTranscript, INTERRUPTED, type PendingPermission, type Transcript } from "./transcript";

/** A subagent shown in the side panel or its own pane: its last reported info, its transcript and the permission
 * prompts it is waiting on */
export interface SubagentView {
  paneId: string;
  parentId: string;
  info: SubagentInfo;
  transcript: Transcript;
  permissions: PendingPermission[];
}

function defaultSubagentInfo(id: string): SubagentInfo {
  return {
    id,
    title: null,
    description: null,
    can_cancel: false,
    state: "running",
    stop_reason: null,
    cwd: null,
    model: null,
    mode: null,
    handed_back: false,
  };
}

export function ensureSubagentEntry(
  subagents: Record<string, SubagentView>,
  subagentsByParent: Record<string, string[]>,
  parentId: string,
  rawSubagentId: string,
): { subagents: Record<string, SubagentView>; subagentsByParent: Record<string, string[]>; paneId: string; entry: SubagentView } {
  const subagentId = canonicalSubagentId(rawSubagentId);
  const paneId = subagentPaneOf(parentId, subagentId);
  const existing = subagents[paneId];
  if (existing) return { subagents, subagentsByParent, paneId, entry: existing };
  const entry: SubagentView = {
    paneId,
    parentId,
    info: defaultSubagentInfo(subagentId),
    transcript: emptyTranscript(),
    permissions: [],
  };
  const prevIds = subagentsByParent[parentId] ?? [];
  const nextByParent = prevIds.includes(paneId) ? subagentsByParent : { ...subagentsByParent, [parentId]: [...prevIds, paneId] };
  return {
    subagents: { ...subagents, [paneId]: entry },
    subagentsByParent: nextByParent,
    paneId,
    entry,
  };
}

export function reduceSubagentEvent(
  baseSubagents: Record<string, SubagentView>,
  baseByParent: Record<string, string[]>,
  e: EngineEvent,
): { subagents: Record<string, SubagentView>; subagentsByParent: Record<string, string[]> } {
  let subagents = baseSubagents;
  let subagentsByParent = baseByParent;
  switch (e.type) {
    case "subagent_updated": {
      const canonicalId = canonicalSubagentId(e.subagent.id);
      const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, canonicalId);
      const prevState = ensured.entry.info.state;
      const nextInfo: SubagentInfo = { ...e.subagent, id: canonicalId };
      const transcript =
        prevState !== "waiting" && nextInfo.state === "waiting" ? applySubagentWaitingEvent(ensured.entry.transcript, Date.now()) : ensured.entry.transcript;
      subagents = { ...ensured.subagents, [ensured.paneId]: { ...ensured.entry, info: nextInfo, transcript } };
      subagentsByParent = ensured.subagentsByParent;
      return { subagents, subagentsByParent };
    }
    case "permission_requested": {
      if (!e.subagent_id) return { subagents, subagentsByParent };
      const canonicalId = canonicalSubagentId(e.subagent_id);
      const ensured = ensureSubagentEntry(subagents, subagentsByParent, e.session_id, canonicalId);
      const perm: PendingPermission = {
        permissionId: e.permission_id,
        title: e.title,
        toolCall: e.tool_call,
        options: e.options,
        subagentId: canonicalId,
      };
      subagents = { ...ensured.subagents, [ensured.paneId]: { ...ensured.entry, permissions: [...ensured.entry.permissions, perm] } };
      subagentsByParent = ensured.subagentsByParent;
      return { subagents, subagentsByParent };
    }
    case "permission_resolved": {
      if (e.subagent_id) {
        const paneId = subagentPaneOf(e.session_id, canonicalSubagentId(e.subagent_id));
        const cur = subagents[paneId];
        if (!cur) return { subagents, subagentsByParent };
        const permissions = cur.permissions.filter((p) => p.permissionId !== e.permission_id);
        if (permissions.length === cur.permissions.length) return { subagents, subagentsByParent };
        return { subagents: { ...subagents, [paneId]: { ...cur, permissions } }, subagentsByParent };
      }
      const ids = subagentsByParent[e.session_id];
      if (!ids?.length) return { subagents, subagentsByParent };
      let changed = false;
      const next = { ...subagents };
      for (const paneId of ids) {
        const cur = next[paneId];
        if (!cur || !cur.permissions.length) continue;
        const permissions = cur.permissions.filter((p) => p.permissionId !== e.permission_id);
        if (permissions.length !== cur.permissions.length) {
          next[paneId] = { ...cur, permissions };
          changed = true;
        }
      }
      return { subagents: changed ? next : subagents, subagentsByParent };
    }
    case "status": {
      if (!isStopped(e.status)) return { subagents, subagentsByParent };
      const ids = subagentsByParent[e.session_id];
      if (!ids?.length) return { subagents, subagentsByParent };
      let changed = false;
      const next = { ...subagents };
      for (const paneId of ids) {
        const cur = next[paneId];
        if (!cur) continue;
        const needsStop = cur.info.state === "running" || cur.info.state === "waiting" || cur.info.state === "requires_action";
        if (!needsStop && !cur.permissions.length) continue;
        next[paneId] = {
          ...cur,
          permissions: [],
          info: needsStop ? { ...cur.info, state: "idle", stop_reason: INTERRUPTED } : cur.info,
        };
        changed = true;
      }
      return { subagents: changed ? next : subagents, subagentsByParent };
    }
    case "turn_ended": {
      const ids = subagentsByParent[e.session_id];
      if (!ids?.length) return { subagents, subagentsByParent };
      let changed = false;
      const next = { ...subagents };
      for (const paneId of ids) {
        const cur = next[paneId];
        if (!cur || !cur.permissions.length) continue;
        next[paneId] = { ...cur, permissions: [] };
        changed = true;
      }
      return { subagents: changed ? next : subagents, subagentsByParent };
    }
    default:
      return { subagents, subagentsByParent };
  }
}
