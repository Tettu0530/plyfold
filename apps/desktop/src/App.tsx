import { PanelLeft } from "lucide-react";
import { listen } from "@tauri-apps/api/event";
import { canFork } from "@/lib/agents";
import { useDocumentVisible } from "@/lib/visibility";
import { lazy, Suspense, useEffect } from "react";

import { QuitConfirm } from "./components/QuitConfirm";
import { onNotificationOpened } from "@/lib/notify";

import { TooltipProvider } from "@/components/ui/tooltip";
import { ImagePreview } from "./components/ImagePreview";
import { StatusBar } from "./components/StatusBar";
import { setInboxOpen, useInboxUi } from "./state/inbox";
import { UpdateRestartDialog } from "./components/UpdateRestartDialog";
import { PluginInstallDialog } from "./components/PluginInstallDialog";
import { NewProjectDialog } from "./components/NewProjectDialog";
import { TrustDialog } from "./components/TrustDialog";
import { watchPackages } from "./state/pluginPackage";
import { watchPluginThemes } from "./state/plugins";
import { updatePromptIsOpen, useUpdate } from "./state/update";
import { PaneGrid } from "./components/pane/PaneGrid";
import { tabDomId } from "./components/pane/PaneTabs";
import { Rail } from "@/components/Rail";
import { Sidebar } from "./components/Sidebar";
import { ViewTabs } from "./components/ViewTabs";
import { useT } from "./i18n";
import { inTauri } from "./lib/api";
import { leaves } from "./state/layout";
import { tabsAt } from "./state/paneTabs";
import { filesSessionOf, isFiles, isSubagent, subagentTargetOf, useStore } from "./state/store";
import { atHome } from "./state/store/settings";
import { keepFullScreen } from "./lib/escape";
import { DragLayer } from "./components/pane/dnd";
import { actionFor, comboOf, type Action, VIEW_MODS } from "./lib/keymap";
import { currentBindings } from "./state/keys";
import { nextScale } from "./lib/scale";
import { BrowserButton } from "./components/BrowserButton";
import { TerminalButton } from "./components/TerminalButton";
import { PlyfoldMark } from "./components/Logo";
import { isMac, useFullscreen } from "./lib/platform";

const ProfilesView = lazy(() => import("./components/ProfilesView").then((m) => ({ default: m.ProfilesView })));
const SettingsView = lazy(() => import("./components/SettingsView").then((m) => ({ default: m.SettingsView })));
const ReposView = lazy(() => import("./components/ReposView").then((m) => ({ default: m.ReposView })));
const RemoteView = lazy(() => import("./components/RemoteView").then((m) => ({ default: m.RemoteView })));
const PluginsView = lazy(() => import("./components/PluginsView").then((m) => ({ default: m.PluginsView })));
const SearchCard = lazy(() => import("./components/SearchCard").then((m) => ({ default: m.SearchCard })));
const QuickOpen = lazy(() => import("./components/QuickOpen").then((m) => ({ default: m.QuickOpen })));

/** What works on the panes in view does nothing on the other screens, where they cannot be seen */
const HOME_ONLY = new Set<Action>([
  "find",
  "toggleSidebar",
  "stop",
  "splitRight",
  "splitDown",
  "evenLayout",
  "closePane",
  "focusNext",
  "focusPrev",
  "closeView",
  "openDiff",
  "sideChat",
  "quickOpen",
]);

function useShortcuts() {
  // A hidden window (minimized, or behind a full-screen app) pauses every CSS animation (see index.css)
  const windowVisible = useDocumentVisible();
  useEffect(watchPackages, []);
  useEffect(watchPluginThemes, []);
  // A clicked notification opens the session it is about
  useEffect(() => {
    const off = onNotificationOpened((session) => {
      if (session && useStore.getState().records[session]) void useStore.getState().switchToSession(session);
    });
    return () => void off.then((f) => f());
  }, []);
  useEffect(() => {
    if (windowVisible) delete document.documentElement.dataset.windowHidden;
    else document.documentElement.dataset.windowHidden = "";
  }, [windowVisible]);
  useEffect(() => {
    const nativeTabShortcuts = isMac && inTauri;
    const tabShortcut = (index: number | null) => {
      if (updatePromptIsOpen(useUpdate.getState().state)) return;
      const s = useStore.getState();
      // The tabs are out of sight on the other screens
      if (!atHome(s)) return;
      const slot = s.focusedPane;
      if (index === null) {
        const active = s.panes[slot];
        if (active) s.closeTab(slot, active);
        return;
      }
      // Past the last tab, the last one (as in browsers)
      const tabs = tabsAt(s, slot);
      const id = tabs[Math.min(index, tabs.length) - 1];
      if (id !== undefined) {
        s.selectTab(id, slot);
        document.getElementById(tabDomId(id))?.focus({ preventScroll: true });
        s.focusPaneInput(slot);
      }
    };
    // Native menu accelerators also work when a browser or artifact has keyboard focus.
    const shortcutListener = nativeTabShortcuts ? listen<number | null>("pane-tab-shortcut", ({ payload }) => tabShortcut(payload)) : undefined;
    // Past the last view, the last one, as with tabs. The menu and the window may both report one press: going to the
    // same view twice changes nothing
    const viewShortcut = (index: number) => {
      if (updatePromptIsOpen(useUpdate.getState().state)) return;
      const s = useStore.getState();
      const view = s.viewTabs[Math.min(index, s.viewTabs.length) - 1];
      if (view) s.showView(view.id);
    };
    const viewListener = nativeTabShortcuts ? listen<number>("view-shortcut", ({ payload }) => viewShortcut(payload)) : undefined;
    const onKey = (e: KeyboardEvent) => {
      if (updatePromptIsOpen(useUpdate.getState().state)) return;
      const combo = comboOf(e);
      if (combo?.startsWith(`${VIEW_MODS}+`) && /\+[1-9]$/.test(combo)) {
        e.preventDefault();
        if (!e.repeat) viewShortcut(Number(combo.slice(-1)));
        return;
      }
      if (combo === "cmd+w" || (combo && /^cmd\+[1-9]$/.test(combo))) {
        e.preventDefault();
        if (!nativeTabShortcuts && !e.repeat) tabShortcut(combo === "cmd+w" ? null : Number(combo.slice(4)));
        return;
      }
      const s = useStore.getState();
      const action = actionFor(e, currentBindings());
      // ⌘U (attach) is handled by the focused composer, ⌘⇧M by the focused Markdown file
      if (!action || action === "attach" || action === "markdownSource") return;
      e.preventDefault();
      if (HOME_ONLY.has(action) && !atHome(s)) return;
      const shown = leaves(s.layout);
      const zoom = (d: number) => {
        const next = nextScale(s.settings.ui_scale ?? 100, d);
        if (next !== s.settings.ui_scale) void s.saveSettings({ ui_scale: next }).catch(() => {});
      };
      const step = (d: number) => {
        const slot = shown[(shown.indexOf(s.focusedPane) + d + shown.length) % shown.length];
        s.focusPane(slot);
        s.focusPaneInput(slot);
      };
      const stepView = (d: number) => {
        const at = s.viewTabs.findIndex((v) => !v.view);
        s.showView(s.viewTabs[(at + d + s.viewTabs.length) % s.viewTabs.length].id);
      };
      const run: Record<Exclude<Action, "attach" | "markdownSource">, () => void> = {
        search: () => s.setSearchOpen(!s.searchOpen),
        find: () => {
          const id = s.panes[s.focusedPane];
          if (id && (s.sessions[id] || s.subagents[id])) s.toggleFind(id);
        },
        settings: () => (s.settingsView ? s.goHome() : s.openSettings()),
        toggleSidebar: () => s.toggleSidebar(),
        newSession: () => s.newDraft(),
        stop: () => {
          const id = s.panes[s.focusedPane];
          if (!id) return;
          if (isSubagent(id)) {
            const target = subagentTargetOf(id);
            const sub = s.subagents[id];
            if (target && sub?.info.can_cancel) void s.cancelSubagent(target.parentId, target.subagentId);
            return;
          }
          if (s.sessions[id]) void s.cancel(id);
        },
        // The ¥ key on Japanese keyboards counts as \ (see lib/keymap.ts)
        splitRight: () => s.splitFocused("right"),
        splitDown: () => s.splitFocused("bottom"),
        evenLayout: () => s.evenLayout(),
        closePane: () => s.paneCount > 1 && s.removePane(s.focusedPane),
        focusNext: () => step(1),
        focusPrev: () => step(-1),
        newView: () => s.openEmptyView(),
        nextView: () => stepView(1),
        prevView: () => stepView(-1),
        closeView: () => {
          const current = s.viewTabs.find((v) => !v.view);
          if (current) s.closeView(current.id);
        },
        zoomIn: () => zoom(1),
        zoomOut: () => zoom(-1),
        zoomReset: () => void s.saveSettings({ ui_scale: 100 }).catch(() => {}),
        // The focused session's Git and changes view. A conversation and a side chat have no repository (their folder
        // is not one), so the button and this shortcut leave them out, as the pane's own Git button does
        openDiff: () => {
          const id = s.panes[s.focusedPane];
          const r = id ? s.sessions[id]?.record : undefined;
          if (id && r && !r.chat && !r.side_of && r.repo_path && s.gitFolders[r.repo_path] !== false) s.openDiff(id);
        },
        // The focused session's side chat: open it, or put the cursor in it when it is open (closing clears it, so only the × button does)
        sideChat: () => {
          const id = s.panes[s.focusedPane];
          const v = id ? s.sessions[id] : undefined;
          if (!id || !v || !v.record.acp_session_id || !canFork(v.record.agent)) return;
          const side = s.sideChats[id];
          if (!side) void s.openSideChat(id);
          else if (side.id) s.insertIntoComposer(side.id, "");
        },
        // Find a file by name in the focused session's working folder (the session's pane or its Files pane)
        quickOpen: () => {
          if (s.quickOpen) {
            s.setQuickOpen(null);
            return;
          }
          const id = s.panes[s.focusedPane];
          const sid = isFiles(id) ? filesSessionOf(id) : id;
          const r = sid ? s.records[sid] : undefined;
          if (sid && r && !r.chat && (r.worktree_path ?? r.repo_path)) s.setQuickOpen(sid);
        },
        inbox: () => setInboxOpen(!useInboxUi.getState().open),
      };
      run[action]();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      void shortcutListener?.then((off) => off());
      void viewListener?.then((off) => off());
    };
  }, []);
}

export default function App() {
  const t = useT();
  const init = useStore((s) => s.init);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const toggleSidebar = useStore((s) => s.toggleSidebar);
  const sidebarWidth = useStore((s) => s.sidebarWidth);
  const profilesOpen = useStore((s) => s.profilesView !== null);
  const settingsOpen = useStore((s) => s.settingsView !== null);
  const pluginsOpen = useStore((s) => s.pluginsView);
  const reposOpen = useStore((s) => s.reposView !== null);
  const remoteOpen = useStore((s) => s.remoteView);
  const home = useStore(atHome);
  const searchOpen = useStore((s) => s.searchOpen);
  const quickOpen = useStore((s) => s.quickOpen !== null);
  const uiScale = useStore((s) => s.settings.ui_scale ?? 100);
  const fullscreen = useFullscreen();
  // The macOS window controls are drawn by the system, not the page, so the header keeps its size when the page zooms
  const nativeTitleBar = isMac && inTauri && !fullscreen;
  // In full screen, macOS takes an Esc the page did not handle as "exit full screen". Esc closes menus, the find bar,
  // previews and the like here, so in full screen it is always marked handled: on reaching its target, after the
  // menus' own handling (which runs while it travels down) and before any handler that might stop it on the way up.
  // Leave full screen with ⌃⌘F or the window button
  useEffect(() => {
    if (!isMac || !fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || !e.target) return;
      e.target.addEventListener("keydown", keepFullScreen, { once: true });
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [fullscreen]);
  useShortcuts();
  useEffect(() => {
    void init();
  }, [init]);

  return (
    <TooltipProvider>
      <div className="flex h-full flex-col">
        {/* On macOS the window's traffic lights sit over the header's left end (not in full screen, where they are
            hidden); Windows has a regular title bar */}
        <header
          data-tauri-drag-region
          style={nativeTitleBar ? { zoom: 100 / uiScale } : undefined}
          className="grid h-10 shrink-0 grid-cols-[max-content_minmax(0,1fr)_max-content] items-center gap-2 border-b"
        >
          <div data-tauri-drag-region className={`flex items-center gap-2 ${nativeTitleBar ? "pl-[84px]" : "pl-2"}`}>
            <button
              type="button"
              aria-label={sidebarOpen ? t("app.hideSidebar") : t("app.showSidebar")}
              title={sidebarOpen ? t("app.hideSidebar") : t("app.showSidebar")}
              aria-pressed={sidebarOpen}
              onClick={toggleSidebar}
              disabled={!home}
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
            >
              <PanelLeft className="size-4" aria-hidden />
            </button>
            {/* The app's mark and name stay beside the sidebar button (clicks pass through to the drag region) */}
            <span className="pointer-events-none flex items-center gap-1.5 font-medium whitespace-nowrap">
              <PlyfoldMark className="size-4 shrink-0" />
              <span>Plyfold</span>
            </span>
          </div>
          <ViewTabs />
          <div data-tauri-drag-region className="flex items-center gap-2 justify-self-end pr-2">
            <TerminalButton />
            <BrowserButton />
          </div>
        </header>

        <div className="flex min-h-0 grow">
          <Rail />
          <div className="relative flex min-w-0 grow">
            {/* Closing the sidebar animates the clipping width only; the sidebar keeps its own width so its text never reflows.
              While closed it is inert, so focus and screen readers skip it */}
            <div
              style={{ width: sidebarOpen ? sidebarWidth : 0 }}
              inert={!sidebarOpen || !home}
              data-sidebar-closed={sidebarOpen ? undefined : ""}
              className="flex shrink-0 overflow-hidden"
            >
              <Sidebar />
            </div>
            <PaneGrid />
            {/* The other screens the rail switches to are drawn over Home, which stays loaded */}
            <Suspense fallback={null}>
              {profilesOpen && <ProfilesView />}
              {settingsOpen && <SettingsView />}
              {pluginsOpen && <PluginsView />}
              {reposOpen && <ReposView />}
              {remoteOpen && <RemoteView />}
            </Suspense>
          </div>
        </div>
        <StatusBar />
        {!inTauri && <p className="fixed right-3 bottom-9 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">{t("app.browserOnly")}</p>}
      </div>
      <Suspense fallback={null}>{searchOpen && <SearchCard />}</Suspense>
      <Suspense fallback={null}>{quickOpen && <QuickOpen />}</Suspense>
      <ImagePreview />
      <DragLayer />
      <UpdateRestartDialog />
      <QuitConfirm />
      <PluginInstallDialog />
      <NewProjectDialog />
      <TrustDialog />
    </TooltipProvider>
  );
}
