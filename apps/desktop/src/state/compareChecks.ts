import { create } from "zustand";

import { api } from "@/lib/api";
import { acquireCheckSlot, type CheckSlot } from "@/lib/checkSlots";
import { notRun, queued, runCheck, settled, type CheckRun } from "@/lib/checks";
import type { VerifyResult } from "@/lib/types";

export interface Verification {
  results: Record<string, VerifyResult[]>;
  current: Record<string, string>;
  errors: Record<string, string>;
  running: boolean;
  /** Whether this run goes one command at a time with nothing else beside it, for timings that compare */
  serial: boolean;
}

const EMPTY: Verification = { results: {}, current: {}, errors: {}, running: false, serial: false };
/** Check runs by comparison (run_group); the inbox reads failed ones from here */
export const useVerifications = create<Record<string, Verification>>(() => ({}));

export const useVerification = (group: string) => useVerifications((s) => s[group] ?? EMPTY);

const activeBatches = new Map<string, { commands: Set<CheckRun>; slots: Set<CheckSlot>; interrupted: boolean }>();

/**
 * Keep work and results attached to the comparison when switching tabs. Candidates run side by side, each running
 * its commands in order, and every command waits for one of the slots shared across comparisons. A serial run
 * takes them all, one command at a time, so its durations are not skewed by other work.
 */
export function verifyComparison(group: string, sessions: string[], commands: string[], serial = false): void {
  if (!sessions.length || !commands.length || activeBatches.has(group)) return;
  const batch = { commands: new Set<CheckRun>(), slots: new Set<CheckSlot>(), interrupted: false };
  const update = (change: (state: Verification) => Verification) => useVerifications.setState((s) => ({ [group]: change(s[group] ?? EMPTY) }));
  activeBatches.set(group, batch);
  update(() => ({ ...EMPTY, running: true, serial }));

  void Promise.all(
    sessions.map(async (id) => {
      let revision: string | null = null;
      const results = commands.map(queued);
      try {
        if (batch.interrupted) return;
        revision = await api.comparisonRevision(id);
        if (batch.interrupted) return;
        await api.saveCandidateChecks(id, { revision, results });
        update((s) => ({ ...s, results: { ...s.results, [id]: [...results] } }));
        for (const [index, command] of commands.entries()) {
          if (batch.interrupted) break;
          const slot = acquireCheckSlot(serial);
          batch.slots.add(slot);
          try {
            if (!(await slot.ready) || batch.interrupted) break;
            // If the app exits while the command is active, the persisted result is interrupted.
            results[index] = { ...notRun(command), status: "interrupted" };
            try {
              await api.saveCandidateChecks(id, { revision, results });
            } catch (problem) {
              results[index] = queued(command);
              throw problem;
            }
            // Stopped before the command started: it never ran, so it is canceled (below), not interrupted
            if (batch.interrupted) {
              results[index] = queued(command);
              break;
            }
            update((s) => ({ ...s, current: { ...s.current, [id]: command } }));
            const job = runCheck(id, command);
            batch.commands.add(job);
            results[index] = await job.done;
            batch.commands.delete(job);
            // A plugin may read the outcome into counts and failures; a report that fails leaves the result as it is
            const done = results[index];
            if (done.status === "passed" || done.status === "failed") {
              const report = await api.checkReport(id, command, done.exit_code, done.output).catch(() => null);
              if (report) results[index] = { ...done, report };
            }
          } finally {
            slot.release();
            batch.slots.delete(slot);
          }
          await api.saveCandidateChecks(id, { revision, results });
          update((s) => ({ ...s, results: { ...s.results, [id]: [...results] } }));
        }
      } catch (problem) {
        update((s) => ({ ...s, errors: { ...s.errors, [id]: String(problem) } }));
      } finally {
        // Commands that never got to start are canceled, not left waiting
        if (revision !== null && results.some((r) => r.status === "queued")) {
          const final = settled(results);
          await api.saveCandidateChecks(id, { revision, results: final }).catch(() => {});
          update((s) => ({ ...s, results: { ...s.results, [id]: final } }));
        }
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
  // Slots still waited for are given up now; a running command keeps its slot until its process has ended
  for (const slot of batch.slots) if (slot.waiting()) slot.release();
  for (const job of batch.commands) job.stop();
}
