// In full screen, macOS takes an Esc the page did not handle as "exit full screen", so there the app marks every Esc as
// handled. This keeps apart the ones only marked for that from those a menu or a dialog has used

const kept = new WeakSet<Event>();

/** Keep full screen on this Esc. Whatever listens above can still use it */
export function keepFullScreen(e: Event) {
  if (e.defaultPrevented) return;
  kept.add(e);
  e.preventDefault();
}

/** A menu, dialog or field has already used this Esc */
export const escapeTaken = (e: Event) => e.defaultPrevented && !kept.has(e);
