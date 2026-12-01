import { useLayoutEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { useStore } from "@/state/store";

/** Shows a pane's own actions at the right end of its tab strip, while its tab is the selected one */
export function PaneActions({ slot, id, children }: { slot: number; id: string; children: ReactNode }) {
  const active = useStore((s) => s.panes[slot] === id);
  const [host, setHost] = useState<Element | null>(null);
  // Every render, since the tab strip can be remounted (layout changes) while this pane stays mounted; same value, no update
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useLayoutEffect(() => setHost(document.querySelector(`[data-pane-actions="${slot}"]`)));
  return active && host ? createPortal(children, host) : null;
}
