import { RotateCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import type { QuotaReport } from "@/lib/types";
import { planName } from "@/state/quotaSummary";
import { Spinner } from "./agentLogo";
import { QuotaUpdatedAt, QuotaWindows } from "./quotaParts";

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
