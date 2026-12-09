import { describe, expect, it } from "vitest";

import { buildOffsets, computeVirtualWindow } from "./virtual";

describe("computeVirtualWindow", () => {
  it("renders all items without spacers when count is at or below threshold", () => {
    const win = computeVirtualWindow({ count: 50, scrollTop: 300, viewportHeight: 400, itemHeight: 20, threshold: 80 });
    expect(win).toEqual({ start: 0, end: 50, topSpacer: 0, bottomSpacer: 0, totalHeight: 1000 });
  });

  it("windows uniform-height lists with overscan and exact spacer totals", () => {
    const win = computeVirtualWindow({
      count: 5000,
      scrollTop: 2000,
      viewportHeight: 400,
      itemHeight: 20,
      overscan: 10,
      threshold: 80,
    });
    // scrollTop 2000 / 20 = index 100, viewport 400 / 20 = 20 items -> [90, 130)
    expect(win.start).toBe(90);
    expect(win.end).toBe(130);
    expect(win.topSpacer).toBe(90 * 20);
    expect(win.bottomSpacer).toBe((5000 - 130) * 20);
    expect(win.topSpacer + (win.end - win.start) * 20 + win.bottomSpacer).toBe(win.totalHeight);
  });

  it("windows variable-height lists using prefix sums and binary search", () => {
    const heights = Array.from({ length: 200 }, (_, i) => (i % 5 === 0 ? 64 : 48));
    const offsets = buildOffsets(heights);
    const targetTop = offsets[100] + 10;
    const win = computeVirtualWindow({
      count: heights.length,
      scrollTop: targetTop,
      viewportHeight: 300,
      offsets,
      overscan: 5,
      threshold: 80,
    });
    expect(win.start).toBe(95);
    expect(win.end).toBeGreaterThan(105);
    expect(win.end).toBeLessThan(120);
    expect(win.topSpacer).toBe(offsets[win.start]);
    expect(win.bottomSpacer).toBe(offsets[heights.length] - offsets[win.end]);
    expect(win.topSpacer + (offsets[win.end] - offsets[win.start]) + win.bottomSpacer).toBe(win.totalHeight);
  });

  it("clamps cleanly at the top and bottom of the scroll range", () => {
    const topWin = computeVirtualWindow({ count: 1000, scrollTop: 0, viewportHeight: 200, itemHeight: 20, overscan: 15, threshold: 80 });
    expect(topWin.start).toBe(0);
    expect(topWin.topSpacer).toBe(0);
    expect(topWin.end).toBe(25);

    const botWin = computeVirtualWindow({ count: 1000, scrollTop: 999999, viewportHeight: 200, itemHeight: 20, overscan: 15, threshold: 80 });
    expect(botWin.end).toBe(1000);
    expect(botWin.bottomSpacer).toBe(0);
    expect(botWin.start).toBe(984);
  });
});
