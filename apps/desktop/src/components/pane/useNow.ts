// One clock for every elapsed time on screen. It ticks only while something listens and the window is shown, and a
// listener re-renders only when the time it shows changes: tenths of a second under a minute, whole seconds after
import { useEffect, useState } from "react";

import { useVisible } from "@/lib/visibility";

const TICK_MS = 100;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function listen(listener: () => void) {
  listeners.add(listener);
  timer ??= setInterval(() => {
    for (const l of listeners) l();
  }, TICK_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
}

/** What an elapsed time since `since` shows at `now`: its tenth of a second under a minute, its second after */
export const shown = (now: number, since: number | null) => {
  if (since === null) return Math.floor(now / TICK_MS);
  const elapsed = now - since;
  return elapsed < 60_000 ? Math.floor(elapsed / TICK_MS) : 600 + Math.floor(elapsed / 1000);
};

/** The current time, refreshed while `active` (and the component can be seen) as often as `since`'s display needs */
export function useNow(active: boolean, since: number | null = null) {
  const [now, setNow] = useState(() => Date.now());
  const visible = useVisible();
  useEffect(() => {
    if (!active || !visible) return;
    let last = shown(Date.now(), since);
    setNow(Date.now());
    return listen(() => {
      const t = Date.now();
      const next = shown(t, since);
      if (next !== last) {
        last = next;
        setNow(t);
      }
    });
  }, [active, visible, since]);
  return now;
}
