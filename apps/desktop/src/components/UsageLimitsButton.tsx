import { ChevronRight, Gauge, KeyRound, RotateCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { inTauri } from "@/lib/api";
import type { QuotaReport } from "@/lib/types";
import { cn } from "@/lib/utils";
import {
  DEFAULT_QUOTA_SUMMARY_COUNT,
  DEFAULT_QUOTA_SUMMARY_WINDOW,
  FIVE_HOUR_MINUTES,
  limitWindow,
  quotaSummary,
  sortQuotaProfiles,
  WEEK_MINUTES,
} from "@/state/quotaSummary";
import { openTabs, useStore } from "@/state/store";
import { agentName, profileTitle, ProviderLogo } from "./icons";
import { fetchQuota, QuotaUpdatedAt, QuotaWindows, supportsQuota } from "./QuotaSection";

const POLL_MS = 5 * 60_000;

interface QuotaProfile {
  name: string;
  agent: string;
  label: string;
}

function profileOfTab(s: ReturnType<typeof useStore.getState>, id: string): string | undefined {
  return s.sessions[id]?.record.profile || s.drafts[id]?.profile || undefined;
}

/** Every profile whose CLI can report subscription limits, by agent then name */
function useQuotaProfiles(): QuotaProfile[] {
  const profiles = useStore((s) => s.profiles);
  return useMemo(
    () =>
      sortQuotaProfiles(
        profiles.filter((p) => (supportsQuota(p.agent) && !p.keyed) || !!p.provider).map((p) => ({ name: p.name, agent: p.agent, label: p.label })),
        agentName,
        profileTitle,
      ),
    [profiles],
  );
}

/** The profiles in use by open tabs */
function useOpenProfiles(): string[] {
  // Names only, so the selection compares by value and does not renew itself on every store change
  return useStore(
    useShallow((s) => {
      const seen = new Set<string>();
      for (const id of openTabs(s)) {
        const profile = profileOfTab(s, id);
        if (profile) seen.add(profile);
      }
      return [...seen].sort();
    }),
  );
}

/** Reports by profile. Those in `polled` are read every few minutes; the others only when asked for, as each read starts a CLI */
function useQuotas(polled: string[]) {
  const key = polled.join("\n");
  const [reports, setReports] = useState<Record<string, QuotaReport>>({});
  const [loading, setLoading] = useState(0);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const alive = useRef(true);
  const load = useCallback((names: string[]) => {
    if (!inTauri || !names.length) return;
    setLoading((n) => n + 1);
    // Each profile shows as soon as its own CLI answers
    void Promise.all(
      names.map(async (name) => {
        const report = await fetchQuota(name);
        if (alive.current) setReports((previous) => ({ ...previous, [name]: report }));
      }),
    ).then(() => {
      if (!alive.current) return;
      setUpdatedAt(Date.now());
      setLoading((n) => n - 1);
    });
  }, []);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (!key) return;
    const names = key.split("\n");
    load(names);
    const timer = setInterval(() => load(names), POLL_MS);
    return () => clearInterval(timer);
  }, [key, load]);
  return { reports, loading: loading > 0, load, updatedAt };
}

const usedColor = (percent: number, normal: string) => (percent >= 100 ? "text-error" : percent >= 80 ? "text-permission" : normal);

/** The usage of the open tabs' plans, and in its popover that of every profile */
export function UsageLimitsButton({ bar = false }: { bar?: boolean }) {
  const t = useT();
  const profiles = useQuotaProfiles();
  const openNames = useOpenProfiles();
  const count = useStore((s) => s.settings.quota_summary_count ?? DEFAULT_QUOTA_SUMMARY_COUNT);
  const mode = useStore((s) => s.settings.quota_summary_window ?? DEFAULT_QUOTA_SUMMARY_WINDOW);
  const inUse = useMemo(() => profiles.filter((p) => openNames.includes(p.name)), [profiles, openNames]);
  const { reports, loading, load, updatedAt } = useQuotas(useMemo(() => inUse.map((p) => p.name), [inUse]));
  const [open, setOpen] = useState(false);
  if (!inTauri || profiles.length === 0) return null;
  const summary = quotaSummary(inUse, reports, count, mode).map((entry) => ({
    ...entry,
    windows: entry.windows.map((w) => ({
      ...w,
      label: [profileTitle(entry.profile), w.window, t(w.kind === "week" ? "quota.week" : "quota.fiveHours"), t("quota.used", { percent: w.used })]
        .filter(Boolean)
        .join(" "),
    })),
  }));
  const label = [t("quota.title"), ...summary.flatMap(({ windows }) => windows.map((w) => w.label))].join("\n");
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        // The profiles no open tab uses are read when the list is looked at
        if (next) load(profiles.map((p) => p.name).filter((name) => !reports[name] || !openNames.includes(name)));
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          className={cn(
            "flex shrink-0 items-center gap-2.5 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent",
            bar ? "h-5" : "h-7",
          )}
        >
          {summary.length === 0 ? <Gauge className={bar ? "size-3.5" : "size-4"} aria-hidden /> : bar && <span aria-hidden>{t("quota.usedShort")}</span>}
          {summary.map(({ profile, windows }) => (
            <span key={profile.name} aria-hidden className="flex items-center gap-1">
              <ProviderLogo agent={profile.agent} className="size-3" />
              {/* Two profiles of one CLI share a logo, so their names tell them apart */}
              {bar && summary.filter((e) => e.profile.agent === profile.agent).length > 1 && <span className="max-w-24 truncate">{profileTitle(profile)}</span>}
              {windows.map(({ kind, used, label }) => (
                <span key={kind} title={label} className="flex items-baseline gap-0.5">
                  {/* Which window it is matters once either can be shown */}
                  {mode !== "five_hour" && <span>{kind === "week" ? t("quota.weekShort") : "5h"}</span>}
                  <span className={cn("font-mono tabular", usedColor(used, "text-foreground"))}>{used}%</span>
                </span>
              ))}
            </span>
          ))}
        </button>
      </PopoverTrigger>
      <PopoverContent
        inset="compact"
        align={bar ? "start" : "end"}
        sideOffset={6}
        className="z-[58] flex max-h-[min(32rem,var(--radix-popover-content-available-height))] w-[min(27rem,var(--radix-popover-content-available-width))] flex-col gap-1"
      >
        <div className="flex shrink-0 items-center gap-2 py-0.5 pr-0.5 pl-2">
          <span className="font-medium">{t("quota.title")}</span>
          <span className="grow" />
          <QuotaUpdatedAt at={updatedAt} />
          <button
            type="button"
            aria-label={t("quota.refresh")}
            title={t("quota.refresh")}
            disabled={loading}
            onClick={() => load(profiles.map((p) => p.name))}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <RotateCw className="size-3.5" aria-hidden />
          </button>
        </div>
        <UsageList profiles={profiles} reports={reports} />
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            useStore.getState().openProfiles();
          }}
          className="flex h-7 shrink-0 items-center gap-2 rounded-md px-2 text-left hover:bg-accent"
        >
          <KeyRound className="size-3.5 text-muted-foreground" aria-hidden />
          {t("quota.manage")}
        </button>
      </PopoverContent>
    </Popover>
  );
}

const COLUMNS = "grid grid-cols-[minmax(0,1fr)_6.5rem_6.5rem_0.875rem] items-center gap-x-3";

/** One row per profile with its 5-hour and weekly use side by side, so profiles compare down a column. A row opens to
 *  every limit with its reset time; the focused session's profile starts open */
function UsageList({ profiles, reports }: { profiles: QuotaProfile[]; reports: Record<string, QuotaReport> }) {
  const t = useT();
  const focused = useStore((s) => {
    const id = s.panes[s.focusedPane];
    return id ? profileOfTab(s, id) : undefined;
  });
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  return (
    <div className="min-h-0 overflow-y-auto border-b pb-1">
      <div aria-hidden className={cn(COLUMNS, "px-2 pb-0.5 text-xs text-muted-foreground")}>
        <span />
        <span>{t("quota.fiveHours")}</span>
        <span>{t("quota.week")}</span>
      </div>
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
        {profiles.map((p) => {
          const report = reports[p.name];
          const ready = report?.status === "ready";
          const expanded = toggled[p.name] ?? p.name === focused;
          const five = ready ? limitWindow(report, FIVE_HOUR_MINUTES) : undefined;
          const week = ready ? limitWindow(report, WEEK_MINUTES) : undefined;
          const title = profileTitle(p);
          return (
            <li key={p.name} className="flex flex-col">
              <button
                type="button"
                aria-expanded={expanded}
                onClick={() => setToggled((now) => ({ ...now, [p.name]: !expanded }))}
                className={cn(COLUMNS, "h-8 rounded-md px-2 text-left hover:bg-accent focus-visible:outline focus-visible:outline-ring")}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <ProviderLogo agent={p.agent} className="size-3.5 shrink-0" />
                  <span className="truncate" title={title}>
                    {title}
                  </span>
                  {report?.plan && <span className="shrink-0 text-xs text-muted-foreground">{report.plan}</span>}
                </span>
                {ready ? (
                  <>
                    <Use label={t("quota.fiveHours")} percent={five?.used_percent} />
                    <Use label={t("quota.week")} percent={week?.used_percent} />
                  </>
                ) : (
                  <span className="col-span-2 truncate text-xs text-muted-foreground">
                    {report ? t(report.status === "signed_out" ? "quota.signed_out" : "quota.noData") : t("quota.loading")}
                  </span>
                )}
                <ChevronRight className={cn("size-3.5 text-muted-foreground", expanded && "rotate-90")} aria-hidden />
              </button>
              {expanded && (
                <div className="px-2 pt-1 pb-2 pl-7.5">
                  <QuotaWindows report={report ?? null} />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** A short bar and its percent; a dash when the plan has no such limit */
function Use({ label, percent }: { label: string; percent: number | undefined }) {
  if (percent === undefined)
    return (
      <span className="text-xs text-muted-foreground" aria-label={label}>
        —
      </span>
    );
  const used = Math.round(percent);
  return (
    <span className="flex items-center gap-2">
      <span aria-hidden className="h-1 min-w-0 grow overflow-hidden rounded-full bg-muted">
        <span
          className={cn("block h-full rounded-full", used >= 100 ? "bg-error" : used >= 80 ? "bg-permission" : "bg-foreground")}
          style={{ width: `${Math.min(100, used)}%` }}
        />
      </span>
      <span className="sr-only">{label}</span>
      <span className={cn("w-9 text-right font-mono text-xs tabular", usedColor(used, ""))}>{used}%</span>
    </span>
  );
}
