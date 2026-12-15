import { Check, ChevronRight, GitBranch, History, Pencil, X } from "lucide-react";
import { useEffect, useId, useState } from "react";

import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { age, money, repoName, seconds, tokens } from "@/lib/format";
import type { ComparisonHistoryPage, ComparisonOutcome, ComparisonRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { agentName, Spinner } from "../icons";
import { settled } from "@/lib/checks";
import { CheckResults } from "./CompareChecks";

const PAGE_SIZE = 25;
const OUTCOMES = {
  passed: "compare.historyPassed",
  failed: "compare.historyFailed",
  incomplete: "compare.historyIncomplete",
  unverified: "compare.historyUnverified",
} as const;
const BUTTON = "flex h-7 items-center gap-1.5 rounded-md px-2 text-xs hover:bg-accent disabled:opacity-40";

export const runName = (r?: { profile: string; agent: string }) => (r ? (r.profile === r.agent ? agentName(r.agent) : r.profile) : "");

export function ComparisonHistory({ initialRepo, collapsible = false }: { initialRepo?: string | null; collapsible?: boolean }) {
  const t = useT();
  const version = useStore((s) => s.comparisonHistoryVersion);
  const [open, setOpen] = useState(!collapsible);
  const [repo, setRepo] = useState(initialRepo ?? "");
  const [profile, setProfile] = useState("");
  const [outcome, setOutcome] = useState<ComparisonOutcome | "">("");
  const [pageIndex, setPageIndex] = useState(0);
  const [page, setPage] = useState<{ key: string; data: ComparisonHistoryPage } | null>(null);
  const [problem, setProblem] = useState<{ key: string; message: string } | null>(null);
  const key = JSON.stringify([repo, profile, outcome, pageIndex]);
  const result = page?.key === key ? page.data : null;
  const error = problem?.key === key ? problem.message : null;
  useEffect(() => {
    if (!inTauri || !open) return;
    let alive = true;
    void api.comparisonHistory({ repo: repo || null, profile: profile || null, outcome: outcome || null, offset: pageIndex * PAGE_SIZE }).then(
      (response) => {
        if (!alive) return;
        setPage({ key, data: response });
        setProblem(null);
      },
      (problem) => {
        if (alive) setProblem({ key, message: String(problem) });
      },
    );
    return () => {
      alive = false;
    };
  }, [open, repo, profile, outcome, pageIndex, key, version]);
  const change = (apply: () => void) => {
    apply();
    setPageIndex(0);
  };
  return (
    <section aria-label={t("compare.history")} className={cn("flex min-w-0 flex-col gap-3", collapsible && "nested-surface-3 border")}>
      {collapsible && (
        <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex items-center gap-2 text-left text-xs font-medium">
          <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground transition-transform", open && "rotate-90")} aria-hidden />
          <History className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          {t("compare.history")}
        </button>
      )}
      {open && (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-2">
            <Filter label={t("compare.historyRepository")} value={repo} onChange={(value) => change(() => setRepo(value))}>
              <option value="">{t("compare.historyAll")}</option>
              {[...new Set([...(repo ? [repo] : []), ...(page?.data.repositories ?? [])])].map((path) => (
                <option key={path} value={path}>
                  {path}
                </option>
              ))}
            </Filter>
            <Filter label={t("compare.historyProfile")} value={profile} onChange={(value) => change(() => setProfile(value))}>
              <option value="">{t("compare.historyAll")}</option>
              {[...new Set([...(profile ? [profile] : []), ...(page?.data.profiles ?? [])])].map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </Filter>
            <Filter label={t("compare.historyOutcome")} value={outcome} onChange={(value) => change(() => setOutcome(value as ComparisonOutcome | ""))}>
              <option value="">{t("compare.historyAll")}</option>
              {Object.entries(OUTCOMES).map(([value, label]) => (
                <option key={value} value={value}>
                  {t(label)}
                </option>
              ))}
            </Filter>
          </div>
          {error ? (
            <p role="alert" className="text-xs text-error">
              {error}
            </p>
          ) : inTauri && !result ? (
            <Spinner className="size-4 text-muted-foreground" aria-label={t("compare.historyLoading")} />
          ) : (
            <>
              {!result?.records.length && <p className="text-xs text-muted-foreground">{t("compare.historyEmpty")}</p>}
              {result?.records.map((record) => (
                <HistoryEntry
                  key={record.run_group}
                  record={record}
                  onDelete={() => {
                    setPageIndex(0);
                    useStore.getState().refreshComparisonHistory();
                  }}
                />
              ))}
              {(pageIndex > 0 || result?.has_more) && (
                <div className="flex justify-end gap-1">
                  <button type="button" className={BUTTON} disabled={pageIndex === 0} onClick={() => setPageIndex((index) => index - 1)}>
                    {t("compare.historyPrevious")}
                  </button>
                  <button type="button" className={BUTTON} disabled={!result?.has_more} onClick={() => setPageIndex((index) => index + 1)}>
                    {t("compare.historyNext")}
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}

function Filter({ label, value, onChange, children }: { label: string; value: string; onChange: (value: string) => void; children: React.ReactNode }) {
  return (
    <label className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
      {label}
      <select
        value={value}
        title={value || label}
        onChange={(event) => onChange(event.target.value)}
        className="h-7 min-w-0 rounded-md border px-1.5 text-foreground"
      >
        {children}
      </select>
    </label>
  );
}

function HistoryEntry({ record, onDelete }: { record: ComparisonRecord; onDelete: () => void }) {
  const t = useT();
  const reasonLabel = useId();
  const [reason, setReason] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const apply = async (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (problem) {
      setError(String(problem));
    } finally {
      setBusy(false);
    }
  };
  return (
    <article className="flex min-w-0 flex-col gap-2 border-t pt-2 text-xs">
      <div className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 grow">
          <p className="m-0 truncate font-medium" title={record.instruction || record.title}>
            {record.instruction.split("\n")[0] || record.title}
          </p>
          {record.repo_path && (
            <p className="m-0 truncate text-muted-foreground" title={record.repo_path}>
              {repoName(record.repo_path)}
            </p>
          )}
        </div>
        <span className="shrink-0 text-muted-foreground">{age(record.recorded_at)}</span>
        <button
          type="button"
          aria-label={t("compare.historyDelete")}
          title={t("compare.historyDelete")}
          disabled={busy}
          onClick={() =>
            void apply(async () => {
              await api.deleteComparison(record.run_group);
              onDelete();
            })
          }
          className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent"
        >
          <X className="size-3" aria-hidden />
        </button>
      </div>
      {record.instruction.includes("\n") && (
        <details>
          <summary className="cursor-pointer text-muted-foreground">{t("compare.historyInstruction")}</summary>
          <p className="m-0 pt-1 leading-relaxed wrap-anywhere whitespace-pre-wrap">{record.instruction}</p>
        </details>
      )}
      <ul className="m-0 flex list-none flex-col gap-1 p-0">
        {record.runs.map((run) => {
          const taken = run.session_id === record.taken_session;
          return (
            <li key={run.session_id} className="flex flex-col gap-1">
              <div className={cn("flex flex-wrap items-center gap-x-2 gap-y-1 rounded-md px-1.5 py-1 font-mono tabular", taken && "bg-working/10")}>
                <span className="flex min-w-0 grow items-center gap-1.5 font-sans">
                  {taken && <Check className="size-3 shrink-0 text-working" aria-hidden />}
                  <span className="truncate" title={runName(run)}>
                    {runName(run)}
                  </span>
                </span>
                {taken && <span className="font-sans text-working">{t("compare.historyTaken")}</span>}
                <span title={t("compare.time")}>{run.elapsed_ms > 0 ? seconds(run.elapsed_ms) : "—"}</span>
                <span title={t("compare.tokens")}>{run.tokens_available === false ? "—" : `↑${tokens(run.input_tokens)} ↓${tokens(run.output_tokens)}`}</span>
                <span title={t("compare.cost")}>{run.cost_amount !== null ? money(run.cost_amount, run.cost_currency ?? "USD") : "—"}</span>
                {run.diff_available === false ? (
                  <span className="font-sans text-muted-foreground">{t("compare.historyDiffMissing")}</span>
                ) : (
                  <span title={t("compare.changes")}>
                    <span className="text-working">+{run.added}</span> <span className="text-error">−{run.removed}</span>{" "}
                    <span className="font-sans text-muted-foreground">{t("compare.files", { count: run.files })}</span>
                  </span>
                )}
              </div>
              {run.branch && (
                <span className="flex items-center gap-1.5 px-1.5 font-mono text-muted-foreground">
                  <GitBranch className="size-3 shrink-0" aria-label={t("compare.historyBranch")} />
                  <span className="truncate" title={run.branch}>
                    {run.branch}
                  </span>
                </span>
              )}
              {run.checks?.length ? (
                <CheckResults results={settled(run.checks)} />
              ) : (
                <span className="px-1.5 text-muted-foreground">{t("compare.summaryNoChecks")}</span>
              )}
            </li>
          );
        })}
      </ul>
      {record.verdict_run && record.verdict_run !== record.taken_session && (
        <span className="text-muted-foreground">
          {t("compare.verdictChose", { run: runName(record.runs.find((r) => r.session_id === record.verdict_run)) })}
        </span>
      )}
      {record.taken_session &&
        (editing ? (
          <form
            className="flex flex-wrap gap-1"
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              void apply(async () => {
                await api.setComparisonReason(record.run_group, reason);
                setEditing(false);
                useStore.getState().refreshComparisonHistory();
              });
            }}
          >
            <label id={reasonLabel} className="flex w-full flex-col gap-1">
              {t("compare.reasonOptional")}
              <Textarea value={reason} onChange={(event) => setReason(event.target.value)} maxLength={2000} disabled={busy} />
            </label>
            <button type="submit" className={BUTTON} disabled={busy}>
              {t("compare.historySave")}
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() => {
                setEditing(false);
                setError("");
              }}
            >
              {t("sessionMenu.cancel")}
            </button>
          </form>
        ) : (
          <div aria-labelledby={record.taken_reason ? reasonLabel : undefined} className="flex items-start gap-2">
            {record.taken_reason && (
              <p className="min-w-0 grow whitespace-pre-wrap wrap-anywhere">
                <span id={reasonLabel} className="block text-muted-foreground">
                  {t("compare.reason")}
                </span>
                {record.taken_reason}
              </p>
            )}
            <button
              type="button"
              className={cn(BUTTON, "shrink-0 text-muted-foreground")}
              disabled={busy}
              onClick={() => {
                setReason(record.taken_reason ?? "");
                setEditing(true);
              }}
            >
              <Pencil className="size-3" aria-hidden />
              {t(record.taken_reason ? "compare.historyEditReason" : "compare.historyAddReason")}
            </button>
          </div>
        ))}
      {error && (
        <p role="alert" className="text-error">
          {error}
        </p>
      )}
    </article>
  );
}
