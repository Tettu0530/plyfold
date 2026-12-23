import { create } from "zustand";

import type { SetupProgress } from "@/lib/types";

/** Where each session's repository setup (.plyfold.yaml) stands, from the engine's "setup" events */
export const useSetups = create<Record<string, SetupProgress>>(() => ({}));

export function setSetupProgress(sessionId: string, progress: SetupProgress | null): void {
  useSetups.setState((all) => {
    const next = { ...all };
    if (progress) next[sessionId] = progress;
    else delete next[sessionId];
    return next;
  }, true);
}

/** Hide a finished or skipped setup's bar (the transcript keeps the notice) */
export function dismissSetup(sessionId: string): void {
  setSetupProgress(sessionId, null);
}
