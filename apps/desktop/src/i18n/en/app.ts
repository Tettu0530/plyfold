// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "Artifacts",
  browserOnly: "The browser is view-only. Launch with Tauri to connect to the engine.",
  showSidebar: "Show sidebar",
  hideSidebar: "Hide sidebar",
  views: "Open views",
  closeView: "Close {title}",
  quitTitle: "Sessions are still working",
  quitDetail: "{count} sessions are working. Quitting stops their agents mid-turn.",
  quitMore: "and {count} more",
  quitCancel: "Cancel",
  quitConfirm: "Quit",
};
