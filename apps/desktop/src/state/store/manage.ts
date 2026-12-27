// Starting, listing, renaming, arranging and stopping sessions

import { t } from "@/i18n";
import { api } from "@/lib/api";
import { computerOf, markFor } from "@/lib/computerMark";
import type { GetState, SetState, State } from "./types";
import { newView } from "./sessions";
import { applyStartingChoices } from "./starting";
import { askTrust } from "../repoTrust";

export const manageActions = (set: SetState, get: GetState) =>
  ({
    changeFolder: async (id, path) => {
      try {
        const pc = computerOf(id);
        if (!(await askTrust(pc ? markFor(pc, path) : path))) return t("store.folderNotTrusted");
        await api.changeFolder(id, path);
        await get().reloadSessions();
        return null;
      } catch (e) {
        return String(e);
      }
    },

    reloadSessions: async () => {
      const records = await api.listSessions();
      set((st) => {
        const sessions = { ...st.sessions };
        for (const r of records) sessions[r.id] = sessions[r.id] ? { ...sessions[r.id], record: r } : newView(r);
        return { sessions };
      });
    },

    startSession: async ({ prompt, ...args }) => {
      const rec = await api.startSession(args);
      await applyStartingChoices(rec);
      await get().openInPane(rec.id);
      if (prompt?.trim()) await get().sendPrompt(rec.id, prompt);
    },

    renameSession: async (id, title) => {
      const t = title.trim();
      if (!t) return;
      await api.renameSession(id, t);
      set((s) => (s.sessions[id] ? { sessions: { ...s.sessions, [id]: { ...s.sessions[id], record: { ...s.sessions[id].record, title: t } } } } : s));
    },

    stopSession: async (id) => {
      await api.closeSession(id);
    },

    suspendSession: async (id) => {
      await api.suspendSession(id);
    },

    restartSession: async (id) => {
      await api.restartSession(id);
    },

    arrangeSessions: async (updates) => {
      const records = await Promise.all(updates.map((u) => api.arrangeSession(u.id, u.pinned, u.rank)));
      set((s) => {
        const sessions = { ...s.sessions };
        for (const rec of records) if (sessions[rec.id]) sessions[rec.id] = { ...sessions[rec.id], record: rec };
        return { sessions };
      });
    },
  }) satisfies Partial<State>;
