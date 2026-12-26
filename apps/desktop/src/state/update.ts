// Updates from inside the app (tauri-plugin-updater). The installed app checks the release feed a little after it
// starts and every six hours; a development build never checks. The download is verified against the release's
// signature before offering to install it and restart
import { linkedPc } from "@/lib/ipc";
import { create } from "zustand";

import { inTauri } from "@/lib/api";
import { isWindows } from "@/lib/platform";

type Update = Awaited<ReturnType<typeof import("@tauri-apps/plugin-updater").check>>;

type UpdateState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "current" }
  | { kind: "available"; version: string; error?: string }
  | { kind: "downloading"; version: string; done: number; total: number | null }
  | { kind: "downloaded"; version: string; prompt: boolean; installed?: boolean; nextLaunch?: boolean; error?: string }
  | { kind: "installing"; version: string }
  | { kind: "error"; message: string };

let pending: Update = null;
let closeHookArmed = false;
let closeInstalling = false;

export const useUpdate = create<{ state: UpdateState }>(() => ({ state: { kind: "idle" } }));
const set = (state: UpdateState) => useUpdate.setState({ state });

export function downloadPercent(done: number, total: number | null): number | null {
  if (!total || total <= 0) return null;
  return Math.min(100, Math.round((done / total) * 100));
}

export function updatePromptIsOpen(state: UpdateState): boolean {
  return state.kind === "installing" || (state.kind === "downloaded" && state.prompt);
}

export function showUpdatePrompt(prompt: boolean) {
  const { state } = useUpdate.getState();
  if (state.kind === "downloaded") set({ ...state, prompt });
}

function armWindowsInstallOnClose() {
  if (closeHookArmed || !inTauri) return;
  closeHookArmed = true;
  void import("@tauri-apps/api/window")
    .then(({ getCurrentWindow }) =>
      getCurrentWindow().onCloseRequested((event) => {
        const { state } = useUpdate.getState();
        const update = pending;
        if (closeInstalling || !update || state.kind !== "downloaded" || !state.nextLaunch || state.installed) return;
        event.preventDefault();
        closeInstalling = true;
        void update.install({ restartAfterInstall: false }).catch(() => getCurrentWindow().destroy());
      }),
    )
    .catch(() => {
      closeHookArmed = false;
    });
}

/** Look for a newer version. quiet: a background check, which leaves no error on screen */
export async function checkForUpdate(quiet = false) {
  if (!inTauri) return;
  const now = useUpdate.getState().state.kind;
  if (now === "checking" || now === "downloading" || now === "downloaded" || now === "installing") return;
  const previous = pending;
  pending = null;
  set({ kind: "checking" });
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    pending = await check();
    set(pending ? { kind: "available", version: pending.version } : { kind: "current" });
  } catch (e) {
    set(quiet ? { kind: "idle" } : { kind: "error", message: String(e) });
  } finally {
    void previous?.close().catch(() => {});
  }
}

/**
 * Keep the verified download available until the user decides to restart. Looks at the feed again first, because the
 * version found earlier (up to six hours ago) may no longer be the newest one
 */
export async function downloadUpdate() {
  const { state } = useUpdate.getState();
  let update = pending;
  if (!update || state.kind !== "available") return;
  set({ kind: "downloading", version: update.version, done: 0, total: null });
  try {
    const { check } = await import("@tauri-apps/plugin-updater");
    const fresh = await check();
    if (!fresh) {
      // Nothing newer than this app any more (installed by other means, or the release was withdrawn)
      pending = null;
      void update.close().catch(() => {});
      set({ kind: "current" });
      return;
    }
    if (fresh.version !== update.version) {
      void update.close().catch(() => {});
      pending = update = fresh;
    } else if (fresh !== update) {
      void fresh.close().catch(() => {});
    }
  } catch {
    // The feed could not be reached again: download what was found before
  }
  if (pending !== update) return;
  const version = update.version;
  let done = 0;
  let total: number | null = null;
  set({ kind: "downloading", version, done, total });
  try {
    await update.download((e) => {
      if (useUpdate.getState().state.kind !== "downloading") return;
      if (e.event === "Started") total = e.data.contentLength ?? null;
      else if (e.event === "Progress") done += e.data.chunkLength;
      else return;
      set({ kind: "downloading", version, done, total });
    });
    set({ kind: "downloaded", version, prompt: true });
  } catch (e) {
    set({ kind: "available", version, error: String(e) });
  }
}

/** Stage the downloaded update so it takes effect the next time Plyfold starts, without restarting now. */
export async function installOnNextLaunch() {
  const update = pending;
  const { state } = useUpdate.getState();
  if (!update || state.kind !== "downloaded" || !state.prompt) return;
  const { version } = state;
  if (state.installed) {
    set({ kind: "downloaded", version, prompt: false, installed: true, nextLaunch: true });
    return;
  }
  if (isWindows) {
    // On Windows, update.install() exits the running app immediately, so run it when the user closes the window.
    armWindowsInstallOnClose();
    set({ kind: "downloaded", version, prompt: false, installed: false, nextLaunch: true });
    return;
  }
  set({ kind: "installing", version });
  try {
    await update.install();
    set({ kind: "downloaded", version, prompt: false, installed: true, nextLaunch: true });
  } catch (e) {
    set({ kind: "downloaded", version, prompt: true, installed: false, error: String(e) });
  }
}

export async function restartForUpdate() {
  const update = pending;
  const { state } = useUpdate.getState();
  if (!update || state.kind !== "downloaded" || !state.prompt) return;
  const { version, nextLaunch } = state;
  let installed = state.installed ?? false;
  set({ kind: "installing", version });
  try {
    if (!installed) {
      if (isWindows) {
        // The installer exits this process and restarts Plyfold itself.
        await update.install({ restartAfterInstall: true });
        return;
      }
      await update.install();
      installed = true;
    }
    const { relaunch } = await import("@tauri-apps/plugin-process");
    await relaunch();
  } catch (e) {
    set({ kind: "downloaded", version, prompt: true, installed, nextLaunch, error: String(e) });
  }
}

/** Background checks for the installed app (called once at startup) */
export function startUpdateChecks() {
  if (!inTauri || linkedPc || import.meta.env.DEV) return;
  setTimeout(() => void checkForUpdate(true), 10_000);
  setInterval(() => void checkForUpdate(true), 6 * 60 * 60 * 1000);
}
