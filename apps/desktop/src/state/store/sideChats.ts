// Side chats: a fork of a session shown in its side panel

import type { SessionRecord } from "@/lib/types";
import { api } from "@/lib/api";
import type { GetState, SetState, SideChat, State } from "./types";
import { newView } from "./sessions";
import { loadSession } from "./history";

export const openingSideChats = new Map<string, Promise<SessionRecord>>();

export const sideChatActions = (set: SetState, get: GetState) =>
  ({
    sideChats: {},

    openSideChat: async (mainId) => {
      if (get().sidePanels[mainId]?.tab !== "sideChat") {
        set((s) => ({ sidePanels: { ...s.sidePanels, [mainId]: { tab: "sideChat" } } }));
      }
      if (get().sideChats[mainId]) return;
      const existing = Object.values(get().sessions).find((v) => v.record.side_of === mainId && !v.record.review);
      const opening: SideChat = { id: null, openedAt: existing?.record.created_at ?? Date.now(), error: null };
      set((s) => ({ sideChats: { ...s.sideChats, [mainId]: opening } }));
      try {
        let rec = existing?.record;
        let pending = openingSideChats.get(mainId);
        if (!rec || pending) {
          if (!pending) {
            pending = api.openSideChat(mainId);
            openingSideChats.set(mainId, pending);
            void pending
              .finally(() => {
                if (openingSideChats.get(mainId) === pending) openingSideChats.delete(mainId);
              })
              .catch(() => {});
          }
          rec = await pending;
        }
        const sideRecord = rec;
        set((s) => {
          const cur = s.sessions[sideRecord.id] ?? { ...newView(sideRecord), historyLoaded: true };
          const sessions = { ...s.sessions, [sideRecord.id]: { ...cur, record: sideRecord } };
          return { sessions };
        });
        await loadSession(sideRecord.id);
        set((s) =>
          s.sideChats[mainId] === opening
            ? { sideChats: { ...s.sideChats, [mainId]: { id: sideRecord.id, openedAt: sideRecord.created_at, error: null } } }
            : s,
        );
      } catch (e) {
        set((s) => (s.sideChats[mainId] === opening ? { sideChats: { ...s.sideChats, [mainId]: { ...opening, error: String(e) } } } : s));
      }
    },

    quotes: {},
    setQuote: (id, text) =>
      set((s) => {
        const rest = { ...s.quotes };
        if (text) rest[id] = text;
        else delete rest[id];
        return { quotes: rest };
      }),
    replyTo: (id, text) => {
      get().setQuote(id, text.trim());
      get().insertIntoComposer(id, "");
    },
    askSideChat: async (mainId, answer) => {
      await get().openSideChat(mainId);
      const sideId = get().sideChats[mainId]?.id;
      if (!sideId) return;
      get().replyTo(sideId, answer);
    },

    closeSideChat: async (mainId) => {
      set((s) => {
        const hadChat = !!s.sideChats[mainId];
        const hadPanel = s.sidePanels[mainId]?.tab === "sideChat";
        if (!hadChat && !hadPanel) return s;
        const patch: Partial<State> = {};
        if (hadChat) {
          const sideChats = { ...s.sideChats };
          delete sideChats[mainId];
          patch.sideChats = sideChats;
        }
        if (hadPanel) {
          const sidePanels = { ...s.sidePanels };
          delete sidePanels[mainId];
          patch.sidePanels = sidePanels;
        }
        return patch;
      });
    },

    refreshSideChat: async (mainId) => {
      const side = get().sideChats[mainId];
      if (!side) return;
      if (side.id) {
        try {
          await api.closeSideChat(side.id);
        } catch (e) {
          set((s) => (s.sideChats[mainId] === side ? { sideChats: { ...s.sideChats, [mainId]: { ...side, error: String(e) } } } : s));
          return;
        }
        set((s) => {
          const sessions = { ...s.sessions };
          const queues = { ...s.queues };
          const approvalModes = { ...s.approvalModes };
          delete sessions[side.id!];
          delete queues[side.id!];
          delete approvalModes[side.id!];
          return { sessions, queues, approvalModes };
        });
      }
      if (get().sideChats[mainId] === side) {
        await get().closeSideChat(mainId);
        await get().openSideChat(mainId);
      }
    },
  }) satisfies Partial<State>;
