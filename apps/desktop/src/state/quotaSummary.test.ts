import { describe, expect, it } from "vitest";

import type { QuotaReport, QuotaWindow } from "@/lib/types";
import { DEFAULT_QUOTA_SUMMARY_COUNT, fiveHourQuotaSummary, paneQuotaProfiles } from "./quotaSummary";

const limit = (minutes: number | null, used_percent: number, name: string | null = null): QuotaWindow => ({ minutes, used_percent, name, resets_at: null });
const ready = (...windows: QuotaWindow[]): QuotaReport => ({ status: "ready", plan: null, windows });

describe("quota summary", () => {
  it("prioritizes the selected tab and deduplicates profiles in the focused pane", () => {
    const layout = { panes: ["shell", "elsewhere"], paneTabs: { 0: ["codex", "shell", "claude", "codex-again"] }, focusedPane: 0 };
    const profiles: Record<string, string> = { codex: "work", "codex-again": "work", claude: "personal", elsewhere: "other" };
    const profileOf = (id: string) => profiles[id];

    expect(paneQuotaProfiles(layout, profileOf)).toEqual(["work", "personal"]);
    expect(paneQuotaProfiles({ ...layout, panes: ["claude", "elsewhere"] }, profileOf)).toEqual(["personal", "work"]);
    expect(paneQuotaProfiles({ ...layout, focusedPane: 1 }, profileOf)).toEqual(["other"]);
  });

  it("fills the configured number with available 5-hour balances in profile order", () => {
    const profiles = ["unavailable", "weekly", "work", "personal", "third"].map((name) => ({ name }));
    const reports = {
      unavailable: { ...ready(limit(300, 99)), status: "unavailable" } satisfies QuotaReport,
      weekly: ready(limit(10080, 96), limit(null, 84)),
      work: ready(limit(300, 75), limit(300, 90, "Review")),
      personal: ready(limit(300, 50, "Pro"), limit(300, 60, "Flash")),
      third: ready(limit(300, 100)),
    };

    expect(fiveHourQuotaSummary(profiles, reports, DEFAULT_QUOTA_SUMMARY_COUNT)).toEqual([
      { profile: { name: "work" }, window: null, remaining: 25 },
      { profile: { name: "personal" }, window: "Flash", remaining: 40 },
    ]);
    expect(fiveHourQuotaSummary(profiles, reports, 1)).toHaveLength(1);
    expect(fiveHourQuotaSummary(profiles, reports, 3).map(({ remaining }) => remaining)).toEqual([25, 40, 0]);
  });
});
