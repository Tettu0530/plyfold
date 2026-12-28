// The pane layout, the tabs in each pane, and the sidebar

import type { GetState, SetState, State } from "./types";
import { evenSizes, freeSlot, leaves, moveSlot, preset, removeSlot, setSizes, splitAt, swapSlots } from "../layout";
import { clampSidebar, SIDEBAR_DEFAULT } from "./savedLayout";
import { detachTabs, paneOf, placeTab, setTabs, tabsAt } from "../paneTabs";
import { focusAfterClose, markTabRead, openTabs, withoutTabResources } from "./tabs";
import { evictInactiveTranscripts } from "./eviction";
import { NO_SCREEN } from "./settings";
import { isDraft } from "../paneIds";
import { viewWith } from "../viewTabs";
import { loadSession } from "./history";

export const paneActions = (set: SetState, get: GetState) =>
  ({
    panes: [null, null, null, null],
    paneTabs: {},
    paneCount: 2,
    layout: preset(2),
    sidebarOpen: true,
    sidebarWidth: SIDEBAR_DEFAULT,
    focusedPane: 0,

    splitFocused: (edge) => {
      const slot = get().splitPane(get().focusedPane, edge, null);
      set({ ...NO_SCREEN, focusedPane: slot });
    },
    evenLayout: () => set((s) => ({ ...NO_SCREEN, layout: evenSizes(s.layout) })),
    setSplitSizes: (path, sizes) => set((s) => ({ layout: setSizes(s.layout, path, sizes) })),
    splitPane: (target, edge, id, from) => {
      const s = get();
      const slot = freeSlot(s.layout);
      const layout = splitAt(s.layout, target, edge, slot);
      set({ layout, ...setTabs(s, slot, [], null), paneCount: leaves(layout).length });
      if (id) void get().openInPane(id, slot, from);
      return slot;
    },
    movePane: (slot, target, edge) =>
      set((s) => {
        if (slot === target) return s;
        const layout = edge === "center" ? swapSlots(s.layout, slot, target) : moveSlot(s.layout, slot, target, edge);
        return { layout, paneCount: leaves(layout).length, focusedPane: slot };
      }),
    removePane: (slot) => {
      const s = get();
      const layout = removeSlot(s.layout, slot);
      if (!layout || layout === s.layout) return;
      const ids = tabsAt(s, slot);
      set({
        ...withoutTabResources(s, ids),
        ...setTabs(s, slot, [], null),
        layout,
        paneCount: leaves(layout).length,
        focusedPane: focusAfterClose(s.layout, layout, slot, s.focusedPane),
      });
      for (const id of ids) {
        if (get().sideChats[id]) void get().closeSideChat(id);
        if (get().sidePanels[id]) get().closeSidePanel(id);
      }
      if (s.focusedPane === slot) get().focusPaneInput(get().focusedPane);
      evictInactiveTranscripts();
    },
    focusPaneInput: (slot) => {
      const id = get().panes[slot];
      if (id && (isDraft(id) || get().sessions[id])) get().insertIntoComposer(id, "");
    },
    toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
    setSidebarWidth: (px) => set({ sidebarWidth: clampSidebar(px) }),

    openInPane: async (id, pane) => {
      // Asked for no pane in particular, a tab in another view is shown there
      if (pane === undefined && paneOf(get(), id) === undefined) {
        const elsewhere = viewWith(get().viewTabs, id);
        if (elsewhere) get().showView(elsewhere.id);
      }
      const next = placeTab(get(), id, pane);
      if (!next) return;
      set({ ...NO_SCREEN, ...next });
      markTabRead(get(), id);
      if (!get().sessions[id]) return;
      await loadSession(id);
      // The cursor follows a sidebar selection unless the user has moved on while it loaded.
      if (get().panes[get().focusedPane] === id) get().insertIntoComposer(id, "");
    },

    selectTab: (id, slot) => {
      if (!tabsAt(get(), slot).includes(id)) return;
      const next = placeTab(get(), id, slot);
      if (!next) return;
      set(next);
      markTabRead(get(), id);
      void loadSession(id).catch(console.error);
    },

    dropTab: (id, slot, placement) => {
      const next = placeTab(get(), id, slot, placement);
      if (!next) return;
      set(next);
      markTabRead(get(), id);
      void loadSession(id).catch(console.error);
    },

    closePane: (slot) => {
      const id = get().panes[slot];
      if (id) get().closeTab(slot, id);
      else get().removePane(slot);
    },

    closeTab: (slot, id) => get().closeTabs(slot, [id]),
    closeTabs: (slot, ids) => {
      const s = get();
      const closing = tabsAt(s, slot).filter((id) => ids.includes(id));
      if (closing.length === 0) return;
      const next = detachTabs(s, slot, closing);
      const focusedPane = next.layout === s.layout ? s.focusedPane : focusAfterClose(s.layout, next.layout, slot, s.focusedPane);
      set({ ...next, ...withoutTabResources(s, closing), focusedPane });
      for (const id of closing) {
        if (get().sideChats[id]) void get().closeSideChat(id);
        if (get().sidePanels[id]) get().closeSidePanel(id);
      }
      if (s.focusedPane === slot && s.panes[slot] !== next.panes[slot]) {
        const active = get().panes[focusedPane];
        if (active) markTabRead(get(), active);
        get().focusPaneInput(focusedPane);
      }
      // The last tab of a view takes the view with it
      const onScreen = get().viewTabs.find((v) => !v.view);
      if (onScreen && get().viewTabs.length > 1 && openTabs(get()).length === 0) get().closeView(onScreen.id);
      evictInactiveTranscripts();
    },

    focusPane: (focusedPane) => set({ focusedPane }),
  }) satisfies Partial<State>;
