// Slots for verification commands, shared by every comparison: at most `limit` commands run at once across all
// candidates. A serial run takes every slot, so nothing else runs beside it and its timings can be compared.

interface Waiter {
  weight: number;
  grant: () => void;
}

let limit = 2;
let used = 0;
const queue: Waiter[] = [];

function pump(): void {
  // First come, first served: a waiting serial run is not overtaken by smaller requests behind it
  while (queue.length > 0) {
    const head = queue[0];
    const weight = Math.min(head.weight, limit);
    if (used > 0 && used + weight > limit) return;
    queue.shift();
    used += weight;
    head.weight = weight;
    head.grant();
  }
}

/** Change how many commands may run at once (from settings); waiting requests start if room opens */
export function setCheckLimit(next: number): void {
  limit = Math.max(1, Math.floor(next));
  pump();
}

export interface CheckSlot {
  /** Resolves true once the slot is held, or false if it was cancelled while waiting */
  ready: Promise<boolean>;
  /** Give the slot back (or stop waiting for it). Safe to call more than once */
  release: () => void;
}

/** Wait for room to run a command. `exclusive` waits until nothing else runs, and keeps others out meanwhile */
export function acquireCheckSlot(exclusive = false): CheckSlot {
  let state: "waiting" | "held" | "done" = "waiting";
  let settle: (held: boolean) => void = () => {};
  const ready = new Promise<boolean>((resolve) => (settle = resolve));
  const waiter: Waiter = {
    weight: exclusive ? Number.MAX_SAFE_INTEGER : 1,
    grant: () => {
      state = "held";
      settle(true);
    },
  };
  queue.push(waiter);
  pump();
  const release = () => {
    if (state === "held") {
      used -= waiter.weight;
      state = "done";
      pump();
    } else if (state === "waiting") {
      queue.splice(queue.indexOf(waiter), 1);
      state = "done";
      settle(false);
      pump();
    }
  };
  return { ready, release };
}

/** For tests: forget every slot and waiter */
export function resetCheckSlots(): void {
  used = 0;
  queue.length = 0;
  limit = 2;
}
