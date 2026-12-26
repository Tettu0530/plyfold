// Messages waiting for a turn to end, and messages to other sessions

import { t } from "@/i18n";
import { api } from "@/lib/api";
import type { GetState, Queued, SetState, State } from "./types";
import { isListed } from "./sessions";
import { handoffPrompts } from "./starting";
import { atToolBoundary, deferredSteering, deliverSteer, hasForegroundTools, needsOwnTurn, scheduleSteering, steeringRequests } from "./stream";

let queueSeq = 0;

export const queueActions = (set: SetState, get: GetState) =>
  ({
    sendToSession: (from, to, text, attachments) => get().sendTo(from, [{ id: to, address: "" }], text, attachments, text),
    sendTo: async (from, recipients, text, attachments, body) => {
      const source = get().sessions[from];
      if (!source || !isListed(source)) return t("composer.sessionRecipientUnavailable");
      let prompts: string[];
      try {
        prompts = await handoffPrompts(from, recipients, text, body);
      } catch (error) {
        return String(error);
      }
      for (const prompt of prompts) {
        const current = get();
        const session = current.sessions[from];
        if (!session) return t("composer.sessionRecipientUnavailable");
        if (session.transcript.inTurn || steeringRequests.has(from)) {
          current.enqueue(from, prompt, attachments, true);
          if (!session.transcript.inTurn) current.sendQueued(from);
          continue;
        }
        const error = await current.sendPrompt(from, prompt, attachments);
        if (error) return error;
      }
      return null;
    },
    queues: {},
    enqueue: (id, text, attachments, ownTurn) => {
      const item = { key: `q${++queueSeq}`, text, attachments, ...(ownTurn && { ownTurn }) };
      set((s) => ({ queues: { ...s.queues, [id]: [...(s.queues[id] ?? []), item] } }));
      if (!ownTurn) scheduleSteering(id);
    },
    submitPrompt: (id, text, attachments = []) => {
      const session = get().sessions[id];
      if (!session) return;
      if (session.transcript.inTurn || steeringRequests.has(id)) {
        get().enqueue(id, text, attachments);
        if (!session.transcript.inTurn) get().sendQueued(id);
      } else void get().sendPrompt(id, text, attachments);
    },
    unqueue: (id, key) => {
      set((s) => ({ queues: { ...s.queues, [id]: (s.queues[id] ?? []).filter((q) => q.key !== key) } }));
      scheduleSteering(id);
    },
    editQueued: (id, key, editing) => {
      set((s) => ({ queues: { ...s.queues, [id]: (s.queues[id] ?? []).map((q) => (q.key === key ? { ...q, editing } : q)) } }));
      if (editing) return;
      if (get().sessions[id]?.transcript.inTurn) scheduleSteering(id);
      else get().sendQueued(id);
    },
    saveQueued: async (id, key, text, now) => {
      let prompts: string[] | null = null;
      if (now?.recipients.length) {
        try {
          prompts = await handoffPrompts(id, now.recipients, text);
        } catch (error) {
          return String(error);
        }
      }
      const saved = (q: Queued): Queued[] => {
        const item: Queued = { ...q, text, editing: false, ...(now && { attachments: now.attachments, ownTurn: !!prompts }) };
        // Addressed to several sessions, it becomes a message for each, in the same place
        return prompts ? prompts.map((prompt, i) => ({ ...item, text: prompt, key: i === 0 ? key : `q${++queueSeq}` })) : [item];
      };
      set((s) => ({ queues: { ...s.queues, [id]: (s.queues[id] ?? []).flatMap((q) => (q.key === key ? saved(q) : [q])) } }));
      if (get().sessions[id]?.transcript.inTurn) scheduleSteering(id);
      else get().sendQueued(id);
      return null;
    },
    sendQueued: (id, duringTurn = false) => {
      const s = get();
      const queue = s.queues[id] ?? [];
      const [first] = queue;
      const session = s.sessions[id];
      if (!session || session.transcript.inTurn !== duringTurn) return;
      const steering = steeringRequests.get(id);
      if (steering) {
        if (!duringTurn) steering.sendAfterTurn = true;
        return;
      }
      if (!first || first.editing || first.deliveryUncertain) return;
      if (duringTurn) {
        if (needsOwnTurn(first) || deferredSteering.has(id) || s.settings.steer_while_working === false || !session.info?.supports_steering) return;
        if (session.permissions.length || session.forms.length || hasForegroundTools(session.transcript) || !atToolBoundary(session.transcript)) return;
      }

      const boundary = needsOwnTurn(first) ? 1 : queue.findIndex((item, index) => index > 0 && (item.editing || item.deliveryUncertain || needsOwnTurn(item)));
      const batch = queue.slice(0, boundary === -1 ? queue.length : boundary);
      const rest = queue.slice(batch.length);
      const text = batch
        .map((item) => item.text)
        .filter(Boolean)
        .join("\n\n");
      const attachments = batch.flatMap((item) => item.attachments);
      set({ queues: { ...s.queues, [id]: rest } });
      if (duringTurn) {
        void deliverSteer(id, batch, text, attachments);
        return;
      }
      void get()
        .sendPrompt(id, text, attachments)
        .then((error) => {
          if (!error) return;
          const retry = first.now ? [{ ...first, now: false }] : batch;
          set((s) => (s.sessions[id] ? { queues: { ...s.queues, [id]: [...retry, ...(s.queues[id] ?? [])] } } : s));
        });
    },

    sendMailNow: (id, mail) => api.sendMailNow(id, mail),
    dropMail: (id, mail) => api.dropMail(id, mail),

    sendQueuedNow: async (id, key) => {
      const queue = get().queues[id] ?? [];
      const picked = queue.find((q) => q.key === key);
      if (!picked) return;
      const busy = !!get().sessions[id]?.transcript.inTurn;
      set({ queues: { ...get().queues, [id]: [{ ...picked, editing: false, deliveryUncertain: false, now: true }, ...queue.filter((q) => q.key !== key)] } });
      if (!busy) return get().sendQueued(id);
      try {
        await api.cancel(id);
      } catch {
        // It stays first in the queue and goes out when the turn ends
        set((s) => ({ queues: { ...s.queues, [id]: (s.queues[id] ?? []).map((q) => (q.key === key ? { ...q, now: false } : q)) } }));
      }
    },
  }) satisfies Partial<State>;
