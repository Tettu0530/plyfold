// UI state. The store is put together here from the slices in store/, which hold its actions by topic

import type { SessionRecord } from "@/lib/types";
import { useEffect } from "react";
import { create } from "zustand";

import { api, inTauri } from "@/lib/api";
import { loadInfoCache } from "./infoCache";
import { captureView, serializeSaved, SESSION_LAYOUTS_KEY, viewOwnerOf } from "./sessionLayouts";
import { serializeViews, VIEW_TABS_KEY, withoutTabs } from "./viewTabs";
import type { State } from "./store/types";
import { connectStore } from "./store/access";
import { isListed } from "./store/sessions";
import { syncRecords, syncPending, mergeWorkflow, indexWorkflows } from "./store/reduce";
import { openTabs } from "./store/tabs";
import { freshOptions, maybeUpdateInfoCache } from "./store/history";
import { loadEffort } from "./store/starting";
import { LAYOUT_KEY, readViewTabs, restoreLayout } from "./store/savedLayout";
import { shapeOf, viewActions } from "./store/views";
import { paneActions } from "./store/panes";
import { pageActions } from "./store/pages";
import { sideChatActions } from "./store/sideChats";
import { queueActions } from "./store/queue";
import { draftActions } from "./store/drafts";
import { forkActions } from "./store/forks";
import { contextResetActions } from "./store/contextReset";
import { turnActions } from "./store/turns";
import { removalActions } from "./store/removal";
import { taskActions } from "./store/tasks";
import { settingsActions } from "./store/settings";
import { manageActions } from "./store/manage";
import { ultraRunActions } from "./store/ultraRuns";
import { engineActions } from "./store/engine";

// Re-exported so components get these from the same import as the store they read them with
export * from "./paneIds";
export type { SubagentView } from "./subagentViews";
export type {
  NotificationReadTarget,
  SideChat,
  ConversationFind,
  SessionView,
  Draft,
  FileTarget,
  FilePage,
  PreviewPage,
  ArtifactPage,
  Queued,
  SessionSidePanel,
  State,
} from "./store/types";
export {
  isListedRecord,
  listedRecords,
  isDelegatedUnder,
  CHILD_LIST,
  delegatedPaneId,
  delegatedSessionOf,
  delegatedChildren,
  isBusyStatus,
  isTrashedRecord,
  isListed,
  awaitsWorkflow,
  isAsking,
  isResting,
  workflowIdsOf,
} from "./store/sessions";
export { applyStreamEvents, keepUnchanged, reduceEvent, fresherLiveTurn, mergeWorkflow } from "./store/reduce";
export { openTabs, leavesShowing, visibleSessions } from "./store/tabs";
export { evictInactiveTranscripts } from "./store/eviction";
export { restoreTranscript, loadSession } from "./store/history";
export { scheduleStreamEvent } from "./store/stream";
export { modeIds } from "./store/starting";
export { SIDEBAR_MIN, SIDEBAR_DEFAULT, restoreLayout } from "./store/savedLayout";
export { defaultProfile } from "./store/drafts";

/** Whether this folder is in a git repository: true until it is known not to be (so a repository's Git view never waits) */
export function useIsGitFolder(path: string | null | undefined): boolean {
  const known = useStore((st) => (path ? st.gitFolders[path] : undefined));
  useEffect(() => {
    if (path && known === undefined) void useStore.getState().checkGitFolder(path);
  }, [path, known]);
  return known !== false;
}

const VERDICTS_KEY = "plyfold.verdicts";
const VERDICT_RUNS_KEY = "plyfold.verdictRuns";
const SUMMARIES_KEY = "plyfold.comparisonSummaries";
/** Attention notices (error, stalled, waiting) the person has read: kept across restarts */
const READ_ATTENTION_KEY = "plyfold.readAttention";
function readComparisonSessions<T>(key: string): Record<string, T> {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, T>) : {};
  } catch {
    return {};
  }
}

/** The views of the last run. The one that was on screen is put back in init, once the sessions are known */
const savedViews = readViewTabs();

/** Numbers what is put into message boxes, so the same text twice is two of them */
let inserts = 0;

export const useStore = create<State>((rawSet, get, storeApi) => {
  const set: typeof rawSet = (partial, replace) => {
    const patch = (state: State) => {
      const resolved = typeof partial === "function" ? partial(state) : partial;
      // Stream patches carry the existing records/pending because chunks only affect the transcript.
      if (!resolved || resolved === state || !resolved.sessions || (resolved.records && resolved.pending)) return resolved;
      const records = resolved.records ?? syncRecords(state.sessions, resolved.sessions, state.records);
      const pending = resolved.pending ?? syncPending(state.sessions, resolved.sessions, state.pending);
      if (records === state.records && pending === state.pending) return resolved;
      const currentTurns = resolved.liveTurns ?? state.liveTurns;
      let liveTurns = currentTurns;
      if (records !== state.records) {
        for (const id in currentTurns) {
          if (resolved.sessions[id]?.info) continue;
          if (liveTurns === currentTurns) liveTurns = { ...currentTurns };
          delete liveTurns[id];
        }
      }
      return { ...resolved, records, pending, liveTurns };
    };
    return replace ? rawSet(patch as (s: State) => State, true) : rawSet(patch);
  };
  storeApi.setState = set;
  connectStore(storeApi);
  return {
    sessions: {},
    records: {},
    pending: {},
    liveTurns: {},
    subagents: {},
    subagentsByParent: {},
    ...pageActions(set, get),
    ...viewActions(set, get),
    viewTabs: savedViews.tabs,
    ...draftActions(set, get),
    verdicts: readComparisonSessions(VERDICTS_KEY),
    verdictRuns: readComparisonSessions(VERDICT_RUNS_KEY),
    comparisonSummaries: readComparisonSessions(SUMMARIES_KEY),
    setComparisonSummary: (group, summary) =>
      set((s) => {
        const comparisonSummaries = { ...s.comparisonSummaries, [group]: summary };
        try {
          localStorage.setItem(SUMMARIES_KEY, JSON.stringify(comparisonSummaries));
        } catch {
          // Still available for this app run.
        }
        return { comparisonSummaries };
      }),
    setVerdict: (group, session, runs) =>
      set((s) => {
        const verdicts = { ...s.verdicts, [group]: session };
        // The one it replaces is not read again
        const verdictRuns = { ...s.verdictRuns, [session]: runs };
        if (s.verdicts[group] !== session) delete verdictRuns[s.verdicts[group]];
        try {
          localStorage.setItem(VERDICT_RUNS_KEY, JSON.stringify(verdictRuns));
          localStorage.setItem(VERDICTS_KEY, JSON.stringify(verdicts));
        } catch {
          // Not remembered, still applied
        }
        return { verdicts, verdictRuns };
      }),
    ...engineActions(set, get, savedViews.live),
    profiles: [],
    ...paneActions(set, get),
    searchOpen: false,
    quickOpen: null,
    find: null,
    repoNames: {},
    ...taskActions(set, get),
    ...turnActions(set, get),
    workflows: {},
    workflowsBySession: {},
    failedWorkflows: {},
    dismissFailedWorkflow: (id) =>
      set((s) => {
        if (!(id in s.failedWorkflows)) return s;
        const failedWorkflows = { ...s.failedWorkflows };
        delete failedWorkflows[id];
        return { failedWorkflows };
      }),
    diffVersion: 0,
    bumpDiff: () => set((s) => ({ diffVersion: s.diffVersion + 1 })),
    keptBranches: [],
    noteKeptBranches: (more) => {
      if (more.length > 0) set((s) => ({ keptBranches: [...s.keptBranches.filter((b) => !more.some((m) => m.branch === b.branch)), ...more] }));
    },
    dismissKeptBranches: () => set({ keptBranches: [] }),
    comparisonHistoryVersion: 0,
    refreshComparisonHistory: () => set((s) => ({ comparisonHistoryVersion: s.comparisonHistoryVersion + 1 })),
    ...settingsActions(set, get),
    infoCache: loadInfoCache(),
    effort: loadEffort(),
    unread: {},
    backgroundNotices: [],
    prNotices: [],
    notePr: (notice) =>
      set((s) => ({ prNotices: [...s.prNotices.filter((n) => n.sessionId !== notice.sessionId || n.news.about !== notice.news.about), notice] })),
    readAttention: readComparisonSessions<{ status: SessionRecord["status"]; at: number }>(READ_ATTENTION_KEY),
    markNotificationsRead: (targets) =>
      set((s) => {
        if (!targets.length) return s;
        const unread = { ...s.unread };
        const readAttention = { ...s.readAttention };
        let backgroundNotices = s.backgroundNotices;
        let prNotices = s.prNotices;
        for (const target of targets) {
          const { sessionId, at } = target;
          switch (target.kind) {
            case "turn":
              if (unread[sessionId]?.at === at) delete unread[sessionId];
              break;
            case "background":
              backgroundNotices = backgroundNotices.filter((notice) => notice.sessionId !== sessionId || notice.taskId !== target.taskId || notice.at !== at);
              break;
            case "pr":
              prNotices = prNotices.filter((n) => n.sessionId !== sessionId || n.news.about !== target.about || n.at !== at);
              break;
            case "attention": {
              // Read until the session leaves this status: a rename or a restart does not bring it back
              const record = s.sessions[sessionId]?.record;
              if (record?.status === target.status) readAttention[sessionId] = { status: target.status, at };
              break;
            }
          }
        }
        return { unread, backgroundNotices, prNotices, readAttention };
      }),
    ...forkActions(set, get),
    ...manageActions(set, get),
    ...ultraRunActions(set, get),

    refreshProfiles: async () => {
      if (!inTauri) return;
      set({ profiles: await api.listProfiles() });
    },
    ...sideChatActions(set, get),
    composerInsert: null,
    insertIntoComposer: (scope, text) => set({ composerInsert: { scope, text, n: ++inserts } }),
    insertTaken: (n) => set((s) => (s.composerInsert?.n === n ? { composerInsert: null } : s)),
    optionReads: {},
    refreshProfileOptions: (profile, again = false) => {
      if (!inTauri || get().optionReads[profile]?.reading || (freshOptions.has(profile) && !again)) return;
      freshOptions.add(profile);
      const done = (reading: boolean, error: string | null) => (s: State) => ({ optionReads: { ...s.optionReads, [profile]: { reading, error } } });
      set(done(true, null));
      void api.profileOptions(profile).then(
        (info) =>
          set((s) => {
            const infoCache = maybeUpdateInfoCache(s.infoCache, profile, info);
            return { ...done(false, null)(s), ...(infoCache ? { infoCache } : {}) };
          }),
        // Not reachable (signed out, no key, offline): tried again only when asked to, so a broken profile does not
        // start its agent every time the new session screen shows it
        (e: unknown) => set(done(false, String(e).replace(/^Error: /, ""))),
      );
    },

    gitFolders: {},
    checkGitFolder: async (path) => {
      const known = get().gitFolders[path];
      if (known !== undefined) return known;
      let git = true;
      try {
        git = inTauri ? await api.folderIsGit(path) : true;
      } catch {
        // Unknown: treat it as a repository, as before
      }
      set((st) => ({ gitFolders: { ...st.gitFolders, [path]: git } }));
      return git;
    },
    ...queueActions(set, get),

    usage: null,
    loadUsage: async () => {
      if (!inTauri) return;
      try {
        set({ usage: await api.usageSummary({ days: 30 }) });
      } catch {
        // New sessions can start even if counting fails
      }
    },
    setSearchOpen: (searchOpen) => set({ searchOpen }),
    setQuickOpen: (quickOpen) => set({ quickOpen }),
    toggleFind: (sessionId) =>
      set((s) => ({
        find: s.find?.sessionId === sessionId ? null : { sessionId, query: "", active: 0, token: (s.find?.token ?? 0) + 1 },
      })),
    showFind: (sessionId, query, active) => set((s) => ({ find: { sessionId, query, active, token: (s.find?.token ?? 0) + 1 } })),
    setFindQuery: (query) => set((s) => (s.find ? { find: { ...s.find, query, active: 0, token: s.find.token + 1 } } : s)),
    stepFind: (delta, count) =>
      set((s) => {
        if (!s.find || count <= 0) return s;
        return { find: { ...s.find, active: (s.find.active + delta + count) % count, token: s.find.token + 1 } };
      }),
    closeFind: () => set({ find: null }),

    loadWorkflows: async (sessionId) => {
      const list = await api.workflows(sessionId).catch(() => []);
      if (!list.length) return;
      set((s) => {
        const workflows = { ...s.workflows };
        for (const w of list) workflows[w.id] = mergeWorkflow(workflows[w.id], w);
        return { workflows, workflowsBySession: indexWorkflows(s.workflowsBySession, list) };
      });
    },
    ...contextResetActions(set, get),

    loadRepoNames: async () => {
      const repos = await api.listRepos().catch(() => []);
      set({ repoNames: Object.fromEntries(repos.filter((r) => r.settings.name).map((r) => [r.path, r.settings.name])) });
    },

    renameRepoGroup: async (path, name) => {
      await api.renameRepo(path, name);
      set((s) => {
        const repoNames = { ...s.repoNames };
        if (name.trim()) repoNames[path] = name.trim();
        else delete repoNames[path];
        return { repoNames };
      });
    },
    ...removalActions(set, get),
  };
});

// Coalesce layout saves so drag updates do not write synchronously on every frame.
let layoutSaveTimer: ReturnType<typeof setTimeout> | undefined;
function saveLayout() {
  if (layoutSaveTimer === undefined) return;
  clearTimeout(layoutSaveTimer);
  layoutSaveTimer = undefined;
  const st = useStore.getState();
  const { layout, focusedPane, sidebarOpen, sidebarWidth } = st;
  // Reuse the restoration filter so transient tabs never displace a saved conversation.
  const saved = restoreLayout(
    { panes: st.panes, paneTabs: st.paneTabs, layout, focusedPane, sidebarOpen, sidebarWidth },
    (id) => !!st.sessions[id] && isListed(st.sessions[id]),
  );
  try {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify(saved));
  } catch {
    // Failing to save doesn't affect behavior
  }
  try {
    const isSession = (id: string) => !!st.sessions[id] && isListed(st.sessions[id]);
    const owner = viewOwnerOf(shapeOf(st), st.previews, isSession);
    const live = captureView(shapeOf(st), owner ? st.sidePanels[owner] : null, st.previews, Date.now());
    localStorage.setItem(VIEW_TABS_KEY, serializeViews(st.viewTabs, live));
  } catch {
    // As above
  }
  try {
    localStorage.setItem(SESSION_LAYOUTS_KEY, serializeSaved(st.sessionLayouts));
  } catch {
    // As above
  }
}
if (typeof window !== "undefined") window.addEventListener("pagehide", saveLayout);

// A read attention notice comes back once its session leaves that status and returns to it (stopped with an error
// again, say): drop the mark when the status changes, or the session is gone. Saved so a restart keeps it
useStore.subscribe((st, prev) => {
  if (!st.ready || (st.records === prev.records && st.readAttention === prev.readAttention)) return;
  let readAttention = st.readAttention;
  for (const id in st.readAttention) {
    if (st.records[id]?.status !== st.readAttention[id].status) {
      if (readAttention === st.readAttention) readAttention = { ...st.readAttention };
      delete readAttention[id];
    }
  }
  if (readAttention !== st.readAttention) {
    useStore.setState({ readAttention });
    return;
  }
  if (st.readAttention === prev.readAttention) return;
  try {
    localStorage.setItem(READ_ATTENTION_KEY, JSON.stringify(st.readAttention));
  } catch {
    // Unavailable storage: the marks last until the app quits
  }
});

useStore.subscribe((st, prev) => {
  if (
    !st.ready ||
    (st.panes === prev.panes &&
      st.paneTabs === prev.paneTabs &&
      st.layout === prev.layout &&
      st.focusedPane === prev.focusedPane &&
      st.sidebarOpen === prev.sidebarOpen &&
      st.sidebarWidth === prev.sidebarWidth &&
      st.sessionLayouts === prev.sessionLayouts &&
      st.viewTabs === prev.viewTabs &&
      st.sidePanels === prev.sidePanels)
  )
    return;
  clearTimeout(layoutSaveTimer);
  layoutSaveTimer = setTimeout(saveLayout, 250);
});

// A tab is in one view at a time: opening it on screen takes it out of the views put away
useStore.subscribe((st, prev) => {
  if (st.panes === prev.panes && st.paneTabs === prev.paneTabs && st.layout === prev.layout) return;
  const viewTabs = withoutTabs(st.viewTabs, new Set(openTabs(st)));
  if (viewTabs !== st.viewTabs) useStore.setState({ viewTabs });
});
