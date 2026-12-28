// Ultra Workflows as the sidebar lists them. Whole records are read per session and dropped again; these stay

import { api } from "@/lib/api";
import { computerOf } from "@/lib/computerMark";
import type { UltraRun, WorkflowRecord } from "@/lib/types";
import type { GetState, SetState, State } from "./types";

type Runs = Record<string, UltraRun>;

function runOf(w: WorkflowRecord, own: boolean): UltraRun {
  const tasks = w.ultra?.tasks ?? [];
  return {
    id: w.id,
    session_id: w.session_id,
    title: w.title,
    status: w.status,
    asks: !!w.question,
    created_at: w.created_at,
    finished_at: w.finished_at,
    done: tasks.filter((x) => x.status === "done" || x.status === "skipped").length,
    total: tasks.length,
    own,
  };
}

/** The list with this record in it, the same object when its row would not change. `own`: when it is not listed yet */
export function withRun(runs: Runs, w: WorkflowRecord, own?: boolean): Runs {
  const before = runs[w.id];
  if (!w.ultra || (!before && own === undefined)) return runs;
  const next = runOf(w, own ?? before.own);
  if (before && (Object.keys(next) as (keyof UltraRun)[]).every((k) => next[k] === before[k])) return runs;
  return { ...runs, [w.id]: next };
}

const NONE: UltraRun[] = [];
const index = new WeakMap<Runs, Map<string, UltraRun[]>>();
/** The Ultra Workflows a session asked for, latest first */
export function ultraRunsOf(runs: Runs, sessionId: string): UltraRun[] {
  let bySession = index.get(runs);
  if (!bySession) {
    bySession = new Map();
    for (const run of Object.values(runs).sort((a, b) => b.created_at - a.created_at)) {
      const list = bySession.get(run.session_id);
      if (list) list.push(run);
      else bySession.set(run.session_id, [run]);
    }
    index.set(runs, bySession);
  }
  return bySession.get(sessionId) ?? NONE;
}

/** Whether a session is there for its Ultra Workflow, which is listed in its place */
export const standsForUltra = (runs: Runs, sessionId: string) => ultraRunsOf(runs, sessionId).some((r) => r.own);

/** What to open for a session that stands for an Ultra Workflow: null while the session itself needs a look */
export function ultraInstead(s: Pick<State, "ultraRuns" | "records" | "pending">, sessionId: string): UltraRun | null {
  if (!standsForUltra(s.ultraRuns, sessionId)) return null;
  const status = s.records[sessionId]?.status;
  const pending = s.pending[sessionId];
  if (status === "awaiting_permission" || status === "error" || pending?.permissions.length || pending?.forms.length) return null;
  return ultraRunsOf(s.ultraRuns, sessionId)[0];
}

export const ultraRunActions = (set: SetState, get: GetState) =>
  ({
    ultraRuns: {},

    loadUltraRuns: async (pc = null) => {
      // A linked computer with an older version does not know the question: its sessions are listed as sessions
      const list = await (pc ? api.ultraRunsOn(pc) : api.ultraRuns()).catch(() => []);
      set((s) => {
        const others = Object.entries(s.ultraRuns).filter(([id]) => computerOf(id) !== pc);
        return { ultraRuns: Object.fromEntries([...others, ...list.map((r) => [r.id, r] as const)]) };
      });
    },

    renameUltra: async (run, title) => {
      await api.renameWorkflow(run.id, title);
      // The session that stands for it is found by the same name in the trash and in search
      if (run.own) await get().renameSession(run.session_id, title);
    },
  }) satisfies Partial<State>;
