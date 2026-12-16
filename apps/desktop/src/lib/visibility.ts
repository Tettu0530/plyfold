// Whether what a component shows can be seen: its pane's tab is the selected one, and the app window is not hidden.
// Timers and polling that only refresh what is on screen stop when it cannot be seen
import { createContext, useContext, useRef, useSyncExternalStore } from "react";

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

/**
 * Wraps a store selector so that, while this component cannot be seen, it returns what it last returned while it could.
 * The store then sees no change and a hidden tab skips re-rendering on stream updates; it catches up when shown
 */
export function useHeldSelector<S, T>(selector: (state: S) => T): (state: S) => T {
  const visible = useVisible();
  const held = useRef<{ value: T } | null>(null);
  return heldSelector(visible, held, selector);
}

/** useHeldSelector's selector for one render; `held` lives across renders, so a tab shown again reads afresh */
export function heldSelector<S, T>(visible: boolean, held: { current: { value: T } | null }, selector: (state: S) => T): (state: S) => T {
  return (state) => {
    if (!visible && held.current) return held.current.value;
    const value = selector(state);
    held.current = { value };
    return value;
  };
}
