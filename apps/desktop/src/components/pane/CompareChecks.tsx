// Verification commands in a comparison: pick or type commands, run them in every candidate's worktree, and show each
// one's status, duration and output next to the usual numbers (a pass is evidence, not a verdict)
import { useVisible } from "@/lib/visibility";
import { Ban, Check, CircleAlert, CircleSlash, Clock, Hourglass, ListChecks, Play, Square, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";

import { Input } from "@/components/ui/input";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { setCheckLimit } from "@/lib/checkSlots";
import { parseCommands, ran, settled } from "@/lib/checks";
import { seconds } from "@/lib/format";
import type { CandidateEvidence, CheckReport, VerifyResult, RepoSettings } from "@/lib/types";
import { cn } from "@/lib/utils";
import { stopVerification, useVerification, verifyComparison, type Verification } from "@/state/compareChecks";
import { useStore, type SessionView } from "@/state/store";
import { Spinner } from "../icons";

interface CompareChecks extends Verification {
  evidence: Record<string, CandidateEvidence>;
  refreshEvidence: () => void;
  commands: string[];
  selected: Set<string>;
  toggle: (command: string) => void;
  add: (text: string) => void;
  remove: (command: string) => void;
  run: () => void;
  stop: () => void;
  /** Whether the next run goes one command at a time, for timings that compare */
  serialNext: boolean;
  setSerialNext: (serial: boolean) => void;
}

export function currentResults(evidence: CandidateEvidence | undefined): VerifyResult[] {
  return evidence?.revision && evidence.checks?.revision === evidence.revision ? settled(evidence.checks.results) : [];
}

/** The repository's verification commands, which of them are picked, and the results of running them per session */
export function useCompareChecks(group: string, repo: string | null, members: SessionView[], active: boolean): CompareChecks {
  const [settings, setSettings] = useState<RepoSettings | null>(null);
  /** Checks from the repository's .plyfold.yaml, used while Settings lists none */
  const [fileChecks, setFileChecks] = useState<string[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [serialNext, setSerialNext] = useState(false);
  const limit = useStore((s) => s.settings.max_parallel_checks ?? 2);
  useEffect(() => setCheckLimit(limit), [limit]);
  const verification = useVerification(group);
  const [evidence, setEvidence] = useState<Record<string, CandidateEvidence>>({});
  const [refresh, setRefresh] = useState(0);
  const refreshEvidence = useCallback(() => setRefresh((value) => value + 1), []);
  const diffVersion = useStore((s) => s.diffVersion);
  const candidateStates = JSON.stringify(members.map(({ record }) => [record.id, record.status]));
  // Polling refreshes what is on screen: none while the tab is behind another or the window is hidden
  const visible = useVisible();
  const working = (JSON.parse(candidateStates) as [string, string][]).some(
    ([, status]) => status === "starting" || status === "working" || status === "awaiting_permission",
  );
  useEffect(() => {
    if (!inTauri || !active || !visible) return;
    const candidates = JSON.parse(candidateStates) as [string, string][];
    if (!candidates.length) return;
    let alive = true;
    let request = 0;
    const reload = async () => {
      const version = ++request;
      const entries = await Promise.all(
        candidates.map(async ([id]) => {
          try {
            return [[id, await api.candidateEvidence(id)] as const];
          } catch {
            return [];
          }
        }),
      );
      if (alive && version === request) setEvidence(Object.fromEntries(entries.flat()));
    };
    void reload();
    window.addEventListener("focus", reload);
    // Evidence only changes while a candidate works; idle candidates are read once (and on focus)
    const timer = working ? setInterval(reload, 15_000) : undefined;
    return () => {
      alive = false;
      window.removeEventListener("focus", reload);
      clearInterval(timer);
    };
  }, [visible, working, active, candidateStates, diffVersion, refresh, verification.running]);

  useEffect(() => {
    if (!inTauri || !repo) return;
    let alive = true;
    // Checks saved in Settings come first; without any, the repository's .plyfold.yaml supplies them
    void Promise.all([api.listRepos(), api.repoFileConfig(repo).catch(() => null)]).then(
      ([all, file]) => {
        const mine = all.find((r) => r.path === repo)?.settings;
        if (!alive) return;
        setSettings(mine ?? null);
        setFileChecks(file?.checks ?? []);
        setSelected(new Set(mine?.checks?.length ? mine.checks : (file?.checks ?? [])));
      },
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [repo]);

  const commands = settings?.checks?.length ? settings.checks : fileChecks;
  const save = useCallback(
    (checks: string[]) => {
      if (!repo) return;
      const next: RepoSettings = { ...(settings ?? { name: "", setup: "", copy: [], allow: [], review: "", reviewer: "", checks: [] }), checks };
      setSettings(next);
      void api.saveRepoSettings(repo, next).catch(() => {});
    },
    [repo, settings],
  );

  const toggle = (command: string) =>
    setSelected((s) => {
      const next = new Set(s);
      if (!next.delete(command)) next.add(command);
      return next;
    });
  const add = (text: string) => {
    const added = parseCommands(text).filter((c) => !commands.includes(c));
    if (added.length === 0) return;
    save([...commands, ...added]);
    setSelected((s) => new Set([...s, ...added]));
  };
  const remove = (command: string) => {
    save(commands.filter((c) => c !== command));
    setSelected((s) => {
      const next = new Set(s);
      next.delete(command);
      return next;
    });
  };

  const run = () =>
    verifyComparison(
      group,
      members.map((m) => m.record.id),
      commands.filter((c) => selected.has(c)),
      serialNext,
    );
  const stop = () => stopVerification(group);

  return {
    commands,
    selected,
    ...verification,
    evidence,
    refreshEvidence,
    toggle,
    add,
    remove,
    run,
    stop,
    serialNext,
    setSerialNext,
  };
}

export function ChecksBar({ checks, busy }: { checks: CompareChecks; busy: boolean }) {
  const t = useT();
  const [text, setText] = useState("");
  const picked = checks.commands.filter((c) => checks.selected.has(c)).length;
  const submit = () => {
    checks.add(text);
    setText("");
  };
  return (
    <div className="flex flex-col gap-2 nested-surface-3 border">
      <div className="flex flex-wrap items-center gap-2">
        <ListChecks className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="text-xs font-medium">{t("compare.checks")}</span>
        <span className="grow" />
        {checks.running ? (
          <button type="button" onClick={checks.stop} className="flex h-7 items-center gap-1.5 rounded-lg border border-input px-2 text-xs hover:bg-accent">
            <Square className="size-3.5" aria-hidden />
            {t("compare.checksStop")}
          </button>
        ) : (
          <button
            type="button"
            onClick={checks.run}
            disabled={busy || picked === 0}
            title={busy ? t("compare.checksBusy") : undefined}
            className="flex h-7 items-center gap-1.5 rounded-lg border border-input px-2 text-xs hover:bg-accent disabled:pointer-events-none disabled:opacity-40"
          >
            <Play className="size-3.5" aria-hidden />
            {t("compare.checksRun")}
          </button>
        )}
      </div>
      {checks.commands.length === 0 ? (
        <p className="m-0 text-xs leading-relaxed text-muted-foreground">{t("compare.checksNone")}</p>
      ) : (
        <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
          {checks.commands.map((c) => (
            <li key={c} className="flex min-w-0 items-center gap-2 text-xs">
              <label className="flex min-w-0 grow cursor-pointer items-center gap-2">
                <input
                  type="checkbox"
                  checked={checks.selected.has(c)}
                  disabled={checks.running}
                  onChange={() => checks.toggle(c)}
                  className="size-3.5 shrink-0"
                />
                <code className="min-w-0 truncate font-mono">{c}</code>
              </label>
              <button
                type="button"
                aria-label={t("compare.checksRemove")}
                title={t("compare.checksRemove")}
                disabled={checks.running}
                onClick={() => checks.remove(c)}
                className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
              >
                <X className="size-3" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <Input
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t("compare.checksPlaceholder")}
          aria-label={t("compare.checks")}
          spellCheck={false}
          className="h-7 min-w-0 grow font-mono text-xs"
        />
        <button
          type="submit"
          disabled={text.trim() === ""}
          className="h-7 shrink-0 rounded-lg border border-input px-2 text-xs hover:bg-accent disabled:pointer-events-none disabled:opacity-40"
        >
          {t("compare.checksAdd")}
        </button>
      </form>
      <label className="flex w-fit cursor-pointer items-center gap-2 text-xs" title={t("compare.checksSerialDetail")}>
        <input
          type="checkbox"
          checked={checks.running ? checks.serial : checks.serialNext}
          disabled={checks.running}
          onChange={(e) => checks.setSerialNext(e.target.checked)}
          className="size-3.5 shrink-0"
        />
        {t("compare.checksSerial")}
      </label>
      <p className="m-0 text-xs leading-relaxed text-muted-foreground">{t("compare.checksHint")}</p>
    </div>
  );
}

const LABEL = {
  passed: "compare.checkPassed",
  failed: "compare.checkFailed",
  timeout: "compare.checkTimeout",
  interrupted: "compare.checkInterrupted",
  not_run: "compare.checkNotRun",
  queued: "compare.checkQueued",
  canceled: "compare.checkCanceled",
} as const;

function StatusMark({ status, className }: { status: VerifyResult["status"]; className?: string }) {
  if (status === "passed") return <Check className={cn("text-working", className)} aria-hidden />;
  if (status === "failed") return <CircleAlert className={cn("text-error", className)} aria-hidden />;
  if (status === "timeout") return <Clock className={cn("text-error", className)} aria-hidden />;
  if (status === "queued") return <Hourglass className={cn("text-muted-foreground", className)} aria-hidden />;
  return <Ban className={cn("text-muted-foreground", className)} aria-hidden />;
}

/** Tests counted by a plugin's report, beside the command */
function ReportCounts({ report }: { report: CheckReport }) {
  const t = useT();
  return (
    <span className="flex shrink-0 items-center gap-2 font-mono tabular text-muted-foreground" title={t("compare.reportBy", { name: report.name })}>
      <span className="flex items-center gap-0.5" aria-label={t("compare.reportPassed", { count: report.passed })}>
        <Check className="size-3" aria-hidden />
        {report.passed}
      </span>
      {report.failed > 0 && (
        <span className="flex items-center gap-0.5 text-error" aria-label={t("compare.reportFailed", { count: report.failed })}>
          <CircleAlert className="size-3" aria-hidden />
          {report.failed}
        </span>
      )}
      {report.skipped > 0 && (
        <span className="flex items-center gap-0.5" aria-label={t("compare.reportSkipped", { count: report.skipped })}>
          <CircleSlash className="size-3" aria-hidden />
          {report.skipped}
        </span>
      )}
    </span>
  );
}

/** The failing tests a report found: name, where, and the first line of why */
function ReportFailures({ report }: { report: CheckReport }) {
  const t = useT();
  return (
    <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label={t("compare.reportFailures")}>
      {report.failures.map((f, i) => (
        <li key={`${f.name}-${i}`} className="flex min-w-0 flex-col rounded-md bg-muted/50 px-2 py-1">
          <span className="flex min-w-0 items-center gap-2">
            <CircleAlert className="size-3 shrink-0 text-error" aria-hidden />
            <code className="min-w-0 truncate font-mono">{f.name}</code>
            {f.file && (
              <code className="ml-auto shrink-0 font-mono text-muted-foreground">
                {f.file}
                {f.line !== null && `:${f.line}`}
              </code>
            )}
          </span>
          {f.message && <span className="pl-5 [overflow-wrap:anywhere] text-muted-foreground">{f.message}</span>}
        </li>
      ))}
    </ul>
  );
}

/** A run's results: one line per command (status, duration), with its output behind it */
export function CheckResults({ results, current, historical = false }: { results: VerifyResult[]; current?: string; historical?: boolean }) {
  const t = useT();
  if (results.length === 0 && !current) return null;
  return (
    <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs" aria-label={t("compare.checks")}>
      {results
        .filter((result) => result.command !== current)
        .map((r) => (
          <li key={r.command}>
            <details className="group">
              <summary className="flex cursor-pointer list-none items-center gap-2 rounded-md px-1 py-0.5 hover:bg-accent [&::-webkit-details-marker]:hidden">
                <StatusMark status={r.status} className={cn("size-3.5 shrink-0", historical && "text-muted-foreground")} />
                <code className="min-w-0 grow truncate font-mono">{r.command}</code>
                <span
                  className={cn(
                    "shrink-0",
                    historical
                      ? "text-muted-foreground"
                      : r.status === "passed"
                        ? "text-working"
                        : r.status === "failed" || r.status === "timeout"
                          ? "text-error"
                          : "text-muted-foreground",
                  )}
                >
                  {t(LABEL[r.status])}
                </span>
                {r.report && <ReportCounts report={r.report} />}
                {ran(r) && <span className="shrink-0 font-mono tabular text-muted-foreground">{seconds(r.duration_ms)}</span>}
              </summary>
              {ran(r) && (
                <div className="flex flex-col gap-1 px-1 pt-1 pb-1.5">
                  <span className="text-muted-foreground">
                    {r.exit_code !== null && t("compare.checkExit", { code: r.exit_code })} {r.truncated && t("compare.checkTruncated")}
                  </span>
                  {r.report && r.report.failures.length > 0 && <ReportFailures report={r.report} />}
                  <pre className="m-0 max-h-60 overflow-auto rounded-md bg-muted/50 p-2 font-mono text-[11px] leading-snug whitespace-pre-wrap">
                    {r.output === "" ? t("compare.checkNoOutput") : r.output}
                  </pre>
                </div>
              )}
            </details>
          </li>
        ))}
      {current && (
        <li className="flex items-center gap-2 px-1 py-0.5 text-muted-foreground">
          <Spinner className="size-3.5 shrink-0" />
          <code className="min-w-0 grow truncate font-mono">{current}</code>
          <span className="shrink-0">{t("compare.checkRunning")}</span>
        </li>
      )}
    </ul>
  );
}
