import { create } from "zustand";

import { notRun, runCheck, type CheckRun } from "@/lib/checks";
import type { VerifyResult } from "@/lib/types";

export interface Verification {
  results: Record<string, VerifyResult[]>;
  current: Record<string, string>;
  running: boolean;
}

const EMPTY: Verification = { results: {}, current: {}, running: false };
const useVerifications = create<Record<string, Verification>>(() => ({}));

export const useVerification = (group: string) => useVerifications((s) => s[group] ?? EMPTY);

const activeBatches = new Map<string, { commands: Set<CheckRun>; interrupted: boolean }>();

/** Keep work and results attached to the comparison when switching tabs. */
export function verifyComparison(group: string, sessions: string[], commands: string[]): void {
  if (!sessions.length || !commands.length || activeBatches.has(group)) return;
  const batch = { commands: new Set<CheckRun>(), interrupted: false };
  const update = (change: (state: Verification) => Verification) => useVerifications.setState((s) => ({ [group]: change(s[group] ?? EMPTY) }));
  activeBatches.set(group, batch);
  update(() => ({ ...EMPTY, running: true }));

  // Candidates run side by side. Each candidate runs its commands in order.
  void Promise.all(
    sessions.map(async (id) => {
      for (const command of commands) {
        let result = notRun(command);
        if (!batch.interrupted) {
          update((s) => ({ ...s, current: { ...s.current, [id]: command } }));
          const job = runCheck(id, command);
          batch.commands.add(job);
          result = await job.done;
          batch.commands.delete(job);
        }
        update((s) => ({ ...s, results: { ...s.results, [id]: [...(s.results[id] ?? []), result] } }));
      }
      update((s) => {
        const current = { ...s.current };
        delete current[id];
        return { ...s, current };
      });
    }),
  ).finally(() => {
    activeBatches.delete(group);
    update((s) => ({ ...s, running: false }));
  });
}

export function stopVerification(group: string): void {
  const batch = activeBatches.get(group);
  if (!batch) return;
  batch.interrupted = true;
  for (const job of batch.commands) job.stop();
}

export function invalidateVerification(group: string, id: string): void {
  useVerifications.setState((all) => {
    const state = all[group];
    if (!state?.results[id]) return all;
    const results = { ...state.results };
    delete results[id];
    return { [group]: { ...state, results } };
  });
}
