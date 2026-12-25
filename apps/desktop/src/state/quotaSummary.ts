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

interface SummaryWindow {
  kind: "five_hour" | "week";
  /** The limit's own name when the provider reports one per model */
  window: string | null;
  /** Percent of the limit used, as the usage list shows it */
  used: number;
}

/** The account-wide window of that length. When the provider only reports model buckets, the tightest one */
export function limitWindow(report: QuotaReport, minutes: number): QuotaWindow | undefined {
  const windows = report.windows.filter((window) => window.minutes === minutes);
  return (
    windows.find((window) => window.name === null) ??
    windows.reduce<QuotaWindow | undefined>(
      (tightest, candidate) => (!tightest || candidate.used_percent > tightest.used_percent ? candidate : tightest),
      undefined,
    )
  );
}

/** The usage the status bar (or title bar) shows, in profile order, up to `count` profiles. A profile without the chosen
 * window is skipped, and so is a window that has reset since it was read */
export function quotaSummary<T extends { name: string }>(
  profiles: readonly T[],
  reports: Record<string, QuotaReport>,
  count: number,
  mode: QuotaSummaryWindow,
  now = Date.now(),
) {
  const entries: { profile: T; windows: SummaryWindow[] }[] = [];
  for (const profile of profiles) {
    const report = reports[profile.name];
    if (report?.status !== "ready") continue;
    const found: SummaryWindow[] = [];
    const current = (w: QuotaWindow | undefined) => (w && (w.resets_at == null || w.resets_at > now) ? w : undefined);
    const five = current(limitWindow(report, FIVE_HOUR_MINUTES));
    const week = current(limitWindow(report, WEEK_MINUTES));
    if (five) found.push({ kind: "five_hour", window: five.name, used: Math.round(five.used_percent) });
    if (week) found.push({ kind: "week", window: week.name, used: Math.round(week.used_percent) });
    let windows: SummaryWindow[];
    if (mode === "five_hour") windows = found.filter((w) => w.kind === "five_hour");
    else if (mode === "week") windows = found.filter((w) => w.kind === "week");
    else if (mode === "both") windows = found;
    else windows = found.length ? [found.reduce((most, w) => (w.used > most.used ? w : most))] : [];
    if (windows.length === 0) continue;
    entries.push({ profile, windows });
    if (entries.length >= count) break;
  }
  return entries;
}

/** A plan as its provider's CLI names it ("self_serve_business_usage_based"), for reading ("Business") */
export function planName(plan: string | null | undefined): string | null {
  const words = (plan ?? "")
    .replace(/^self_serve_/, "")
    .replace(/_?usage_based$/, "")
    .split(/[_\s]+/)
    .filter(Boolean);
  return words.map((w) => w[0].toUpperCase() + w.slice(1)).join(" ") || null;
}

/** Billed by use: such a plan has no windows to run out of */
export const isUsageBased = (plan: string | null | undefined) => !!plan?.endsWith("usage_based");

/** The limits always shown for a profile (5-hour and weekly, or the tightest two when it has neither) and the rest */
export function splitWindows(report: QuotaReport): { main: QuotaWindow[]; rest: QuotaWindow[] } {
  const known = [limitWindow(report, FIVE_HOUR_MINUTES), limitWindow(report, WEEK_MINUTES)].filter((w) => w !== undefined);
  const main = known.length ? known : [...report.windows].sort((a, b) => b.used_percent - a.used_percent).slice(0, 2);
  return { main, rest: report.windows.filter((w) => !main.includes(w)) };
}
