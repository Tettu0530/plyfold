import { describe, expect, it } from "vitest";

import type { QuotaReport, QuotaWindow } from "@/lib/types";
import { DEFAULT_QUOTA_SUMMARY_COUNT, QUOTA_SUMMARY_COUNTS, quotaSummary, sortQuotaProfiles, isUsageBased, planName, splitWindows } from "./quotaSummary";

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
    const used = (count: number) => quotaSummary(profiles, reports, count, "five_hour").map(({ windows }) => windows[0].used);
    expect(quotaSummary(profiles, reports, DEFAULT_QUOTA_SUMMARY_COUNT, "five_hour")).toEqual([
      { profile: { name: "work" }, windows: [{ kind: "five_hour", window: null, used: 75 }] },
      { profile: { name: "personal" }, windows: [{ kind: "five_hour", window: "Flash", used: 60 }] },
    ]);
    expect(used(1)).toHaveLength(1);
    expect(used(4)).toEqual([75, 60, 100, 10]);
  });

  it("picks the week, the one with less left, or both", () => {
    const profiles = [{ name: "a" }, { name: "b" }, { name: "fiveOnly" }];
    const reports = {
      a: ready(limit(300, 40), limit(10080, 90)),
      b: ready(limit(300, 80), limit(10080, 20)),
      fiveOnly: ready(limit(300, 10)),
    };
    const shown = (mode: Parameters<typeof quotaSummary>[3]) =>
      quotaSummary(profiles, reports, 6, mode).map((e) => `${e.profile.name}:${e.windows.map((w) => `${w.kind}=${w.used}`).join(",")}`);
    expect(shown("week")).toEqual(["a:week=90", "b:week=20"]);
    expect(shown("lower")).toEqual(["a:week=90", "b:five_hour=80", "fiveOnly:five_hour=10"]);
    expect(shown("both")).toEqual(["a:five_hour=40,week=90", "b:five_hour=80,week=20", "fiveOnly:five_hour=10"]);
  });

  it("leaves out a limit that has reset since it was read", () => {
    const report = ready({ ...limit(300, 90), resets_at: 1000 }, { ...limit(10080, 20), resets_at: 5000 });
    const shown = (now: number) => quotaSummary([{ name: "a" }], { a: report }, 1, "lower", now).flatMap((e) => e.windows.map((w) => w.used));
    expect(shown(999)).toEqual([90]);
    expect(shown(1000)).toEqual([20]);
    expect(shown(5000)).toEqual([]);
  });
});

describe("usage list", () => {
  it("reads a plan's internal name", () => {
    expect(planName("self_serve_business_usage_based")).toBe("Business");
    expect(isUsageBased("self_serve_business_usage_based")).toBe(true);
    expect(planName("max")).toBe("Max");
    expect(planName("OpenCode Go")).toBe("OpenCode Go");
    expect(planName(null)).toBeNull();
  });

  it("keeps the 5-hour and weekly limits in front of the others", () => {
    const w = (name: string | null, minutes: number, used_percent: number) => ({ name, minutes, used_percent, resets_at: null });
    const windows = [w(null, 300, 10), w(null, 10080, 20), w("Model", 10080, 90)];
    const { main, rest } = splitWindows({ status: "ready", plan: null, windows });
    expect(main).toEqual(windows.slice(0, 2));
    expect(rest).toEqual([windows[2]]);
    const monthly = [w("a", 43200, 1), w("b", 43200, 9), w("c", 43200, 5)];
    expect(splitWindows({ status: "ready", plan: null, windows: monthly }).main.map((x) => x.name)).toEqual(["b", "c"]);
  });
});
