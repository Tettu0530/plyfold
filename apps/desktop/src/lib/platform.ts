import { useEffect, useState } from "react";

import type { MessageKey } from "@/i18n";
import { inTauri } from "./api";

// Per-OS differences in the UI. Outside a browser (tests) this counts as macOS, the platform the app was built on

export const isMac = typeof navigator === "undefined" || /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

export const isWindows = typeof navigator !== "undefined" && /Win/.test(navigator.platform || navigator.userAgent);

/** What showing a file in the system's file manager is called */
export const REVEAL_LABEL: MessageKey = isMac ? "pane.revealMac" : isWindows ? "pane.revealWindows" : "pane.revealLinux";

/** How to install gh (GitHub CLI): a command, or its page where that depends on the distribution */
export const GH_INSTALL = isMac ? "brew install gh" : isWindows ? "winget install --id GitHub.cli" : "https://cli.github.com";

/**
 * Whether the browser pane can show its page in a native webview over the pane (macOS and Windows). On Linux the main
 * window's webview sits in a box that cannot take a second one, so the pane keeps using a frame there
 */
export const nativeBrowser = inTauri && (isMac || isWindows);

/**
 * Whether the window is in full screen (macOS hides the traffic lights there, so the header needs no room for them).
 * Checked again whenever the window is resized, which entering and leaving full screen does
 */
export function useFullscreen(): boolean {
  const [full, setFull] = useState(false);
  useEffect(() => {
    if (!inTauri) return;
    let alive = true;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const w = getCurrentWindow();
      const check = () =>
        void w.isFullscreen().then(
          (f) => alive && setFull(f),
          () => {},
        );
      check();
      const off = await w.onResized(check);
      if (alive) unlisten = off;
      else off();
    });
    return () => {
      alive = false;
      unlisten?.();
    };
  }, []);
  return full;
}
