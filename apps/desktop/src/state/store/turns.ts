// Working with a session's agent: prompts, permissions, model and mode, and shell commands beside it

import { t } from "@/i18n";
import { isStopped, type ApprovalMode, type ShellEvent } from "@/lib/types";
import { api } from "@/lib/api";
import type { GetState, SetState, State } from "./types";
import { addNotice, addShell, beginTurn, endTurn, promptItem, type Transcript, updateShell } from "../transcript";
import { deferredSteering, STREAM_FLUSH_MS } from "./stream";
import { nextMode, rememberEffort, reopenWithChoices } from "./starting";
import { RUNNING } from "./sessions";

export const turnActions = (set: SetState, get: GetState) =>
  ({
    approvalModes: {},
    runShell: async (id, command) => {
      const change = (f: (t: Transcript) => Transcript) =>
        set((s) => {
          const v = s.sessions[id];
          return v ? { sessions: { ...s.sessions, [id]: { ...v, transcript: f(v.transcript) } } } : s;
        });
      // Events can arrive before the run id does
      const early: ShellEvent[] = [];
      let run: number | null = null;
      let bufferedOutput = "";
      let flushTimer: ReturnType<typeof setTimeout> | null = null;
      const flushOutput = (r: number, done?: Extract<ShellEvent, { kind: "exit" }>) => {
        if (flushTimer !== null) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        const chunk = bufferedOutput;
        bufferedOutput = "";
        if (!chunk && !done) return;
        change((t) =>
          updateShell(t, r, (item) => ({
            ...item,
            ...(chunk ? { output: item.output + chunk } : {}),
            ...(done ? { status: "done" as const, code: done.code, truncated: done.truncated } : {}),
          })),
        );
      };
      const apply = (r: number, e: ShellEvent) => {
        if (e.kind === "output") {
          bufferedOutput += e.data;
          if (flushTimer === null) flushTimer = setTimeout(() => flushOutput(r), STREAM_FLUSH_MS);
        } else {
          flushOutput(r, e);
        }
      };
      try {
        run = await api.startShell(id, command, (e) => (run === null ? early.push(e) : apply(run, e)));
      } catch (error) {
        change((t) => addNotice(t, String(error)));
        return;
      }
      const started = run;
      change((t) => addShell(t, started, command));
      for (const e of early) apply(started, e);
    },
    stopShell: (run) => void api.stopShell(run),
    sendShellOn: (id, run) => {
      const v = get().sessions[id];
      const item = v?.transcript.items.find((it) => it.kind === "shell" && it.run === run);
      if (!v || !item || item.kind !== "shell") return;
      const code = item.code === null ? "" : ` (exit ${item.code})`;
      const text = `I ran a command in the session folder${code}:\n\n~~~~\n$ ${item.command}\n${item.output.trimEnd()}\n~~~~`;
      get().submitPrompt(id, text);
    },

    sendPrompt: async (id, text, attachments = []) => {
      const status = get().sessions[id]?.record.status;
      // A stopped session shows the prompt and "Reopening" until it is running again
      const reopening = isStopped(status);
      const previews = attachments.map((a) => a.preview);
      const at = Date.now();
      const showPrompt = () =>
        set((s) => {
          const v = s.sessions[id];
          return v
            ? {
                sessions: {
                  ...s.sessions,
                  [id]: { ...v, startingPrompt: undefined, transcript: beginTurn(v.transcript, text, previews, at), lastError: null },
                },
              }
            : s;
        });
      if (reopening) {
        set((s) => {
          const v = s.sessions[id];
          return v
            ? {
                sessions: {
                  ...s.sessions,
                  [id]: { ...v, startingPrompt: promptItem(text, previews, at), transcript: { ...v.transcript, inTurn: true }, lastError: null },
                },
              }
            : s;
        });
      } else showPrompt();
      try {
        // Reopen a stopped session and restore its selected effort before sending.
        if (reopening) {
          await reopenWithChoices(id);
          showPrompt();
        }
        await api.prompt(
          id,
          text,
          attachments.map((a) => a.wire),
        );
        return null;
      } catch (err) {
        const message = String(err);
        set((s) => {
          const v = s.sessions[id];
          if (!v) return s;
          return {
            sessions: {
              ...s.sessions,
              [id]: {
                ...v,
                startingPrompt: undefined,
                transcript: endTurn(v.startingPrompt ? beginTurn(v.transcript, text, previews, at) : v.transcript, null, null, message),
                lastError: message,
              },
            },
          };
        });
        return message;
      }
    },

    cancel: async (id) => {
      const alreadyDeferred = deferredSteering.has(id);
      deferredSteering.add(id);
      try {
        await api.cancel(id);
      } catch (error) {
        if (!alreadyDeferred) deferredSteering.delete(id);
        throw error;
      }
    },

    cancelSubagent: async (parentId, subagentId) => {
      await api.cancelSubagent(parentId, subagentId);
    },

    respondPermission: async (id, permissionId, optionId) => {
      if (!get().sessions[id]?.permissions.some((permission) => permission.permissionId === permissionId)) return;
      await api.respondPermission(id, permissionId, optionId);
    },

    setCategory: async (id, category, value) => {
      const v = get().sessions[id];
      // If not running, remember it and apply right after the next start (and persist model/effort to SQLite)
      if (v && !RUNNING.includes(v.record.status)) {
        set((s) => {
          const cur = s.sessions[id];
          if (!cur) return s;
          const record = category === "model" ? { ...cur.record, model: value } : category === "thought_level" ? { ...cur.record, effort: value } : cur.record;
          return {
            sessions: {
              ...s.sessions,
              [id]: { ...cur, record, pending: { ...cur.pending, [category]: value } },
            },
          };
        });
        if (category === "thought_level") rememberEffort(v.record, value, true);
        if (category === "model" || category === "thought_level") {
          await api.setByCategory(id, category, value).catch(() => {});
        }
        return;
      }
      try {
        await api.setByCategory(id, category, value);
      } catch (e) {
        // A model id typed in by hand may be one the agent does not run: say so in the transcript
        if (category !== "model") throw e;
        const error = String(e).replace(/^Error: /, "");
        set((s) => {
          const view = s.sessions[id];
          return view
            ? {
                sessions: {
                  ...s.sessions,
                  [id]: { ...view, transcript: addNotice(view.transcript, t("store.modelSwitchFailed", { model: value, error }), "warning") },
                },
              }
            : s;
        });
        return;
      }
      if (category === "thought_level" && v) rememberEffort(v.record, value, true);
    },
    switchMode: async (id) => {
      const next = nextMode(get(), id);
      if (!next) return;
      if (get().sessions[id].record.chat) await get().setApprovalMode(id, next as ApprovalMode);
      else await get().setCategory(id, "mode", next);
    },

    setApprovalMode: async (id, mode) => {
      set((s) => ({ approvalModes: { ...s.approvalModes, [id]: mode } }));
      try {
        await api.setApprovalMode(id, mode);
      } catch {
        const current = await api.getApprovalMode(id).catch(() => "ask" as const);
        set((s) => ({ approvalModes: { ...s.approvalModes, [id]: current } }));
      }
    },

    reopen: reopenWithChoices,
  }) satisfies Partial<State>;
