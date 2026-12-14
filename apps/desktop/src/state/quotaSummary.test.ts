import { describe, expect, it } from "vitest";

import type { QuotaReport, QuotaWindow } from "@/lib/types";
import { DEFAULT_QUOTA_SUMMARY_COUNT, QUOTA_SUMMARY_COUNTS, quotaSummary, sortQuotaProfiles } from "./quotaSummary";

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
    const remaining = (count: number) => quotaSummary(profiles, reports, count, "five_hour").map(({ windows }) => windows[0].remaining);
    expect(quotaSummary(profiles, reports, DEFAULT_QUOTA_SUMMARY_COUNT, "five_hour")).toEqual([
      { profile: { name: "work" }, windows: [{ kind: "five_hour", window: null, remaining: 25 }] },
      { profile: { name: "personal" }, windows: [{ kind: "five_hour", window: "Flash", remaining: 40 }] },
    ]);
    expect(remaining(1)).toHaveLength(1);
    expect(remaining(4)).toEqual([25, 40, 0, 90]);
  });

  it("picks the week, the one with less left, or both", () => {
    const profiles = [{ name: "a" }, { name: "b" }, { name: "fiveOnly" }];
    const reports = {
      a: ready(limit(300, 40), limit(10080, 90)),
      b: ready(limit(300, 80), limit(10080, 20)),
      fiveOnly: ready(limit(300, 10)),
    };
    const shown = (mode: Parameters<typeof quotaSummary>[3]) =>
      quotaSummary(profiles, reports, 6, mode).map((e) => `${e.profile.name}:${e.windows.map((w) => `${w.kind}=${w.remaining}`).join(",")}`);
    expect(shown("week")).toEqual(["a:week=10", "b:week=80"]);
    expect(shown("lower")).toEqual(["a:week=10", "b:five_hour=20", "fiveOnly:five_hour=90"]);
    expect(shown("both")).toEqual(["a:five_hour=60,week=10", "b:five_hour=20,week=80", "fiveOnly:five_hour=90"]);
  });
});
