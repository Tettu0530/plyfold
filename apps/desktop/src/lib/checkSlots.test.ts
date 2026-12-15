import { beforeEach, describe, expect, it } from "vitest";

import { acquireCheckSlot, resetCheckSlots, setCheckLimit } from "./checkSlots";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("check slots", () => {
  beforeEach(() => resetCheckSlots());

  it("runs at most the limit at once and starts the next when one ends", async () => {
    setCheckLimit(2);
    const slots = [acquireCheckSlot(), acquireCheckSlot(), acquireCheckSlot()];
    const held = [false, false, false];
    slots.forEach((slot, i) => void slot.ready.then((ok) => (held[i] = ok)));
    await flush();
    expect(held).toEqual([true, true, false]);
    slots[0].release();
    await flush();
    expect(held[2]).toBe(true);
  });

  it("gives a serial run every slot, and makes later requests wait behind it", async () => {
    setCheckLimit(3);
    const first = acquireCheckSlot();
    const serial = acquireCheckSlot(true);
    const after = acquireCheckSlot();
    const held: string[] = [];
    void serial.ready.then(() => held.push("serial"));
    void after.ready.then(() => held.push("after"));
    await flush();
    expect(held).toEqual([]);
    first.release();
    await flush();
    expect(held).toEqual(["serial"]);
    serial.release();
    await flush();
    expect(held).toEqual(["serial", "after"]);
  });

  it("lets a waiting request be cancelled", async () => {
    setCheckLimit(1);
    const first = acquireCheckSlot();
    const waiting = acquireCheckSlot();
    const third = acquireCheckSlot();
    waiting.release();
    expect(await waiting.ready).toBe(false);
    first.release();
    expect(await third.ready).toBe(true);
  });
});
