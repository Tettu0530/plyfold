// Continuing a session's conversation in a new one: handover, fork, rewind, and running it again with another profile

import { t } from "@/i18n";
import { api } from "@/lib/api";
import type { SessionRecord } from "@/lib/types";
import type { GetState, SetState, State } from "./types";
import { loadSession } from "./history";
import { applyStartingChoices, draftModelChoice, sendStartingPrompt } from "./starting";
import { newView } from "./sessions";
import { paneOf } from "../paneTabs";
import { viewWith } from "../viewTabs";
import { swapTab } from "./tabs";
import { forkPoint, rewindPoint } from "../rewind";
import { addNotice } from "../transcript";
import { saveComposerDraft } from "../composerDrafts";
import { COMPARE_MAX } from "../paneIds";

export const forkActions = (set: SetState, get: GetState) =>
  ({
    rerunSession: async (id, profile, model) => {
      if (!get().sessions[id]?.historyLoaded) await loadSession(id);
      const src = get().sessions[id];
      const first = src?.transcript.items.find((it) => it.kind === "user");
      const repo = src?.record.repo_path;
      if (!src || !repo || !src.record.worktree_path || first?.kind !== "user") throw new Error(t("store.rerunUnavailable"));
      try {
        // The session and its rerun share a run group, which is what a comparison pane lists
        const group = src.record.run_group ?? crypto.randomUUID();
        const srcRecord = src.record.run_group ? src.record : await api.setRunGroup(id, group);
        const started = await api.startSession({
          profile,
          repo,
          title: src.record.title,
          worktree: true,
          branch: { base: src.record.base_branch, hint: first.text },
        });
        const rec = await api.setRunGroup(started.id, group);
        const modelError = await applyStartingChoices(rec, model ? { model } : {});
        set((s) => {
          const sessions = { ...s.sessions };
          sessions[id] = { ...sessions[id], record: srcRecord };
          sessions[rec.id] = sessions[rec.id] ? { ...sessions[rec.id], record: rec } : { ...newView(rec), historyLoaded: true };
          return { sessions };
        });
        get().openCompare(rec.run_group ?? group, id);
        await sendStartingPrompt(rec.id, first.text, [], modelError);
      } catch (e) {
        throw new Error(t("store.rerunFailed", { error: String(e) }), { cause: e });
      }
    },

    handOver: async (id, profile) => {
      const rec = await api.handOver(id, profile);
      // The new session takes the old one's pane
      const slot = paneOf(get(), id);
      if (slot !== undefined || viewWith(get().viewTabs, id)) set((s) => ({ ...swapTab(s, id, rec.id) }));
      else await get().openInPane(rec.id, undefined, `session:${id}`);
    },

    forkSession: async (id, newWorktree) => {
      const rec = await api.forkSession(id, newWorktree);
      // SessionCreated marks history as loaded, but the copied conversation is only in the log
      set((s) => {
        const cur = s.sessions[rec.id] ?? newView(rec);
        return { sessions: { ...s.sessions, [rec.id]: { ...cur, record: rec, historyLoaded: false } } };
      });
      await get().openInPane(rec.id, undefined, `session:${id}`);
    },

    rewindSession: async (id, itemIndex, files, attachments = []) => {
      const view = get().sessions[id];
      const point = view ? rewindPoint(view.transcript.items, itemIndex) : null;
      if (!view || !point) return;
      let rec: SessionRecord;
      try {
        rec = await api.rewindSession(id, point.turns, point.tree, files);
      } catch (e) {
        set((s) => {
          const v = s.sessions[id];
          return v
            ? { sessions: { ...s.sessions, [id]: { ...v, transcript: addNotice(v.transcript, t("store.rewindFailed", { error: String(e) }), "error") } } }
            : {};
        });
        return;
      }
      // The message goes back in the new session's input, to be edited and sent again
      saveComposerDraft(rec.id, { text: point.text, attachments });
      set((s) => {
        const cur = s.sessions[rec.id] ?? newView(rec);
        return { sessions: { ...s.sessions, [rec.id]: { ...cur, record: rec, historyLoaded: false } } };
      });
      await get().openInPane(rec.id, undefined, `session:${id}`);
    },

    forkAtReply: async (id, itemIndex, profiles, prompt) => {
      const view = get().sessions[id];
      const point = view ? forkPoint(view.transcript.items, itemIndex) : null;
      if (!view || !point) return;
      const picks = [...new Set(profiles.length ? profiles : [view.record.profile])].slice(0, COMPARE_MAX);
      const comparing = picks.length > 1;
      // Runs side by side need something to run
      if (comparing && !prompt.trim()) return;
      const noteOnSource = (text: string) =>
        set((s) => {
          const v = s.sessions[id];
          return v ? { sessions: { ...s.sessions, [id]: { ...v, transcript: addNotice(v.transcript, text, "error") } } } : {};
        });
      // One after another: each adds a worktree to the same repository
      const started: SessionRecord[] = [];
      let failure: unknown = null;
      const group = comparing ? crypto.randomUUID() : null;
      for (const profile of picks) {
        try {
          const forked = await api.forkSessionAt(id, point.turns, point.tree, profile === view.record.profile ? null : profile);
          started.push(group ? await api.setRunGroup(forked.id, group) : forked);
        } catch (e) {
          failure ??= e;
        }
      }
      if (started.length === 0) {
        noteOnSource(t("store.forkFailed", { error: String(failure) }));
        return;
      }
      if (failure) noteOnSource(t("store.compareStartFailed", { error: String(failure) }));
      set((s) => {
        const sessions = { ...s.sessions };
        for (const rec of started) sessions[rec.id] = { ...(sessions[rec.id] ?? { ...newView(rec), historyLoaded: true }), record: rec };
        return { sessions };
      });
      if (group) get().openCompare(started[0].run_group ?? group, id);
      else await get().openInPane(started[0].id, undefined, `session:${id}`);
      const { infoCache, settings } = get();
      await Promise.all(
        started.map(async (rec) => {
          // Another profile starts on its own model and the mode from Settings; the same one keeps the session's
          const own = rec.profile === view.record.profile;
          const choiceError = own
            ? null
            : await applyStartingChoices(rec, draftModelChoice(infoCache[rec.profile], {}), settings.default_mode, infoCache[rec.profile]);
          await sendStartingPrompt(rec.id, prompt, [], choiceError);
        }),
      );
    },
  }) satisfies Partial<State>;
