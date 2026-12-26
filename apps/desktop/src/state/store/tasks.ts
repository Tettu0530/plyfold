// The task queue: prompts that start as sessions while fewer than max_parallel are busy

import type { QueuedTask } from "@/lib/types";
import { t } from "@/i18n";
import { api } from "@/lib/api";
import { storeApi } from "./access";
import { BUSY, newView } from "./sessions";
import { applyStartingChoices } from "./starting";
import type { GetState, SetState, State } from "./types";

/** One pump at a time; tasks being started count as busy until their session reports a state */
let pumping = false;
let starting = 0;

/** Take a task off the queue and start it as a session (in the sidebar; no pane is taken) */
async function runTask(queued: QueuedTask) {
  const task = { ...queued, error: null };
  const store = storeApi.getState();
  const tasks = store.tasks.filter((t) => t.id !== task.id);
  storeApi.setState({ tasks });
  await api.saveTasks(tasks).catch(() => {});
  starting += 1;
  try {
    const rec = await api.startSession({
      profile: task.profile,
      repo: task.repo,
      title: task.title || t("store.newSessionTitle"),
      worktree: task.worktree,
      branch: { hint: task.prompt },
    });
    storeApi.setState((s) => ({
      sessions: { ...s.sessions, [rec.id]: s.sessions[rec.id] ? { ...s.sessions[rec.id], record: rec } : { ...newView(rec), historyLoaded: true } },
    }));
    await applyStartingChoices(rec);
    const error = await storeApi.getState().sendPrompt(rec.id, task.prompt);
    if (error) throw Error(error);
  } catch (e) {
    // Back at the head of the queue with the reason, waiting to be started again by hand
    const back = [{ ...task, error: String(e).slice(0, 500) }, ...storeApi.getState().tasks];
    storeApi.setState({ tasks: back });
    await api.saveTasks(back).catch(() => {});
  } finally {
    starting -= 1;
  }
}

export const taskActions = (set: SetState, get: GetState) =>
  ({
    tasks: [],

    queueTask: async (draftId, prompt) => {
      const d = get().drafts[draftId];
      if (!d?.profile || d.chat || !prompt.trim()) return;
      const task: QueuedTask = {
        id: crypto.randomUUID(),
        profile: d.profile,
        repo: d.repo,
        worktree: d.worktree,
        prompt,
        title: prompt.trim().split("\n")[0].slice(0, 40),
        created_at: Date.now(),
      };
      const tasks = [...get().tasks, task];
      await api.saveTasks(tasks);
      set({ tasks });
      void get().pumpTasks();
    },

    cancelTask: async (id) => {
      const tasks = get().tasks.filter((t) => t.id !== id);
      await api.saveTasks(tasks);
      set({ tasks });
    },

    startTaskNow: async (id) => {
      const task = get().tasks.find((t) => t.id === id);
      if (task) await runTask(task);
    },

    pumpTasks: async () => {
      if (pumping) return;
      pumping = true;
      try {
        for (;;) {
          const s = get();
          const limit = s.settings.max_parallel ?? 2;
          const busy = Object.values(s.sessions).filter((v) => !v.record.side_of && BUSY.includes(v.record.status)).length;
          const next = s.tasks.find((t) => !t.error);
          if (!next || busy + starting >= limit) break;
          await runTask(next);
        }
      } finally {
        pumping = false;
      }
    },
  }) satisfies Partial<State>;
