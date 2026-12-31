// What opens in a pane or beside a session: web pages, artifacts, files, diffs, terminals and side panels

import { artifactIdOfUrl, artifactLibraryUrl } from "@/lib/urls";
import { addRecentFile, parseRecentFiles, RECENT_FILES_KEY, type RecentFile } from "../recentFiles";
import type { ArtifactPage, FilePage, GetState, SessionSidePanel, SetState, State } from "./types";
import {
  ARTIFACT_LIBRARY_PANE,
  comparePaneOf,
  ultraPaneOf,
  diffPaneOf,
  filePaneOf,
  gitPaneOf,
  isFile,
  isFiles,
  isTerminal,
  subagentPaneOf,
  terminalNumberOf,
  terminalPaneOf,
  terminalSessionOf,
  turnDiffPaneOf,
} from "../paneIds";
import { paneOf, tabsAt } from "../paneTabs";
import { putAway, viewWith } from "../viewTabs";
import { markTabRead, openTabs, swapTab } from "./tabs";
import { canonicalSubagentId } from "../transcript";
import { leaves } from "../layout";
import { shownTabs } from "../sessionLayouts";
import { loadSession } from "./history";
import { standsForUltra } from "./ultraRuns";

function readRecentFiles(): RecentFile[] {
  try {
    const raw = localStorage.getItem(RECENT_FILES_KEY);
    return raw ? parseRecentFiles(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

export const pageActions = (set: SetState, get: GetState) =>
  ({
    sidePanels: {},
    recentFiles: readRecentFiles(),
    previews: {},
    artifacts: {},
    filePages: {},
    openPreview: (url, anchor) => {
      const s = get();
      const id = `preview:${Date.now()}`;
      set({ previews: { ...s.previews, [id]: { url, anchor } } });
      // A tab in the focused pane
      void get().openInPane(id, s.focusedPane, anchor);
    },
    setPreviewUrl: (id, url) => set((s) => (s.previews[id] ? { previews: { ...s.previews, [id]: { ...s.previews[id], url } } } : s)),
    openArtifact: (url, anchor, slot) => {
      const s = get();
      const artifactId = artifactIdOfUrl(url);
      const id = artifactId ? `artifact:${artifactId}` : ARTIFACT_LIBRARY_PANE;
      const libraryUrl = artifactLibraryUrl(url) ?? url;
      const page: ArtifactPage = { url, libraryUrl, fromLibrary: !artifactId, anchor };
      const existing = paneOf(s, id);
      set({ artifacts: { ...s.artifacts, [id]: page } });
      if (existing !== undefined) {
        get().selectTab(id, existing);
        return;
      }
      void get().openInPane(id, slot ?? s.focusedPane, anchor);
    },
    showArtifactIn: (tab, url) => {
      const s = get();
      const slot = paneOf(s, tab);
      const artifactId = artifactIdOfUrl(url);
      const id = artifactId ? `artifact:${artifactId}` : ARTIFACT_LIBRARY_PANE;
      const anchor = s.previews[tab]?.anchor ?? "app:browser";
      // Already open somewhere: that tab is shown, and the browser tab it was picked in goes away
      if (slot === undefined || paneOf(s, id) !== undefined || viewWith(s.viewTabs, id)) {
        if (slot !== undefined) get().closeTab(slot, tab);
        get().openArtifact(url, anchor);
        return;
      }
      const page: ArtifactPage = { url, libraryUrl: artifactLibraryUrl(url) ?? url, fromLibrary: true, anchor };
      set({ artifacts: { ...s.artifacts, [id]: page }, ...swapTab(s, tab, id) });
      set((now) => ({ previews: Object.fromEntries(Object.entries(now.previews).filter(([key]) => key !== tab)) }));
    },
    showBrowserStart: (tab) => {
      const s = get();
      if (!s.artifacts[tab]) return;
      const id = `preview:${Date.now()}`;
      set({ previews: { ...s.previews, [id]: { url: "", anchor: s.artifacts[tab].anchor } }, ...swapTab(s, tab, id) });
      set((now) => ({ artifacts: Object.fromEntries(Object.entries(now.artifacts).filter(([key]) => key !== tab)) }));
    },
    setArtifactUrl: (id, url, fromLibrary) =>
      set((s) => {
        const current = s.artifacts[id];
        if (!current) return s;
        return {
          artifacts: {
            ...s.artifacts,
            [id]: {
              ...current,
              url,
              libraryUrl: artifactLibraryUrl(url) ?? current.libraryUrl,
              fromLibrary: fromLibrary ?? current.fromLibrary,
            },
          },
        };
      }),
    fileTargets: {},
    diffFile: null,

    openTurnDiff: (id, before, after) => {
      const s = get();
      const pane = turnDiffPaneOf(id, before, after);
      const shown = paneOf(s, pane);
      if (shown !== undefined) {
        get().selectTab(pane, shown);
        return;
      }
      const beside = paneOf(s, id) ?? s.focusedPane;
      const slot = get().splitPane(beside, "right", null);
      void get().openInPane(pane, slot);
    },

    openDiff: (id, scope = "working", file, asPane = false) => {
      const s = get();
      const pane = scope === "git" ? gitPaneOf(id) : diffPaneOf(id, scope);
      if (file && scope !== "git") set((st) => ({ diffFile: { pane, path: file, seq: (st.diffFile?.seq ?? 0) + 1 } }));
      const shown = paneOf(s, pane);
      if (shown !== undefined) {
        get().selectTab(pane, shown);
        return;
      }
      // In the side panel of the session, where it is on screen. What a branch changed since it started is a pane:
      // it is read next to other candidates
      const own = paneOf(s, id);
      if (own !== undefined && scope !== "session" && !asPane) {
        get().selectTab(id, own);
        get().openSidePanel(id, { tab: scope === "git" ? "git" : "diff" });
        return;
      }
      // Next to the session's pane (or the focused one)
      const slot = get().splitPane(own ?? s.focusedPane, "right", null);
      void get().openInPane(pane, slot);
    },

    openCompare: (group, from) => {
      const pane = comparePaneOf(group);
      // Open in another view, or its session is: go there
      const elsewhere =
        paneOf(get(), pane) === undefined && (viewWith(get().viewTabs, pane) ?? (paneOf(get(), from) === undefined && viewWith(get().viewTabs, from)));
      if (elsewhere) get().showView(elsewhere.id);
      const s = get();
      const shown = paneOf(s, pane);
      if (shown !== undefined) {
        get().selectTab(pane, shown);
        return;
      }
      const beside = paneOf(s, from) ?? s.focusedPane;
      const slot = get().splitPane(beside, "right", null);
      void get().openInPane(pane, slot, `compare:${group}`);
    },

    openUltra: (sessionId, workflowId) => {
      const pane = ultraPaneOf(sessionId, workflowId);
      const s = get();
      // Shown already, here or in another view: go there. Else a tab next to the session that asked, when it is on screen
      const known = paneOf(s, pane) !== undefined || !!viewWith(s.viewTabs, pane);
      void s.openInPane(pane, known ? undefined : paneOf(s, sessionId));
      if (standsForUltra(s.ultraRuns, sessionId)) markTabRead(get(), sessionId);
    },

    openSidePanel: (sessionId, panel) => {
      const normalized: SessionSidePanel =
        panel.tab === "subagent" && panel.subagentId ? { tab: "subagent", subagentId: canonicalSubagentId(panel.subagentId) } : panel;
      set((s) => ({ sidePanels: { ...s.sidePanels, [sessionId]: normalized } }));
      if (normalized.tab === "sideChat") {
        void get().openSideChat(sessionId);
      }
    },

    closeSidePanel: (sessionId) => {
      set((s) => {
        if (!s.sidePanels[sessionId]) return s;
        const sidePanels = { ...s.sidePanels };
        delete sidePanels[sessionId];
        return { sidePanels };
      });
    },

    openFiles: (id) => {
      const s = get();
      const sessionSlot = paneOf(s, id);
      if (sessionSlot === undefined) {
        void get().openInPane(id);
      } else if (s.panes[sessionSlot] !== id) {
        get().selectTab(id, sessionSlot);
      }
      get().openSidePanel(id, { tab: "files" });
    },

    openFile: (path, line, endLine) => {
      const s = get();
      const id = filePaneOf(path);
      const prev = s.filePages[id];
      const page: FilePage = { path, line, endLine, navSeq: (prev?.navSeq ?? 0) + 1 };
      set({ filePages: { ...s.filePages, [id]: page } });
      get().noteRecentFile(path, null);
      const existing = paneOf(s, id);
      if (existing !== undefined) {
        get().selectTab(id, existing);
        return;
      }
      // Reuse a slot that already holds a file viewer or touched-files tab so clicking multiple links adds tabs cleanly
      const sibling = openTabs(s).find((tab) => isFile(tab) || isFiles(tab));
      const siblingSlot = sibling ? paneOf(s, sibling) : undefined;
      if (siblingSlot !== undefined) {
        void get().openInPane(id, siblingSlot);
        return;
      }
      const empty = leaves(s.layout).find((slot) => !s.panes[slot] && tabsAt(s, slot).length === 0);
      const slot = empty !== undefined ? empty : get().splitPane(s.focusedPane, "right", null);
      void get().openInPane(id, slot);
    },

    openTerminal: (id, anchor) => {
      const s = get();
      // A new shell each time, in the focused pane: the lowest number not in use for this session
      const used = new Set(
        [...openTabs(s), ...Object.values(putAway(s.sessionLayouts, s.viewTabs)).flatMap(shownTabs)]
          .filter((tab) => isTerminal(tab) && terminalSessionOf(tab) === id)
          .map(terminalNumberOf),
      );
      let n = 1;
      while (used.has(n)) n++;
      void get().openInPane(terminalPaneOf(id, n), s.focusedPane, anchor ?? `${id}:shells`);
    },

    openSubagent: (parentId, subagentId, slot) => {
      const s = get();
      const canonical = canonicalSubagentId(subagentId);
      const pane = subagentPaneOf(parentId, canonical);
      const shown = paneOf(s, pane);
      if (s.sessions[parentId] && !s.sessions[parentId].historyLoaded) {
        void loadSession(parentId);
      }
      if (slot !== undefined) {
        void get().openInPane(pane, slot, `${parentId}:subagent`);
        return;
      }
      // Opening a subagent from its card shows it in the side panel. A tab left from an earlier pop-out would keep it
      // in the tab bar instead, so it goes
      if (shown !== undefined) get().closeTab(shown, pane);
      const parentSlot = paneOf(get(), parentId);
      if (parentSlot === undefined) {
        void get().openInPane(parentId);
      } else if (get().panes[parentSlot] !== parentId) {
        get().selectTab(parentId, parentSlot);
      }
      get().openSidePanel(parentId, { tab: "subagent", subagentId: canonical });
    },
    showInFiles: (sessionId, rel, line) => {
      const prev = get().fileTargets[sessionId];
      set((s) => ({ fileTargets: { ...s.fileTargets, [sessionId]: { rel, line, seq: (prev?.seq ?? 0) + 1 } } }));
      get().openFiles(sessionId);
    },

    noteRecentFile: (path, session) => {
      const recentFiles = addRecentFile(get().recentFiles, { path, session, at: Date.now() });
      set({ recentFiles });
      try {
        localStorage.setItem(RECENT_FILES_KEY, JSON.stringify(recentFiles));
      } catch {
        // Unavailable storage: the list lasts until the app quits
      }
    },
  }) satisfies Partial<State>;
