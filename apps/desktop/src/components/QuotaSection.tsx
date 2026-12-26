import { RotateCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { currentLang, useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import type { QuotaReport, QuotaWindow } from "@/lib/types";
import { cn } from "@/lib/utils";
import { FIVE_HOUR_MINUTES, planName } from "@/state/quotaSummary";
import { Spinner } from "./agentLogo";

/** "2 hours 15 minutes" from now, in the units that matter at that distance */
export function remaining(t: ReturnType<typeof useT>, at: number, now: number): string {
  const minutes = Math.max(0, Math.ceil((at - now) / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  const parts =
    days > 0
      ? [t("format.days", { n: days }), hours > 0 && t("format.hours", { n: hours })]
      : [hours > 0 && t("format.hours", { n: hours }), mins > 0 && t("format.minutes", { n: mins })];
  return parts.filter(Boolean).join(" ") || t("format.minutes", { n: 0 });
}

const QUOTA_AGENTS = ["antigravity-acp", "codex", "claude", "opencode"];

export function supportsQuota(agent: string): boolean {
  return QUOTA_AGENTS.includes(agent);
}

export function windowDuration(t: ReturnType<typeof useT>, minutes: number | null): string | null {
  if (minutes === null) return null;
  if (minutes === FIVE_HOUR_MINUTES) return t("quota.fiveHours");
  if (minutes === 10080) return t("quota.week");
  if (minutes >= 43200) return t("quota.month");
  return t("format.minutes", { n: minutes });
}

/** How much of a window's time has passed (0 to 1), or null when its length or reset time is unknown */
export function elapsedShare(w: QuotaWindow, now: number): number | null {
  if (w.minutes == null || w.minutes <= 0 || w.resets_at == null) return null;
  const left = (w.resets_at - now) / (w.minutes * 60_000);
  return Math.min(1, Math.max(0, 1 - left));
}

/** The windows of a report, or why there are none */
export function QuotaWindows({ report }: { report: QuotaReport | null }) {
  const t = useT();
  const now = Date.now();
  return (
    <>
      {report?.status === "ready" ? (
        <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
          {report.windows.map((w, i) => {
            const percent = Math.round(w.used_percent);
            const duration = windowDuration(t, w.minutes);
            const label = [w.name, duration].filter(Boolean).join(" ") || t("quota.title");
            const elapsed = elapsedShare(w, now);
            return (
              <li key={i} className="flex flex-col gap-1">
                <div className="flex items-baseline gap-2 text-xs">
                  <span className="flex flex-wrap gap-x-2">
                    {w.name && <span>{w.name}</span>}
                    {(duration || !w.name) && <span className={cn(w.name && "text-muted-foreground")}>{duration ?? label}</span>}
                  </span>
                  <span className="grow" />
                  <span className="font-mono tabular">{t("quota.used", { percent })}</span>
                </div>
                <div className="relative">
                  <div
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={percent}
                    aria-label={label}
                    aria-description={elapsed == null ? undefined : t("quota.timeElapsed", { percent: Math.round(elapsed * 100) })}
                    className="h-1 overflow-hidden rounded-full bg-muted"
                  >
                    <div
                      className={cn("h-full rounded-full", percent >= 100 ? "bg-error" : percent >= 80 ? "bg-permission" : "bg-foreground")}
                      style={{ width: `${percent}%` }}
                    />
                  </div>
                  {/* How far through the window the time is: usage left of the line is ahead of an even pace */}
                  {elapsed != null && (
                    <div
                      aria-hidden
                      title={t("quota.timeElapsed", { percent: Math.round(elapsed * 100) })}
                      className="absolute top-1/2 h-3 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-foreground ring-2 ring-card"
                      style={{ left: `${elapsed * 100}%` }}
                    />
                  )}
                </div>
                {w.resets_at != null && <span className="text-xs text-muted-foreground">{t("quota.resetsIn", { time: remaining(t, w.resets_at, now) })}</span>}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="m-0 text-xs text-muted-foreground">{report ? t(`quota.${report.status}`) : t("quota.loading")}</p>
      )}
    </>
  );
}

/** When the limits shown were read, in 24-hour time */
export function QuotaUpdatedAt({ at }: { at: number | null }) {
  const t = useT();
  if (at == null) return null;
  const time = new Intl.DateTimeFormat(currentLang(), { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
  return <span className="text-xs text-muted-foreground tabular">{t("quota.updatedAt", { time })}</span>;
}

/** The plan's limit windows for a profile, read from its CLI each time the screen opens */
export function QuotaSection({ profile }: { profile: string }) {
  const t = useT();
  const [report, setReport] = useState<QuotaReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const load = useCallback(() => {
    setLoading(true);
    void fetchQuota(profile).then((next) => {
      setReport(next);
      setUpdatedAt(Date.now());
      setLoading(false);
    });
  }, [profile]);
  useEffect(() => {
    if (inTauri) load();
  }, [load]);
  if (!inTauri) return null;
  return (
    <section aria-labelledby="pf-quota" className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <h3 id="pf-quota" className="font-medium">
          {t("quota.title")}
        </h3>
        {planName(report?.plan) && <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{planName(report?.plan)}</span>}
        <span className="grow" />
        <QuotaUpdatedAt at={updatedAt} />
        <button
          type="button"
          aria-label={t(loading ? "quota.loading" : "quota.refresh")}
          title={t(loading ? "quota.loading" : "quota.refresh")}
          disabled={loading}
          onClick={load}
          className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none"
        >
          {loading ? <Spinner className="size-3.5" aria-hidden /> : <RotateCw className="size-3.5" aria-hidden />}
        </button>
      </div>
      <QuotaWindows report={report} />
    </section>
  );
}

export function fetchQuota(profile: string): Promise<QuotaReport> {
  return api.profileQuota(profile).catch(() => ({ status: "unavailable", plan: null, windows: [] }));
}
