// Starting a session's context over, with or without a handoff note

import { api } from "@/lib/api";
import type { GetState, SetState, State } from "./types";
import { withoutKeys } from "./sessions";
import { reloadTranscript } from "./history";

export const contextResetActions = (set: SetState, get: GetState) =>
  ({
    handoffs: {},

    writeHandoff: async (id) => {
      if (id in get().handoffs) return;
      set((s) => ({ handoffs: { ...s.handoffs, [id]: null } }));
      try {
        const note = await api.writeHandoff(id);
        set((s) => (id in s.handoffs ? { handoffs: { ...s.handoffs, [id]: note } } : s));
      } catch (e) {
        // Cancelled by the person: nothing to tell
        if (!(id in get().handoffs)) return;
        get().dropHandoff(id);
        throw e;
      }
    },

    dropHandoff: (id) => set((s) => ({ handoffs: withoutKeys(s.handoffs, new Set([id])) })),

    resetContext: async (id, handoff) => {
      try {
        await api.resetContext(id, handoff?.trim() || null);
        get().dropHandoff(id);
      } finally {
        // Also when the agent did not come back: the reset itself may have been made
        await reloadTranscript(id, false);
      }
    },

    showEarlier: (id) => reloadTranscript(id, true),
  }) satisfies Partial<State>;
