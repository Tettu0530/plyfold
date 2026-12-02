import { Gauge, RotateCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { inTauri } from "@/lib/api";
import type { QuotaReport } from "@/lib/types";
import { cn } from "@/lib/utils";
import { openTabs, useStore } from "@/state/store";
import { ProfileOption, profileTitle } from "./icons";
import { fetchQuota, QuotaWindows, supportsQuota } from "./QuotaSection";

const POLL_MS = 5 * 60_000;

/** The profiles of open session tabs whose CLI can report subscription limits */
function useShownProfiles() {
  // Names only, so the selection compares by value and does not renew itself on every store change
  const names = useStore(
    useShallow((s) => {
      const seen = new Set<string>();
      for (const id of openTabs(s)) {
        const profile = s.sessions[id]?.record.profile;
        if (profile) seen.add(profile);
      }
      return s.profiles.filter((p) => seen.has(p.name) && supportsQuota(p.agent) && !p.keyed).map((p) => p.name);
    }),
  );
  const profiles = useStore((s) => s.profiles);
  return useMemo(() => profiles.filter((p) => names.includes(p.name)).map((p) => ({ name: p.name, agent: p.agent, label: p.label })), [names, profiles]);
}

function useQuotas(names: string[]) {
  const key = names.join("\n");
  const [reports, setReports] = useState<Record<string, QuotaReport>>({});
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const requests = useRef({ generation: 0 }).current;
  const refresh = useCallback(() => {
    const current = ++requests.generation;
    setLoadingKey(key);
    void Promise.all(key.split("\n").map(async (name) => [name, await fetchQuota(name)] as const)).then((entries) => {
      if (requests.generation !== current) return;
      setReports((previous) => ({ ...previous, ...Object.fromEntries(entries) }));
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
  return { reports, loading: loadingKey === key, refresh };
}

/** In the header: the most used limit window among the sessions open in panes; the list of them in a popover */
export function UsageLimitsButton() {
  const t = useT();
  const profiles = useShownProfiles();
  const names = useMemo(() => profiles.map((p) => p.name), [profiles]);
  const { reports, loading, refresh } = useQuotas(names);
  if (!inTauri || profiles.length === 0) return null;
  const ready = profiles.flatMap((p) => (reports[p.name]?.status === "ready" ? reports[p.name].windows : []));
  const top = ready.length ? Math.round(Math.max(...ready.map((w) => w.used_percent))) : null;
  const tone = top == null ? "text-muted-foreground" : top >= 100 ? "text-error" : top >= 80 ? "text-permission" : "text-muted-foreground";
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={top == null ? t("quota.title") : `${t("quota.title")}: ${t("quota.used", { percent: top })}`}
          title={t("quota.title")}
          className={cn(
            "flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs hover:bg-accent hover:text-foreground data-[state=open]:bg-accent",
            tone,
          )}
        >
          <Gauge className="size-4" aria-hidden />
          {top != null && <span className="font-mono tabular">{top}%</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="z-[58] flex max-h-[28rem] w-80 flex-col gap-4 overflow-y-auto">
        <div className="flex items-center gap-2">
          <span className="font-medium">{t("quota.title")}</span>
          <span className="grow" />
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
        {profiles.map((p) => (
          <section key={p.name} aria-label={profileTitle(p)} className="flex flex-col gap-2">
            <div className="flex items-center gap-2 text-xs">
              <ProfileOption profile={p} className="font-medium" />
              {reports[p.name]?.plan && <span className="rounded-md bg-muted px-1.5 py-0.5 text-muted-foreground">{reports[p.name].plan}</span>}
            </div>
            <QuotaWindows report={reports[p.name] ?? null} />
          </section>
        ))}
      </PopoverContent>
    </Popover>
  );
}
