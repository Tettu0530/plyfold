// Whether what a component shows can be seen: its pane's tab is the selected one, and the app window is not hidden.
// Timers and polling that only refresh what is on screen stop when it cannot be seen
import { createContext, useContext, useSyncExternalStore } from "react";

/** Set by each tab's content: false while another tab of the pane is selected */
export const PaneVisibleContext = createContext(true);

function subscribeDocument(onChange: () => void) {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}
const documentVisible = () => typeof document === "undefined" || !document.hidden;

/** The app window is shown (not minimized or hidden) */
export function useDocumentVisible(): boolean {
  return useSyncExternalStore(subscribeDocument, documentVisible, () => true);
}

/** This component can be seen: its tab is selected and the window is shown */
export function useVisible(): boolean {
  const inSelectedTab = useContext(PaneVisibleContext);
  const windowShown = useDocumentVisible();
  return inSelectedTab && windowShown;
}
