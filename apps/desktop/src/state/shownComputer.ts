// Which computer's sessions the sidebar lists: this one's, or a linked one's. New sessions start there too
import { create } from "zustand";

import { useLinks } from "./store/links";

const KEY = "plyfold.shownComputer";

const saved = () => {
  try {
    return localStorage.getItem(KEY) || null;
  } catch {
    return null;
  }
};

const useChosen = create<{ pc: string | null }>(() => ({ pc: saved() }));

export function showComputer(pc: string | null) {
  if (useChosen.getState().pc === pc) return;
  useChosen.setState({ pc });
  try {
    localStorage.setItem(KEY, pc ?? "");
  } catch {
    // Only not remembered
  }
}

/** The one shown (null: this computer, also when the one chosen is no longer linked) */
export function useShownComputer(): string | null {
  const pc = useChosen((s) => s.pc);
  return useLinks((l) => l.computers.some((c) => c.id === pc && !c.pending)) ? pc : null;
}

/** Where a new session starts when nothing else says: on the computer shown, while it answers */
export function computerForNew(): string | null {
  const { pc } = useChosen.getState();
  const { computers, connected } = useLinks.getState();
  return pc && connected[pc] && computers.some((c) => c.id === pc && !c.pending) ? pc : null;
}
