import type { QuotaReport, QuotaWindow } from "@/lib/types";

export const QUOTA_SUMMARY_COUNTS = [1, 2, 3, 4, 5, 6];
export const DEFAULT_QUOTA_SUMMARY_COUNT = 2;
export const FIVE_HOUR_MINUTES = 300;

/** Sort quota-capable profiles across all panes by agent display name ascending, then profile title ascending. */
export function sortQuotaProfiles<T extends { name: string; agent: string }>(
  profiles: readonly T[],
  agentLabel: (agent: string) => string,
  profileLabel: (profile: T) => string,
): T[] {
  return [...profiles].sort(
    (a, b) =>
      agentLabel(a.agent).localeCompare(agentLabel(b.agent), undefined, { sensitivity: "base" }) ||
      profileLabel(a).localeCompare(profileLabel(b), undefined, { sensitivity: "base" }) ||
      a.name.localeCompare(b.name),
  );
}

export type QuotaSummaryWindow = "five_hour" | "week" | "lower" | "both";
export const QUOTA_SUMMARY_WINDOWS: QuotaSummaryWindow[] = ["five_hour", "week", "lower", "both"];
export const DEFAULT_QUOTA_SUMMARY_WINDOW: QuotaSummaryWindow = "lower";
export const WEEK_MINUTES = 7 * 24 * 60;

export interface SummaryWindow {
  kind: "five_hour" | "week";
  /** The limit's own name when the provider reports one per model */
  window: string | null;
  remaining: number;
}

/** The account-wide window of that length. When the provider only reports model buckets, the tightest one */
function pick(report: QuotaReport, minutes: number): QuotaWindow | undefined {
  const windows = report.windows.filter((window) => window.minutes === minutes);
  return (
    windows.find((window) => window.name === null) ??
    windows.reduce<QuotaWindow | undefined>(
      (tightest, candidate) => (!tightest || candidate.used_percent > tightest.used_percent ? candidate : tightest),
      undefined,
    )
  );
}

/** The balances the header shows, in profile order, up to `count` profiles. A profile without the chosen window is skipped */
export function quotaSummary<T extends { name: string }>(
  profiles: readonly T[],
  reports: Record<string, QuotaReport>,
  count: number,
  mode: QuotaSummaryWindow,
) {
  const entries: { profile: T; windows: SummaryWindow[] }[] = [];
  for (const profile of profiles) {
    const report = reports[profile.name];
    if (report?.status !== "ready") continue;
    const found: SummaryWindow[] = [];
    const five = pick(report, FIVE_HOUR_MINUTES);
    const week = pick(report, WEEK_MINUTES);
    if (five) found.push({ kind: "five_hour", window: five.name, remaining: Math.round(100 - five.used_percent) });
    if (week) found.push({ kind: "week", window: week.name, remaining: Math.round(100 - week.used_percent) });
    let windows: SummaryWindow[];
    if (mode === "five_hour") windows = found.filter((w) => w.kind === "five_hour");
    else if (mode === "week") windows = found.filter((w) => w.kind === "week");
    else if (mode === "both") windows = found;
    else windows = found.length ? [found.reduce((least, w) => (w.remaining < least.remaining ? w : least))] : [];
    if (windows.length === 0) continue;
    entries.push({ profile, windows });
    if (entries.length >= count) break;
  }
  return entries;
}
