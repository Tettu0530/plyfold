// The trash, and taking deleted sessions out of everything the store keeps

import { api } from "@/lib/api";
import type { KeptBranch } from "@/lib/types";
import type { EffortPreferences, GetState, SetState, State } from "./types";
import { withoutKeys } from "./sessions";
import { dropComposerDrafts, dropUltraDraftsOf } from "../composerDrafts";
import { withoutTabs } from "../viewTabs";
import { storeApi } from "./access";
import { loadedSessionOrder } from "./eviction";
import { deferredSteering, steeringRequests } from "./stream";
import { openingSideChats } from "./sideChats";
import { forgetGitStatus } from "../gitStatus";
import { EFFORT_KEY } from "./starting";
import { diffPaneOf, filesPaneOf, gitPaneOf, isTerminal, subagentTargetOf, terminalSessionOf, ultraTargetOf } from "../paneIds";
import { openTabs } from "./tabs";
import { paneOf } from "../paneTabs";
import { emptyTranscript } from "../transcript";

/**
 * What the store keeps for sessions that were deleted for good, taken out: their views and every per-session map.
 * The side chats and reviewers the engine deleted with them go too. `removed` lists every id that went
 */
function withoutSessions(s: State, ids: readonly string[]): { patch: Partial<State>; removed: string[] } {
  const removed = new Set(ids);
  for (const id of ids) {
    const side = s.sideChats[id]?.id;
    if (side) removed.add(side);
  }
  for (const view of Object.values(s.sessions)) {
    if (view.record.side_of && removed.has(view.record.side_of)) removed.add(view.record.id);
  }
  let subagents = s.subagents;
  for (const id of removed) {
    for (const paneId of s.subagentsByParent[id] ?? []) {
      if (subagents === s.subagents) subagents = { ...s.subagents };
      delete subagents[paneId];
    }
  }
  let workflows = s.workflows;
  const lostWorkflows = new Set<string>();
  for (const id of removed) {
    for (const wid of s.workflowsBySession[id] ?? []) {
      lostWorkflows.add(wid);
      if (workflows === s.workflows) workflows = { ...s.workflows };
      delete workflows[wid];
    }
  }
  const lostRuns = Object.values(s.ultraRuns).filter((r) => removed.has(r.session_id));
  for (const r of lostRuns) lostWorkflows.add(r.id);
  let sideChats = withoutKeys(s.sideChats, removed);
  for (const [mainId, side] of Object.entries(sideChats)) {
    if (!side.id || !removed.has(side.id)) continue;
    if (sideChats === s.sideChats) sideChats = { ...s.sideChats };
    delete sideChats[mainId];
  }
  dropComposerDrafts(removed);
  dropUltraDraftsOf(removed);
  const patch: Partial<State> = {
    sessions: withoutKeys(s.sessions, removed),
    subagents,
    subagentsByParent: withoutKeys(s.subagentsByParent, removed),
    workflows,
    workflowsBySession: withoutKeys(s.workflowsBySession, removed),
    failedWorkflows: withoutKeys(s.failedWorkflows, lostWorkflows),
    ultraRuns: withoutKeys(s.ultraRuns, new Set(lostRuns.map((r) => r.id))),
    sideChats,
    quotes: withoutKeys(s.quotes, removed),
    sidePanels: withoutKeys(s.sidePanels, removed),
    fileTargets: withoutKeys(s.fileTargets, removed),
    sessionLayouts: withoutKeys(s.sessionLayouts, removed),
    viewTabs: withoutTabs(s.viewTabs, removed),
    ...(s.viewOwner && removed.has(s.viewOwner) ? { viewOwner: null } : {}),
    unread: withoutKeys(s.unread, removed),
    readAttention: withoutKeys(s.readAttention, removed),
    approvalModes: withoutKeys(s.approvalModes, removed),
    queues: withoutKeys(s.queues, removed),
    resumes: withoutKeys(s.resumes, removed),
    mail: withoutKeys(s.mail, removed),
  };
  if (s.backgroundNotices.some((notice) => removed.has(notice.sessionId))) {
    patch.backgroundNotices = s.backgroundNotices.filter((notice) => !removed.has(notice.sessionId));
  }
  if (s.prNotices.some((notice) => removed.has(notice.sessionId))) patch.prNotices = s.prNotices.filter((notice) => !removed.has(notice.sessionId));
  if (s.find && removed.has(s.find.sessionId)) patch.find = null;
  const effortSessions = withoutKeys(s.effort.sessions, removed);
  if (effortSessions !== s.effort.sessions) patch.effort = { ...s.effort, sessions: effortSessions };
  return { patch, removed: [...removed] };
}

/** Drop deleted sessions from the store and from the module's own per-session state */
export function forgetSessions(ids: readonly string[]) {
  if (!ids.length) return;
  let removed: string[] = [];
  let effort: EffortPreferences | undefined;
  storeApi.setState((s) => {
    const out = withoutSessions(s, ids);
    removed = out.removed;
    effort = out.patch.effort;
    return out.patch;
  });
  for (const id of removed) {
    loadedSessionOrder.delete(id);
    steeringRequests.delete(id);
    deferredSteering.delete(id);
    openingSideChats.delete(id);
    forgetGitStatus(id);
  }
  if (effort) {
    try {
      localStorage.setItem(EFFORT_KEY, JSON.stringify(effort));
    } catch {
      // Keep updated effort in memory even if localStorage is unavailable.
    }
  }
}

export const removalActions = (set: SetState, get: GetState) =>
  ({
    trashSession: async (id) => {
      const rec = await api.trashSession(id);
      for (const pane of [
        id,
        gitPaneOf(id),
        diffPaneOf(id),
        diffPaneOf(id, "session"),
        filesPaneOf(id),
        ...openTabs(get()).filter(
          (tab) => (isTerminal(tab) && terminalSessionOf(tab) === id) || subagentTargetOf(tab)?.parentId === id || ultraTargetOf(tab)?.sessionId === id,
        ),
      ]) {
        const slot = paneOf(get(), pane);
        if (slot !== undefined) get().closeTab(slot, pane);
      }
      loadedSessionOrder.delete(id);
      set((s) => {
        const cur = s.sessions[id];
        if (!cur) return s;
        const patch: Partial<State> = {
          sessions: { ...s.sessions, [id]: { ...cur, record: rec, transcript: emptyTranscript(), historyLoaded: false } },
          sessionLayouts: withoutKeys(s.sessionLayouts, new Set([id])),
          viewTabs: withoutTabs(s.viewTabs, new Set([id])),
        };
        if (s.viewOwner === id) patch.viewOwner = null;
        if (s.find?.sessionId === id) patch.find = null;
        if (s.subagentsByParent[id]?.length) {
          const subagents = { ...s.subagents };
          const subagentsByParent = { ...s.subagentsByParent };
          for (const paneId of subagentsByParent[id]) delete subagents[paneId];
          delete subagentsByParent[id];
          patch.subagents = subagents;
          patch.subagentsByParent = subagentsByParent;
        }
        return patch;
      });
    },

    restoreSession: async (id) => {
      const rec = await api.restoreSession(id);
      set((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id], record: rec } } } : s));
    },

    emptyTrash: async (removeWorktree, computers = [null]) => {
      const kept: KeptBranch[] = [];
      const failed: unknown[] = [];
      await Promise.all(
        computers.map((pc) =>
          api.emptyTrash(pc, removeWorktree).then(
            (out) => {
              forgetSessions(out.deleted);
              kept.push(...out.kept);
            },
            (e) => failed.push(e),
          ),
        ),
      );
      if (!failed.length) return kept;
      // What the others kept is told all the same
      get().noteKeptBranches(kept);
      throw failed[0];
    },

    removeSession: async (id, removeWorktree) => {
      const kept = await api.deleteSession(id, removeWorktree);
      forgetSessions([id]);
      for (const pane of [
        id,
        gitPaneOf(id),
        diffPaneOf(id),
        diffPaneOf(id, "session"),
        filesPaneOf(id),
        ...openTabs(get()).filter(
          (tab) => (isTerminal(tab) && terminalSessionOf(tab) === id) || subagentTargetOf(tab)?.parentId === id || ultraTargetOf(tab)?.sessionId === id,
        ),
      ]) {
        const slot = paneOf(get(), pane);
        if (slot !== undefined) get().closeTab(slot, pane);
      }
      return kept;
    },
  }) satisfies Partial<State>;
