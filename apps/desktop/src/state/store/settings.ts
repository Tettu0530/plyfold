// Settings, what they change at once, and the screens over the panes

import { setDropZoom } from "@/lib/drop";
import { api, inTauri } from "@/lib/api";
import type { AppSettings } from "@/lib/types";
import { resolveLang, setLang } from "@/i18n";
import { applyTheme } from "@/lib/theme";
import type { GetState, SetState, State } from "./types";
import { scheduleSteering } from "./stream";

/** Size of the whole UI (webview zoom; CSS zoom in the browser preview) */
export function applyScale(percent: number | undefined) {
  const f = (percent ?? 100) / 100;
  setDropZoom(f);
  if (inTauri) {
    void import("@tauri-apps/api/webview").then((w) => w.getCurrentWebview().setZoom(f)).catch(() => {});
  } else {
    document.documentElement.style.zoom = f === 1 ? "" : String(f);
  }
}

/** Set the UI language and tell the engine to use it too (for error and notice text) */
export function applyLang(setting: AppSettings["language"] | undefined) {
  const lang = resolveLang(setting);
  void setLang(lang).catch(console.error);
  if (inTauri) void api.setUiLang(lang).catch(() => {});
}

/** At home: the panes, with none of the other screens. The screens share one area, so opening one closes the others */
export const NO_SCREEN = { profilesView: null, settingsView: null, pluginsView: false, reposView: null, remoteView: false } satisfies Partial<State>;

type Screens = Pick<State, keyof typeof NO_SCREEN>;

export const atHome = (s: Screens) => !s.profilesView && !s.settingsView && !s.pluginsView && !s.reposView && !s.remoteView;

/** Put something in the panes that nobody just asked for, and stay on the screen that is open */
export function withoutLeaving(set: SetState, get: GetState, show: () => void) {
  const { profilesView, settingsView, pluginsView, reposView, remoteView } = get();
  show();
  set({ profilesView, settingsView, pluginsView, reposView, remoteView });
}

export const settingsActions = (set: SetState, get: GetState) =>
  ({
    ...NO_SCREEN,
    settings: {
      editor: "auto",
      cleanup_after_merge: false,
      stall_seconds: 120,
      worktree_default: true,
      send_key: "enter",
      steer_while_working: true,
      language: "auto",
      sidebar_density: "comfortable",
      notify_turn_end: true,
      notify_permission: true,
      notify_workflow: true,
      notify_delegate: true,
      notify_limit: true,
      notify_stalled: true,
      notify_pr: true,
      keybindings: {},
      ui_scale: 100,
      thoughts_expanded: false,
      default_profile: "",
      default_mode: "",
      markdown_mode: "preview",
      remote: false,
    },

    openProfiles: () => {
      if (!get().profilesView) set({ ...NO_SCREEN, profilesView: { closing: false } });
    },
    openSettings: () => {
      if (!get().settingsView) set({ ...NO_SCREEN, settingsView: { closing: false } });
    },

    openPlugins: () => set({ ...NO_SCREEN, pluginsView: true }),
    openRepos: (repo) => set({ ...NO_SCREEN, reposView: { repo: repo ?? null } }),
    openRemote: () => set({ ...NO_SCREEN, remoteView: true }),
    goHome: () => {
      if (atHome(get())) return;
      set(NO_SCREEN);
      get().focusPaneInput(get().focusedPane);
    },

    saveSettings: async (patch) => {
      const prev = get().settings;
      const next = { ...prev, ...patch };
      set({ settings: next });
      if (patch.language) applyLang(next.language);
      if (patch.ui_scale) applyScale(next.ui_scale);
      if (patch.theme) applyTheme(next.theme);
      try {
        await api.saveSettings(next);
        if (patch.steer_while_working) for (const id of Object.keys(get().queues)) scheduleSteering(id);
      } catch (e) {
        set({ settings: prev });
        if (patch.language) applyLang(prev.language);
        if (patch.ui_scale) applyScale(prev.ui_scale);
        if (patch.theme) applyTheme(prev.theme);
        throw e;
      }
    },
  }) satisfies Partial<State>;
