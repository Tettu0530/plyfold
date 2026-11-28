import { describe, expect, it } from "vitest";

import { usagePeriodStart } from "./profileUsage";

describe("usagePeriodStart", () => {
  it("uses the local calendar even when the week crosses a month boundary", () => {
    const now = new Date(2026, 10, 1, 16, 30);
    expect(usagePeriodStart("today", now)).toBe(new Date(2026, 10, 1).getTime());
    expect(usagePeriodStart("week", now)).toBe(new Date(2026, 9, 26).getTime());
    expect(usagePeriodStart("month", new Date(2026, 10, 28, 16, 30))).toBe(new Date(2026, 10, 1).getTime());
    expect(now.getHours()).toBe(16);
  });

  it("starts a new week on Monday in local time, including after a clock change", () => {
    expect(usagePeriodStart("week", new Date(2026, 2, 9, 14))).toBe(new Date(2026, 2, 9).getTime());
    expect(usagePeriodStart("week", new Date(2026, 2, 8, 14))).toBe(new Date(2026, 2, 2).getTime());
  });
});
