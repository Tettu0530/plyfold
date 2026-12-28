// Letting go of the transcripts of closed sessions, so long-running windows do not hold every conversation

import { storeApi } from "./access";
import { openTabs } from "./tabs";
import {
  diffSessionOf,
  filesSessionOf,
  gitSessionOf,
  isDiff,
  isFiles,
  isGit,
  isTerminal,
  subagentTargetOf,
  terminalSessionOf,
  ultraTargetOf,
} from "../paneIds";
import { BUSY } from "./sessions";
import { emptyTranscript, isBackgroundTaskOutcome } from "../transcript";

let evictionScheduled = false;

/** Run evictInactiveTranscripts once after the current burst of events (after the store has settled) */
export function scheduleEviction() {
  if (evictionScheduled) return;
  evictionScheduled = true;
  setTimeout(() => {
    evictionScheduled = false;
    evictInactiveTranscripts();
  }, 0);
}

/** Maximum number of closed, inactive sessions whose transcripts remain cached in memory */
const MAX_LOADED_INACTIVE = 4;

/** Tracks recently loaded/accessed session ids from oldest to newest for transcript LRU eviction */
export const loadedSessionOrder = new Set<string>();

export function touchLoadedSession(id: string) {
  loadedSessionOrder.delete(id);
  loadedSessionOrder.add(id);
}

/** Release transcripts of oldest closed, inactive sessions above `limit` (reopened sessions reload from SQLite). */
export function evictInactiveTranscripts(limit = MAX_LOADED_INACTIVE) {
  storeApi.setState((st) => {
    const keep = new Set<string>();
    for (const tab of openTabs(st)) {
      if (st.sessions[tab]) keep.add(tab);
      else if (isGit(tab)) keep.add(gitSessionOf(tab));
      else if (isDiff(tab)) keep.add(diffSessionOf(tab));
      else if (isFiles(tab)) keep.add(filesSessionOf(tab));
      else if (isTerminal(tab)) keep.add(terminalSessionOf(tab));
      else {
        const sub = subagentTargetOf(tab);
        if (sub) keep.add(sub.parentId);
        const ultra = ultraTargetOf(tab);
        if (ultra) keep.add(ultra.sessionId);
      }
    }
    for (const [mainId, side] of Object.entries(st.sideChats)) {
      keep.add(mainId);
      if (side.id) keep.add(side.id);
    }
    // Mounted side panels belong to sessions in openTabs(st), already in `keep`. Off-screen views keep their panel
    // tab choice in `sidePanels` so returning restores it, but must not pin their transcripts in memory forever.
    if (st.find) keep.add(st.find.sessionId);

    const candidates: string[] = [];
    const seen = new Set<string>();
    const consider = (id: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      const v = st.sessions[id];
      if (!v || !v.historyLoaded || keep.has(id)) return;
      if (BUSY.includes(v.record.status) || v.permissions.length > 0 || v.forms.length > 0 || v.sendingFirstPrompt || (st.queues[id]?.length ?? 0) > 0) return;
      // A running background task still needs its card, so that its result is shown and noticed when it ends
      if (v.transcript.backgroundTasks.some((task) => !isBackgroundTaskOutcome(task.state))) return;
      candidates.push(id);
    };
    // Any loaded session not tracked in loadedSessionOrder is considered oldest first
    for (const id of Object.keys(st.sessions)) {
      if (!loadedSessionOrder.has(id)) consider(id);
    }
    for (const id of loadedSessionOrder) consider(id);

    const excess = candidates.length - Math.max(0, limit);
    if (excess <= 0) return st;

    const sessions = { ...st.sessions };
    let subagents = st.subagents;
    let subagentsByParent = st.subagentsByParent;
    let subagentsCopied = false;
    for (let i = 0; i < excess; i++) {
      const id = candidates[i];
      loadedSessionOrder.delete(id);
      sessions[id] = { ...sessions[id], transcript: emptyTranscript(), historyLoaded: false, whole: false };
      if (subagentsByParent[id]?.length) {
        if (!subagentsCopied) {
          subagents = { ...st.subagents };
          subagentsByParent = { ...st.subagentsByParent };
          subagentsCopied = true;
        }
        for (const paneId of subagentsByParent[id]) delete subagents[paneId];
        delete subagentsByParent[id];
      }
    }
    // Finished workflow records of those sessions (they can be large) are read again when their card is shown
    let workflows = st.workflows;
    let workflowsBySession = st.workflowsBySession;
    for (let i = 0; i < excess; i++) {
      const id = candidates[i];
      const ids = st.workflowsBySession[id];
      if (!ids?.length) continue;
      const kept = ids.filter((wid) => {
        const status = st.workflows[wid]?.status;
        return status === "running" || status === "pending";
      });
      if (kept.length === ids.length) continue;
      if (workflows === st.workflows) {
        workflows = { ...st.workflows };
        workflowsBySession = { ...st.workflowsBySession };
      }
      for (const wid of ids) if (!kept.includes(wid)) delete workflows[wid];
      if (kept.length) workflowsBySession[id] = kept;
      else delete workflowsBySession[id];
    }
    const dropped = workflows === st.workflows ? {} : { workflows, workflowsBySession };
    return subagentsCopied ? { sessions, subagents, subagentsByParent, ...dropped } : { sessions, ...dropped };
  });
}
