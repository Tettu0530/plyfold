import { describe, expect, it } from "vitest";

import type { QuotaReport, QuotaWindow } from "@/lib/types";
import { DEFAULT_QUOTA_SUMMARY_COUNT, fiveHourQuotaSummary, QUOTA_SUMMARY_COUNTS, sortQuotaProfiles } from "./quotaSummary";

const limit = (minutes: number | null, used_percent: number, name: string | null = null): QuotaWindow => ({ minutes, used_percent, name, resets_at: null });
const ready = (...windows: QuotaWindow[]): QuotaReport => ({ status: "ready", plan: null, windows });

describe("quota summary", () => {
  it("sorts profiles by agent display name ascending, then profile label ascending", () => {
    const names: Record<string, string> = {
      claude: "Claude Code",
      codex: "Codex",
      "antigravity-acp": "Google Antigravity",
      opencode: "OpenCode",
    };
    const profiles = [
      { name: "opencode", agent: "opencode", label: "" },
      { name: "antigravity-acp", agent: "antigravity-acp", label: "" },
      { name: "codex-work", agent: "codex", label: "Work" },
      { name: "claude", agent: "claude", label: "" },
      { name: "codex-personal", agent: "codex", label: "Personal" },
    ];
    const sorted = sortQuotaProfiles(
      profiles,
      (agent) => names[agent] ?? agent,
      (p) => (p.name === p.agent ? (names[p.agent] ?? p.agent) : p.label || p.name),
    );
    expect(sorted.map((p) => p.name)).toEqual(["claude", "codex-personal", "codex-work", "antigravity-acp", "opencode"]);
  });

  it("fills the configured number with available 5-hour balances in profile order", () => {
    const profiles = ["unavailable", "weekly", "work", "personal", "third", "fourth"].map((name) => ({ name }));
    const reports = {
      unavailable: { ...ready(limit(300, 99)), status: "unavailable" } satisfies QuotaReport,
      weekly: ready(limit(10080, 96), limit(null, 84)),
      work: ready(limit(300, 75), limit(300, 90, "Review")),
      personal: ready(limit(300, 50, "Pro"), limit(300, 60, "Flash")),
      third: ready(limit(300, 100)),
      fourth: ready(limit(300, 10)),
    };

    expect(QUOTA_SUMMARY_COUNTS).toEqual([1, 2, 3, 4, 5, 6]);
    expect(fiveHourQuotaSummary(profiles, reports, DEFAULT_QUOTA_SUMMARY_COUNT)).toEqual([
      { profile: { name: "work" }, window: null, remaining: 25 },
      { profile: { name: "personal" }, window: "Flash", remaining: 40 },
    ]);
    expect(fiveHourQuotaSummary(profiles, reports, 1)).toHaveLength(1);
    expect(fiveHourQuotaSummary(profiles, reports, 4).map(({ remaining }) => remaining)).toEqual([25, 40, 0, 90]);
  });
});
