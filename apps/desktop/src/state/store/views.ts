// The views (tabs in the title bar): putting the one on screen away, bringing one back, and moving sessions between them

import type { GetState, SetState, State } from "./types";
import { captureView, filterView, type SessionLayout, shownTabs, tabOwner, trimSaved, viewOwnerOf, type ViewShape } from "../sessionLayouts";
import { newViewId, placeView, singleView, viewSessions, type ViewTab, viewWith } from "../viewTabs";
import { storeApi } from "./access";
import { ultraInstead } from "./ultraRuns";
import { leaves } from "../layout";
import { paneOf, placeTab, setTabs, tabsAt } from "../paneTabs";
import { isListed, withoutKeys } from "./sessions";
import { filePathOf, isArtifact, isDraft, isFile, isPreview, isSubagent } from "../paneIds";
import { markTabRead, openTabs, visibleSessions, withoutTabResources } from "./tabs";
import { loadSession } from "./history";
import { evictInactiveTranscripts } from "./eviction";
import { readSessionLayouts } from "./savedLayout";
import { NO_SCREEN, withoutLeaving } from "./settings";
import { hasComposerDraft } from "../composerDrafts";

export const shapeOf = (s: State): ViewShape => ({ layout: s.layout, panes: s.panes, paneTabs: s.paneTabs, focusedPane: s.focusedPane });

const asSaved = (v: ViewShape): SessionLayout => ({ ...v, sidePanel: null, pages: {}, at: 0 });

/** The view a session was last in, without what is open elsewhere now; just the session when that is not known */
function lastLayout(s: State, id: string): SessionLayout {
  const mine = s.sessionLayouts[id];
  const taken = new Set([...viewSessions(shapeOf(s)), ...s.viewTabs.flatMap((v) => (v.view ? viewSessions(v.view) : []))]);
  const kept = mine && filterView(mine, (tab) => !taken.has(tab) && !taken.has(tabOwner(tab, mine.pages) ?? ""));
  return kept && shownTabs(kept).includes(id) ? { ...mine, ...kept } : asSaved(singleView([id]));
}

/** Take a session off the view it is in, to be placed elsewhere. Returns its companion tabs and the web pages of its view */
function lift(id: string) {
  const s = storeApi.getState();
  const away = viewWith(s.viewTabs, id)?.view;
  const pages = away?.pages ?? {};
  const mine = shownTabs(away ?? shapeOf(s)).filter((tab) => tab === id || tabOwner(tab, { ...pages, ...s.previews }) === id);
  if (!away) {
    const rest = filterView(shapeOf(s), (tab) => !mine.includes(tab));
    storeApi.setState({ ...rest, paneCount: leaves(rest.layout).length });
  }
  // The tabs of a view put away leave it once the session is on screen (see the subscription below)
  storeApi.setState((st) => ({ previews: { ...pages, ...st.previews } }));
  return { tabs: mine.filter((tab) => tab !== id), pages };
}

/** Put a session's companions behind it, in its pane */
function follow(id: string, tabs: readonly string[]) {
  for (const tab of tabs) {
    storeApi.setState((st) => {
      const slot = paneOf(st, id);
      return slot === undefined ? st : setTabs(st, slot, [...tabsAt(st, slot), tab], id);
    });
  }
}

/** Put the view on screen away and show `view` in its tab (`viewId`), or in a new tab after the current one (null) */
export function changeView(s: State, viewId: string | null, view: SessionLayout): Partial<State> {
  const shape = shapeOf(s);
  const isSession = (id: string) => !!s.sessions[id] && isListed(s.sessions[id]);
  const previews = { ...s.previews };
  for (const [page, p] of Object.entries(view.pages ?? {})) previews[page] ??= p;
  const next = filterView(view, (tab) => {
    if (isDraft(tab)) return !!s.drafts[tab];
    if (isPreview(tab)) return !!previews[tab];
    if (isArtifact(tab)) return !!s.artifacts[tab];
    if (isSubagent(tab)) return !!s.subagents[tab];
    const owner = tabOwner(tab, previews, isSession);
    return owner === null || isSession(owner);
  });
  const left = viewOwnerOf(shape, s.previews, isSession);
  const away = shownTabs(shape).length ? captureView(shape, left ? s.sidePanels[left] : null, s.previews, Date.now()) : null;
  const viewTabs = s.viewTabs.flatMap((tab): ViewTab[] => {
    const here = tab.id === viewId ? [{ ...tab, view: null }] : [];
    // Another view, or the one on screen making way for a new layout in its own tab
    if (tab.view || here.length) return here.length ? here : [tab];
    // An empty view is not worth a tab
    const old = away ? [{ ...tab, view: away }] : [];
    return viewId === null ? [...old, { id: newViewId(), view: null }] : old;
  });
  const owner = viewOwnerOf(next, previews, isSession);
  const filePages = { ...s.filePages };
  for (const tab of shownTabs(next)) if (isFile(tab)) filePages[tab] ??= { path: filePathOf(tab), navSeq: 0 };
  return {
    layout: next.layout,
    panes: next.panes,
    paneTabs: next.paneTabs,
    focusedPane: next.focusedPane,
    paneCount: leaves(next.layout).length,
    viewTabs,
    viewOwner: owner,
    previews,
    filePages,
    sidePanels: owner && view.sidePanel && !s.sidePanels[owner] ? { ...s.sidePanels, [owner]: view.sidePanel } : s.sidePanels,
  };
}

/** Load what a view that just came on screen shows, and let go of what it left */
function afterViewChange() {
  const s = storeApi.getState();
  for (const tab of visibleSessions(s)) {
    if (!tab) continue;
    markTabRead(s, tab);
    if (s.sessions[tab]) void loadSession(tab).catch(console.error);
  }
  evictInactiveTranscripts();
  s.focusPaneInput(s.focusedPane);
}

export const viewActions = (set: SetState, get: GetState) =>
  ({
    sessionLayouts: readSessionLayouts(),
    viewOwner: null,

    switchToSession: async (id, itself = false) => {
      const s = get();
      const ultra = itself ? null : ultraInstead(s, id);
      if (ultra) return s.openUltra(id, ultra.id);
      const shape = shapeOf(s);
      const here = shownTabs(shape);
      const listed = s.sessions[id] && isListed(s.sessions[id]);
      if (listed && !here.includes(id)) {
        const elsewhere = viewWith(s.viewTabs, id);
        if (here.length === 0 && !elsewhere) {
          // Nothing on screen to disturb: the way it was when its view was closed
          const current = s.viewTabs.find((v) => !v.view);
          set(changeView(s, current?.id ?? null, lastLayout(s, id)));
          set((st) => ({ sessionLayouts: withoutKeys(st.sessionLayouts, new Set(viewSessions(shapeOf(st)))) }));
          afterViewChange();
        } else if (elsewhere && !s.panes[s.focusedPane] && here.length > 0) {
          // An empty pane beside others was split off to be filled, so the session comes here
          const slot = s.focusedPane;
          const { tabs } = lift(id);
          set((st) => placeTab(st, id, slot) ?? st);
          follow(id, tabs);
        }
      }
      return get().openInPane(id);
    },

    openInNewView: async (id) => {
      const s = get();
      if (!s.sessions[id]) return;
      const away = viewWith(s.viewTabs, id);
      const home = away?.view ?? shapeOf(s);
      if (!shownTabs(home).includes(id)) {
        set(changeView(s, null, lastLayout(s, id)));
        set((st) => ({ sessionLayouts: withoutKeys(st.sessionLayouts, new Set(viewSessions(shapeOf(st)))) }));
      } else if (viewSessions(home).length > 1) {
        const { tabs, pages } = lift(id);
        set(changeView(get(), null, { ...asSaved(singleView([id, ...tabs])), pages }));
      } else if (away) {
        // A view of its own already
        get().showView(away.id);
      }
      afterViewChange();
      return get().openInPane(id);
    },

    openEmptyView: () => {
      set(NO_SCREEN);
      if (openTabs(get()).length > 0) set((s) => changeView(s, null, asSaved(singleView([]))));
      afterViewChange();
    },

    showView: (viewId) => {
      if (!get().viewTabs.some((v) => v.id === viewId)) return;
      get().goHome();
      const s = get();
      const view = s.viewTabs.find((v) => v.id === viewId)?.view;
      // The one on screen already
      if (!view) return;
      set(changeView(s, viewId, view));
      afterViewChange();
    },

    closeView: (viewId) => {
      const s = get();
      const at = s.viewTabs.findIndex((v) => v.id === viewId);
      if (at < 0) return;
      if (!s.viewTabs[at].view) {
        const next = s.viewTabs[at + 1] ?? s.viewTabs[at - 1];
        // Closed from another screen, that one stays
        if (next) withoutLeaving(set, get, () => get().showView(next.id));
        else {
          // The only one: an empty view takes over
          if (openTabs(s).length === 0) return;
          set(changeView(s, null, asSaved(singleView([]))));
        }
      }
      set((st) => {
        const closed = st.viewTabs.find((v) => v.id === viewId)?.view;
        const viewTabs = st.viewTabs.filter((v) => v.id !== viewId);
        if (!closed) return { viewTabs };
        const kept = Object.fromEntries(viewSessions(closed).map((id) => [id, closed]));
        // A new session with something typed, or already starting, is not lost: "New session" brings it back
        const done = shownTabs(closed).filter((id) => isDraft(id) && !st.drafts[id]?.busy && !hasComposerDraft(id));
        return { viewTabs, sessionLayouts: trimSaved({ ...st.sessionLayouts, ...kept }), ...withoutTabResources(st, done) };
      });
      evictInactiveTranscripts();
    },
    closeOtherViews: (viewId) => {
      get().showView(viewId);
      for (const v of get().viewTabs) if (v.id !== viewId) get().closeView(v.id);
    },
    renameView: (viewId, name) => set((s) => ({ viewTabs: s.viewTabs.map((v) => (v.id === viewId ? { ...v, name: name.trim() || undefined } : v)) })),

    moveView: (viewId, before) => set((s) => ({ viewTabs: placeView(s.viewTabs, viewId, before) })),

    moveToView: (id, viewId) => {
      const s = get();
      if (!s.viewTabs.some((v) => v.id === viewId && v.view)) return;
      if (viewWith(s.viewTabs, id)?.id === viewId) return get().showView(viewId);
      const { tabs } = lift(id);
      get().showView(viewId);
      const next = placeTab(get(), id, get().focusedPane, "right");
      if (next) set(next);
      follow(id, tabs);
      void loadSession(id).catch(console.error);
    },
  }) satisfies Partial<State>;
