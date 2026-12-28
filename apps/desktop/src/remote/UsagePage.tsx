import { RotateCw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { AgentLogo, Spinner } from "@/components/agentLogo";
import { QuotaUpdatedAt, QuotaWindows, supportsQuota } from "@/components/quotaParts";
import { useT } from "@/i18n";
import type { QuotaReport } from "@/lib/types";
import { planName } from "@/state/quotaSummary";
import { useComputer } from "./computers";
import { choices, readUsage, type Choices } from "./send";
import { profileName } from "./status";
import { Empty, IconButton, Loading, Scroll, TopBar } from "./ui";

type Profile = Choices["profiles"][number];
const UNREAD: QuotaReport = { status: "unavailable", plan: null, windows: [] };

/** How much of each plan is used. The computer asks each profile's CLI, which takes a few seconds */
export function UsagePage() {
  const t = useT();
  const computer = useComputer();
  const [profiles, setProfiles] = useState<Profile[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reports, setReports] = useState<Record<string, QuotaReport>>({});
  const [busy, setBusy] = useState(true);
  const [at, setAt] = useState<number | null>(null);
  const load = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const known = (await choices(computer)).profiles.filter((p) => supportsQuota(p.agent));
      setProfiles(known);
      await Promise.all(
        known.map(async (p) => {
          const report = await readUsage(computer, p.name).catch(() => UNREAD);
          setReports((all) => ({ ...all, [p.name]: report }));
        }),
      );
      setAt(Date.now());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
    setBusy(false);
  }, [computer]);
  useEffect(() => void load(), [load]);
  const listed = profiles?.filter((p) => reports[p.name]?.status !== "unsupported");
  return (
    <>
      <TopBar title={t("quota.title")} detail={at !== null && <QuotaUpdatedAt at={at} />} parent={{ page: "home" }}>
        {busy ? (
          <span className="grid size-11 shrink-0 place-items-center text-muted-foreground">
            <Spinner className="size-[18px]" aria-label={t("quota.loading")} />
          </span>
        ) : (
          <IconButton Icon={RotateCw} label={t("quota.refresh")} onClick={() => void load()} />
        )}
      </TopBar>
      <Scroll className="flex flex-col gap-3 px-4 pt-4 pb-[calc(var(--home)+1rem)]">
        {!listed ? (
          error !== null ? (
            <Empty text={t("remote.failed", { error })} />
          ) : (
            <Loading rows={3} />
          )
        ) : listed.length === 0 ? (
          <Empty text={t("quota.noData")} />
        ) : (
          listed.map((p) => (
            <section key={p.name} className="flex flex-col gap-3 rounded-xl border bg-card p-3.5">
              <h2 className="flex min-w-0 items-center gap-2 font-medium">
                <AgentLogo agent={p.agent} />
                <span className="min-w-0 truncate">{profileName({ ...p, profile: p.name })}</span>
                {planName(reports[p.name]?.plan) && (
                  <span className="shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground">
                    {planName(reports[p.name]?.plan)}
                  </span>
                )}
              </h2>
              <QuotaWindows report={reports[p.name] ?? null} />
            </section>
          ))
        )}
      </Scroll>
    </>
  );
}
