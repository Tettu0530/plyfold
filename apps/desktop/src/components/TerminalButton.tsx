// App header button beside the browser's: opens a terminal in the folder of the session in focus. With no session in
// focus (a new session, the browser) or one that has no folder (an everyday conversation), it opens in the home folder.
// The terminal is not a part of any one pane, so it is not among the pane's tools
import { SquareTerminal } from "lucide-react";

import { useT } from "@/i18n";
import { inTauri } from "@/lib/api";
import { cn } from "@/lib/utils";
import { HOME_TERMINAL, useStore } from "@/state/store";

const ANCHOR = "app:terminal";

/** The session whose folder a terminal opens in (the focused pane's), or the home folder */
const terminalTargetOf = (s: Parameters<Parameters<typeof useStore>[0]>[0]) => {
  const focused = s.panes[s.focusedPane];
  const record = focused ? s.sessions[focused]?.record : undefined;
  return record && (record.worktree_path || record.repo_path) ? record.id : HOME_TERMINAL;
};

/** A new shell tab in the focused pane */
export const openTerminalHere = () => useStore.getState().openTerminal(terminalTargetOf(useStore.getState()), ANCHOR);

function useTerminalTarget(): { id: string; home: boolean } {
  const id = useStore(terminalTargetOf);
  return { id, home: id === HOME_TERMINAL };
}

export function TerminalButton() {
  const t = useT();

  const target = useTerminalTarget();
  // A terminal runs a real shell, which only the app can start
  if (!inTauri) return null;
  return (
    <button
      type="button"
      aria-label={t("pane.openTerminal")}
      title={target.home ? t("pane.openTerminalHome") : t("pane.openTerminal")}
      onClick={() => useStore.getState().openTerminal(target.id, ANCHOR)}
      className={cn("relative flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground")}
    >
      <SquareTerminal className="size-4" aria-hidden />
    </button>
  );
}
