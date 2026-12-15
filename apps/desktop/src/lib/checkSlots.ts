// Slots for verification commands, shared by every comparison: at most `limit` commands run at once across all
// candidates. A serial run takes every slot, so nothing else runs beside it and its timings can be compared.

interface Waiter {
  exclusive: boolean;
  weight: number;
  grant: () => void;
}

let limit = 2;
let used = 0;
/** A serial run holds the slots: nothing else starts beside it, even if the limit is raised meanwhile */
let exclusiveHeld = false;
const queue: Waiter[] = [];

function pump(): void {
  // First come, first served: a waiting serial run is not overtaken by smaller requests behind it
  while (queue.length > 0) {
    const head = queue[0];
    if (exclusiveHeld) return;
    if (head.exclusive ? used > 0 : used + 1 > limit) return;
    queue.shift();
    used += head.weight;
    if (head.exclusive) exclusiveHeld = true;
    head.grant();
  }
}

/** Change how many commands may run at once (from settings); waiting requests start if room opens */
export function setCheckLimit(next: number): void {
  limit = Math.max(1, Math.floor(next));
  pump();
}

export interface CheckSlot {
  /** Whether the slot is still being waited for (not yet granted, not given up) */
  waiting: () => boolean;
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
    exclusive,
    weight: 1,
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
      if (waiter.exclusive) exclusiveHeld = false;
      state = "done";
      pump();
    } else if (state === "waiting") {
      queue.splice(queue.indexOf(waiter), 1);
      state = "done";
      settle(false);
      pump();
    }
  };
  return { ready, release, waiting: () => state === "waiting" };
}

/** For tests: forget every slot and waiter */
export function resetCheckSlots(): void {
  used = 0;
  exclusiveHeld = false;
  queue.length = 0;
  limit = 2;
}
