import { Gauge, RotateCw } from "lucide-react";
import { Tabs } from "radix-ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { inTauri } from "@/lib/api";
import type { QuotaReport } from "@/lib/types";
import { cn } from "@/lib/utils";
import { DEFAULT_QUOTA_SUMMARY_COUNT, DEFAULT_QUOTA_SUMMARY_WINDOW, quotaSummary, sortQuotaProfiles } from "@/state/quotaSummary";
import { openTabs, useStore } from "@/state/store";
import { agentName, profileTitle, ProviderLogo } from "./icons";
import { fetchQuota, QuotaUpdatedAt, QuotaWindows, supportsQuota } from "./QuotaSection";

const POLL_MS = 5 * 60_000;

function profileOfTab(s: ReturnType<typeof useStore.getState>, id: string): string | undefined {
  return s.sessions[id]?.record.profile || s.drafts[id]?.profile || undefined;
}

/** The profiles of open tabs whose CLI can report subscription limits */
function useShownProfiles() {
  // Names only, so the selection compares by value and does not renew itself on every store change
  const names = useStore(
    useShallow((s) => {
      const seen = new Set<string>();
      for (const id of openTabs(s)) {
        const profile = profileOfTab(s, id);
        if (profile) seen.add(profile);
      }
      return s.profiles.filter((p) => seen.has(p.name) && ((supportsQuota(p.agent) && !p.keyed) || !!p.provider)).map((p) => p.name);
    }),
  );
  const profiles = useStore((s) => s.profiles);
  return useMemo(() => profiles.filter((p) => names.includes(p.name)).map((p) => ({ name: p.name, agent: p.agent, label: p.label })), [names, profiles]);
}

function useQuotas(names: string[]) {
  const key = names.join("\n");
  const [reports, setReports] = useState<Record<string, QuotaReport>>({});
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const requests = useRef({ generation: 0 }).current;
  const refresh = useCallback(() => {
    const current = ++requests.generation;
    setLoadingKey(key);
    void Promise.all(key.split("\n").map(async (name) => [name, await fetchQuota(name)] as const)).then((entries) => {
      if (requests.generation !== current) return;
      setReports((previous) => ({ ...previous, ...Object.fromEntries(entries) }));
      setUpdatedAt(Date.now());
      setLoadingKey(null);
    });
  }, [key, requests]);
  useEffect(() => {
    if (!inTauri || !key) return;
    refresh();
    const timer = setInterval(refresh, POLL_MS);
    return () => {
      requests.generation++;
      clearInterval(timer);
    };
  }, [key, refresh, requests]);
  return { reports, loading: loadingKey === key, refresh, updatedAt };
}

/** Open panes' 5-hour balances in ascending agent-name order, with full limit reports in the popover. */
export function UsageLimitsButton({ bar = false }: { bar?: boolean }) {
  const t = useT();
  const profiles = useShownProfiles();
  const count = useStore((s) => s.settings.quota_summary_count ?? DEFAULT_QUOTA_SUMMARY_COUNT);
  const mode = useStore((s) => s.settings.quota_summary_window ?? DEFAULT_QUOTA_SUMMARY_WINDOW);
  const orderedProfiles = useMemo(() => sortQuotaProfiles(profiles, agentName, profileTitle), [profiles]);
  const names = useMemo(() => orderedProfiles.map((p) => p.name), [orderedProfiles]);
  const { reports, loading, refresh, updatedAt } = useQuotas(names);
  const [selected, setSelected] = useState<string | null>(null);
  if (!inTauri || orderedProfiles.length === 0) return null;
  const agents = [...new Set(orderedProfiles.map((p) => p.agent))];
  const active = selected && agents.includes(selected) ? selected : agents[0];
  const balances = quotaSummary(orderedProfiles, reports, count, mode).map((entry) => ({
    ...entry,
    windows: entry.windows.map((w) => ({
      ...w,
      label: [profileTitle(entry.profile), w.window, t(w.kind === "week" ? "quota.week" : "quota.fiveHours"), t("quota.remaining", { percent: w.remaining })]
        .filter(Boolean)
        .join(" "),
    })),
  }));
  const summaryLabel = [t("quota.title"), ...balances.flatMap(({ windows }) => windows.map(({ label }) => label))].join("\n");
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={summaryLabel}
          title={summaryLabel}
          className={cn(
            "flex shrink-0 items-center gap-2 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent",
            bar ? "h-5" : "h-7",
          )}
        >
          {balances.length === 0 && <Gauge className={bar ? "size-3.5" : "size-4"} aria-hidden />}
          {balances.map(({ profile, windows }) => (
            <span key={profile.name} aria-hidden className="flex items-center gap-1">
              <ProviderLogo agent={profile.agent} className="size-3" />
              {windows.map(({ kind, remaining, label }) => (
                <span key={kind} title={label} className="flex items-baseline gap-0.5">
                  {/* Which window it is matters once either can be shown */}
                  {mode !== "five_hour" && <span className="text-[10px]">{kind === "week" ? t("quota.weekShort") : "5h"}</span>}
                  <span className={cn("font-mono tabular", remaining <= 0 ? "text-error" : remaining <= 20 && "text-permission")}>{remaining}%</span>
                </span>
              ))}
            </span>
          ))}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align={bar ? "start" : "end"}
        sideOffset={6}
        className="z-[58] flex max-h-[min(28rem,var(--radix-popover-content-available-height))] w-[min(24rem,var(--radix-popover-content-available-width))] flex-col gap-3"
      >
        <div className="flex shrink-0 items-center gap-2">
          <span className="font-medium">{t("quota.title")}</span>
          <span className="grow" />
          <QuotaUpdatedAt at={updatedAt} />
          <button
            type="button"
            aria-label={t("quota.refresh")}
            title={t("quota.refresh")}
            disabled={loading}
            onClick={refresh}
            className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
          >
            <RotateCw className="size-3.5" aria-hidden />
          </button>
        </div>
        <Tabs.Root value={active} onValueChange={setSelected} className="flex min-h-0 flex-col gap-3">
          <Tabs.List aria-label={t("profiles.agents")} className="flex shrink-0 gap-1 border-b">
            {agents.map((agent) => (
              <Tabs.Trigger
                key={agent}
                value={agent}
                title={agentName(agent)}
                className="flex h-8 min-w-0 grow items-center justify-center gap-1.5 border-b-2 border-transparent px-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-ring data-[state=active]:border-foreground data-[state=active]:text-foreground"
              >
                <ProviderLogo agent={agent} className="size-3" />
                <span className="truncate">{agentName(agent)}</span>
              </Tabs.Trigger>
            ))}
          </Tabs.List>
          {agents.map((agent) => (
            <Tabs.Content key={agent} value={agent} className="min-h-0 space-y-4 overflow-y-auto">
              {orderedProfiles
                .filter((p) => p.agent === agent)
                .map((p) => {
                  const report = reports[p.name];
                  const title = p.name === p.agent ? t("quota.defaultProfile") : profileTitle(p);
                  return (
                    <section key={p.name} aria-label={title} className="flex flex-col gap-2">
                      <div className="flex items-center gap-2 text-xs">
                        <h3 className="m-0 truncate font-medium">{title}</h3>
                        {report?.plan && <span className="rounded-md bg-muted px-1.5 py-0.5 text-muted-foreground">{report.plan}</span>}
                      </div>
                      <QuotaWindows report={report ?? null} />
                    </section>
                  );
                })}
            </Tabs.Content>
          ))}
        </Tabs.Root>
      </PopoverContent>
    </Popover>
  );
}
