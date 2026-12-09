import { create } from "zustand";

import { api } from "@/lib/api";
import { notRun, runCheck, type CheckRun } from "@/lib/checks";
import type { VerifyResult } from "@/lib/types";

export interface Verification {
  results: Record<string, VerifyResult[]>;
  current: Record<string, string>;
  errors: Record<string, string>;
  running: boolean;
}

const EMPTY: Verification = { results: {}, current: {}, errors: {}, running: false };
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
      try {
        if (batch.interrupted) return;
        const revision = await api.comparisonRevision(id);
        if (batch.interrupted) return;
        const results = commands.map(notRun);
        await api.saveCandidateChecks(id, { revision, results });
        update((s) => ({ ...s, results: { ...s.results, [id]: [...results] } }));
        for (const [index, command] of commands.entries()) {
          if (batch.interrupted) break;
          // If the app exits while the command is active, the persisted result is interrupted.
          results[index] = { ...notRun(command), status: "interrupted" };
          await api.saveCandidateChecks(id, { revision, results });
          if (batch.interrupted) break;
          update((s) => ({ ...s, current: { ...s.current, [id]: command } }));
          const job = runCheck(id, command);
          batch.commands.add(job);
          results[index] = await job.done;
          batch.commands.delete(job);
          await api.saveCandidateChecks(id, { revision, results });
          update((s) => ({ ...s, results: { ...s.results, [id]: [...results] } }));
        }
      } catch (problem) {
        update((s) => ({ ...s, errors: { ...s.errors, [id]: String(problem) } }));
      } finally {
        update((s) => {
          const current = { ...s.current };
          delete current[id];
          return { ...s, current };
        });
      }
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
