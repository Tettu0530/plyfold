import { ChevronRight, Gauge, KeyRound, RotateCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { inTauri } from "@/lib/api";
import type { QuotaReport, QuotaWindow } from "@/lib/types";
import { cn } from "@/lib/utils";
import { DEFAULT_QUOTA_SUMMARY_WINDOW, isUsageBased, planName, quotaSummary, sortQuotaProfiles, splitWindows } from "@/state/quotaSummary";
import { openTabs, useStore } from "@/state/store";
import { agentName, profileTitle, ProviderLogo, Spinner } from "./icons";
import { elapsedShare, QuotaUpdatedAt, remaining, supportsQuota, windowDuration } from "./quotaParts";
import { fetchQuota } from "./QuotaSection";

/** Opening the list reads a profile again only when what is shown is older than this */
const FRESH_MS = 5 * 60_000;

interface QuotaProfile {
  name: string;
  agent: string;
  label: string;
}

function profileOfTab(s: ReturnType<typeof useStore.getState>, id: string): string | undefined {
  return s.records[id]?.profile || s.drafts[id]?.profile || undefined;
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
  // Memoized on non-streaming slices so streaming chunks do zero work or allocations
  const selector = useMemo(() => {
    type Store = ReturnType<typeof useStore.getState>;
    let prevLayout: Store["layout"] | undefined;
    let prevPanes: Store["panes"] | undefined;
    let prevPaneTabs: Store["paneTabs"] | undefined;
    let prevRecords: Store["records"] | undefined;
    let prevDrafts: Store["drafts"] | undefined;
    let prevResult: string[] = [];
    return (s: Store): string[] => {
      if (s.layout === prevLayout && s.panes === prevPanes && s.paneTabs === prevPaneTabs && s.records === prevRecords && s.drafts === prevDrafts) {
        return prevResult;
      }
      prevLayout = s.layout;
      prevPanes = s.panes;
      prevPaneTabs = s.paneTabs;
      prevRecords = s.records;
      prevDrafts = s.drafts;
      const seen = new Set<string>();
      for (const id of openTabs(s)) {
        const profile = profileOfTab(s, id);
        if (profile) seen.add(profile);
      }
      const next = [...seen].sort();
      if (next.length === prevResult.length && next.every((v, i) => v === prevResult[i])) return prevResult;
      prevResult = next;
      return next;
    };
  }, []);
  return useStore(selector);
}

/** Reports by profile. Nothing is read on its own: each read starts a CLI that uses the person's sign-in */
function useQuotas() {
  const [reports, setReports] = useState<Record<string, QuotaReport>>({});
  const [loading, setLoading] = useState(0);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const readAt = useRef<Record<string, number>>({});
  /** Read these profiles, or only those not read lately. One that failed counts as read, so it is not tried over and over */
  const load = useCallback((names: string[], staleOnly = false) => {
    const now = Date.now();
    const wanted = staleOnly ? names.filter((name) => now - (readAt.current[name] ?? 0) >= FRESH_MS) : names;
    if (!inTauri || !wanted.length) return;
    for (const name of wanted) readAt.current[name] = now;
    setLoading((n) => n + 1);
    // Each profile shows as soon as its own CLI answers
    void Promise.all(
      wanted.map(async (name) => {
        const report = await fetchQuota(name);
        setReports((previous) => ({ ...previous, [name]: report }));
      }),
    ).then(() => {
      setUpdatedAt(Date.now());
      setLoading((n) => n - 1);
    });
  }, []);
  return { reports, loading: loading > 0, load, updatedAt };
}

/** The time, renewed every minute: a limit that has reset since it was read is no longer shown as used */
function useMinute() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

const usedColor = (percent: number, normal: string) => (percent >= 100 ? "text-error" : percent >= 80 ? "text-permission" : normal);

/** The usage of the open tabs' plans, and in its popover that of every profile */
export function UsageLimitsButton({ bar = false }: { bar?: boolean }) {
  const t = useT();
  const profiles = useQuotaProfiles();
  const openNames = useOpenProfiles();
  const mode = useStore((s) => s.settings.quota_summary_window ?? DEFAULT_QUOTA_SUMMARY_WINDOW);
  const inUse = useMemo(() => profiles.filter((p) => openNames.includes(p.name)), [profiles, openNames]);
  const { reports, loading, load, updatedAt } = useQuotas();
  const now = useMinute();
  const [open, setOpen] = useState(false);
  if (!inTauri || profiles.length === 0) return null;
  const summary = quotaSummary(inUse, reports, inUse.length, mode, now).map((entry) => ({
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
        if (next)
          load(
            profiles.map((p) => p.name),
            true,
          );
      }}
    >
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={label}
          title={label}
          className={cn(
            // As many profiles as fit on the line: the rest wrap out of sight, and are in the list
            "flex min-w-0 flex-wrap items-center gap-x-2.5 overflow-hidden rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent",
            bar ? "h-5" : "h-7",
          )}
        >
          {summary.length === 0 ? (
            <Gauge className={bar ? "size-3.5" : "size-4"} aria-hidden />
          ) : (
            bar && (
              <span aria-hidden className="leading-5">
                {t("quota.usedShort")}
              </span>
            )
          )}
          {summary.map(({ profile, windows }) => (
            <span key={profile.name} aria-hidden className="flex h-5 items-center gap-1 whitespace-nowrap">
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
            aria-label={t(loading ? "quota.loading" : "quota.refresh")}
            title={t(loading ? "quota.loading" : "quota.refresh")}
            disabled={loading}
            onClick={() => load(profiles.map((p) => p.name))}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none"
          >
            {loading ? <Spinner className="size-3.5" aria-hidden /> : <RotateCw className="size-3.5" aria-hidden />}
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

const COLUMNS = "grid grid-cols-[minmax(0,5.5rem)_minmax(0,1fr)_2.25rem_6.5rem] items-center gap-x-2.5";

/** Every profile with its limits: how much is used, and how long until it starts again. Profiles without any go last */
function UsageList({ profiles, reports }: { profiles: QuotaProfile[]; reports: Record<string, QuotaReport> }) {
  const t = useT();
  const missing = (p: QuotaProfile) => !!reports[p.name] && reports[p.name].status !== "ready";
  const limited = profiles.filter((p) => !missing(p));
  const others = profiles.filter(missing);
  return (
    <div className="min-h-0 overflow-y-auto border-b px-2 pb-2">
      {limited.length > 0 && (
        <div aria-hidden className={cn(COLUMNS, "text-xs text-muted-foreground")}>
          <span className="col-start-3 justify-self-end whitespace-nowrap">{t("quota.usedShort")}</span>
          <span className="justify-self-end whitespace-nowrap">{t("quota.untilReset")}</span>
        </div>
      )}
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {limited.map((p) => (
          <ProfileUsage key={p.name} profile={p} report={reports[p.name]} />
        ))}
      </ul>
      {others.length > 0 && (
        <ul className={cn("m-0 flex list-none flex-col gap-1.5 p-0", limited.length > 0 && "mt-3 border-t pt-2.5")}>
          {others.map((p) => {
            const { status, plan, error } = reports[p.name];
            return (
              <li key={p.name} className="flex flex-wrap items-center gap-x-2">
                <ProfileName profile={p} plan={plan} />
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                  {t(isUsageBased(plan) ? "quota.usageBased" : status === "signed_out" ? "quota.signed_out" : "quota.noData")}
                </span>
                {/* Two lines are enough to tell why: the rest is in the title */}
                {error && (
                  <span className="line-clamp-2 basis-full pl-5.5 text-xs wrap-anywhere text-muted-foreground" title={error}>
                    {error}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function ProfileName({ profile, plan }: { profile: QuotaProfile; plan: string | null | undefined }) {
  const title = profileTitle(profile);
  const name = planName(plan);
  return (
    <span className="flex min-w-0 items-center gap-2">
      <ProviderLogo agent={profile.agent} className="size-3.5 shrink-0" />
      <span className="truncate" title={title}>
        {title}
      </span>
      {/* The plan gives way before the profile's own name does */}
      {name && (
        <span className="max-w-28 min-w-0 shrink-[4] truncate text-xs text-muted-foreground" title={name}>
          {name}
        </span>
      )}
    </span>
  );
}

function ProfileUsage({ profile, report }: { profile: QuotaProfile; report: QuotaReport | undefined }) {
  const t = useT();
  const [all, setAll] = useState(false);
  const { main, rest } = report ? splitWindows(report) : { main: [], rest: [] };
  return (
    <li className="flex flex-col gap-1">
      <ProfileName profile={profile} plan={report?.plan} />
      {!report && <span className="pl-5.5 text-xs text-muted-foreground">{t("quota.loading")}</span>}
      {[...main, ...(all ? rest : [])].map((w, i) => (
        <Limit key={i} window={w} />
      ))}
      {rest.length > 0 && (
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll(!all)}
          className="flex h-5 items-center gap-1 self-start rounded-md pr-1.5 pl-5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ChevronRight className={cn("size-3", all && "rotate-90")} aria-hidden />
          {t("quota.moreLimits", { count: rest.length })}
        </button>
      )}
    </li>
  );
}

/** One limit on one line: its length, a bar, the percent used and the time until it resets */
function Limit({ window: w }: { window: QuotaWindow }) {
  const t = useT();
  const now = Date.now();
  const used = Math.round(w.used_percent);
  const label = [w.name, windowDuration(t, w.minutes)].filter(Boolean).join(" ") || t("quota.title");
  const elapsed = elapsedShare(w, now);
  const reset = w.resets_at == null ? null : remaining(t, w.resets_at, now);
  return (
    <div className={cn(COLUMNS, "text-xs")}>
      <span className="truncate pl-5.5 text-muted-foreground" title={label}>
        {label}
      </span>
      <span className="relative" title={elapsed == null ? undefined : t("quota.timeElapsed", { percent: Math.round(elapsed * 100) })}>
        <span
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={used}
          aria-label={label}
          className="block h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <span
            className={cn("block h-full rounded-full", used >= 100 ? "bg-error" : used >= 80 ? "bg-permission" : "bg-foreground")}
            style={{ width: `${Math.min(100, used)}%` }}
          />
        </span>
        {/* How far through the window the time is: usage left of the line is ahead of an even pace */}
        {elapsed != null && (
          <span
            aria-hidden
            className="absolute top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground ring-2 ring-popover"
            style={{ left: `${elapsed * 100}%` }}
          />
        )}
      </span>
      <span className={cn("text-right font-mono tabular", usedColor(used, "text-foreground"))}>{used}%</span>
      <span className="truncate text-right text-muted-foreground tabular" title={reset ? t("quota.resetsIn", { time: reset }) : undefined}>
        {reset ?? "—"}
      </span>
    </div>
  );
}
