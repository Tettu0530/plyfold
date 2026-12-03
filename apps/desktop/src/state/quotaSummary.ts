import type { QuotaReport, QuotaWindow } from "@/lib/types";
import { tabsAt, type PaneTabs } from "./paneTabs";

export const QUOTA_SUMMARY_COUNTS = [1, 2, 3];
export const DEFAULT_QUOTA_SUMMARY_COUNT = 2;
export const FIVE_HOUR_MINUTES = 300;

/** The active tab first, then other tabs in the focused pane, once per profile. */
export function paneQuotaProfiles(s: PaneTabs & { focusedPane: number }, profileOf: (id: string) => string | undefined): string[] {
  const active = s.panes[s.focusedPane];
  if (!active) return [];
  const profiles = new Set<string>();
  for (const id of [active, ...tabsAt(s, s.focusedPane)]) {
    const name = profileOf(id);
    if (name) profiles.add(name);
  }
  return [...profiles];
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
