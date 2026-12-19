import { describe, expect, it } from "vitest";
import { elapsedShare } from "./QuotaSection";

const w = (minutes: number | null, resets_at: number | null) => ({ minutes, resets_at, used_percent: 10, name: null });

describe("elapsedShare", () => {
  it("is the share of the window that has passed", () => {
    const now = 1_000_000_000;
    // Five hours, resetting in four hours: one fifth has passed
    expect(elapsedShare(w(300, now + 4 * 3_600_000), now)).toBeCloseTo(0.2);
    // A week, resetting in three days
    expect(elapsedShare(w(10080, now + 3 * 86_400_000), now)).toBeCloseTo(4 / 7);
  });
  it("stays within the bar and needs both the length and the reset time", () => {
    const now = 1_000_000_000;
    expect(elapsedShare(w(300, now - 1000), now)).toBe(1);
    expect(elapsedShare(w(300, now + 10 * 3_600_000), now)).toBe(0);
    expect(elapsedShare(w(null, now), now)).toBeNull();
    expect(elapsedShare(w(300, null), now)).toBeNull();
  });
});
