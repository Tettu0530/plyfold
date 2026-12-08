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

export function fiveHourQuotaSummary<T extends { name: string }>(profiles: readonly T[], reports: Record<string, QuotaReport>, count: number) {
  const entries = [];
  for (const profile of profiles) {
    const report = reports[profile.name];
    if (report?.status !== "ready") continue;
    const windows = report.windows.filter((window) => window.minutes === FIVE_HOUR_MINUTES);
    // Prefer the account-wide window. When the provider only reports model buckets, show the tightest one.
    const window =
      windows.find((window) => window.name === null) ??
      windows.reduce<QuotaWindow | undefined>(
        (tightest, candidate) => (!tightest || candidate.used_percent > tightest.used_percent ? candidate : tightest),
        undefined,
      );
    if (!window) continue;
    entries.push({ profile, window: window.name, remaining: Math.round(100 - window.used_percent) });
    if (entries.length >= count) break;
  }
  return entries;
}
