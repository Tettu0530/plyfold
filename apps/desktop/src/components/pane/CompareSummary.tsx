import { CircleAlert, GitBranch, List, Play, Square } from "lucide-react";
import { useEffect, useState } from "react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { summaryFindings } from "@/lib/compareSummary";
import type { ComparisonSummary, VerifyResult } from "@/lib/types";
import { loadSession, useStore, type SessionView } from "@/state/store";
import { ProfileOption, Spinner } from "../icons";
import { CompareAction as Action } from "./CompareAction";

const KIND_LABEL = {
  common: "compare.summaryCommon",
  differences: "compare.summaryDifferences",
  tests: "compare.summaryTests",
  tradeoffs: "compare.summaryTradeoffs",
} as const;
type Candidate = ComparisonSummary["candidates"][number];

export function CompareSummary({
  group,
  members,
  checks,
  blocked,
}: {
  group: string;
  members: SessionView[];
  checks: Record<string, VerifyResult[]>;
  blocked: boolean;
}) {
  const t = useT();
  const profiles = useStore((s) => s.profiles);
  const saved = useStore((s) => s.comparisonSummaries[group]);
  const view = useStore((s) => (saved ? s.sessions[saved.session_id] : undefined));
  const [choice, setChoice] = useState<string>();
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const reviewProfile = profiles.find((p) => p.name === choice) ?? profiles.find((p) => !members.some((m) => m.record.profile === p.name)) ?? profiles[0];
  const sessionId = view?.record.trashed_at ? undefined : view?.record.id;
  const historyLoaded = view?.historyLoaded;
  const status = view?.record.status;
  const working = !!sessionId && (status === "starting" || status === "working" || status === "stalled" || status === "awaiting_permission");
  const findings = saved && view && sessionId && !working ? summaryFindings(view.transcript.items, saved.candidates.length) : [];

  useEffect(() => {
    if (!sessionId || historyLoaded) return;
    void loadSession(sessionId).catch((problem) => setError(String(problem)));
  }, [sessionId, historyLoaded]);

  if (!inTauri || (members.length < 2 && !saved)) return null;

  const generate = async () => {
    if (!reviewProfile || starting || working || blocked || members.length < 2) return;
    setStarting(true);
    setError("");
    try {
      const id = members[0].record.id;
      if (!members[0].historyLoaded) await loadSession(id).catch(() => {});
      const first = useStore.getState().sessions[id]?.transcript.items.find((item) => item.kind === "user");
      const results = Object.fromEntries(Object.entries(checks).map(([id, results]) => [id, results.map((r) => [r.command, r.status] as [string, string])]));
      const summary = await api.compareSummary(group, reviewProfile.name, first?.text ?? "", results);
      useStore.getState().setComparisonSummary(group, summary);
    } catch (problem) {
      setError(String(problem));
    } finally {
      setStarting(false);
    }
  };
  const label = (candidate: Candidate, number: number) => t("compare.summaryCandidate", { number, profile: candidate.profile });
  const canOpenDiff = (candidate: Candidate) =>
    candidate.diff !== "unavailable" &&
    members.some((member) => member.record.id === candidate.session_id && member.record.worktree_path && member.record.branch === candidate.branch);
  const warn = saved?.candidates.some((c) => c.diff === "partial" || !canOpenDiff(c) || c.failed || !c.has_checks);
  return (
    <section aria-label={t("compare.summary")} className="flex flex-col gap-2 nested-surface-3 border">
      <div className="flex flex-wrap items-center gap-2">
        <List className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="text-xs font-medium">{t("compare.summary")}</span>
        {reviewProfile && (
          <Select value={reviewProfile.name} onValueChange={setChoice} disabled={starting || working}>
            <SelectTrigger size="sm" aria-label={t("compare.summaryBy")} className="min-w-0 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="start">
              {profiles.map((p) => (
                <SelectItem key={p.name} value={p.name}>
                  <ProfileOption profile={p} />
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <span className="grow" />
        {sessionId && working ? (
          <Action icon={<Square className="size-3.5" aria-hidden />} onClick={() => void api.cancel(sessionId).catch((problem) => setError(String(problem)))}>
            {t("compare.checksStop")}
          </Action>
        ) : (
          <Action
            icon={starting ? <Spinner className="size-3.5" /> : <Play className="size-3.5" aria-hidden />}
            onClick={() => void generate()}
            disabled={blocked || starting || !reviewProfile || members.length < 2}
            title={blocked ? t("compare.summaryBusy") : undefined}
          >
            {t(saved ? "compare.summaryAgain" : "compare.summaryGenerate")}
          </Action>
        )}
      </div>
      {(starting || working || (sessionId && !historyLoaded && !error)) && (
        <p role="status" className="m-0 flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          {t(view?.record.status === "stalled" ? "compare.summaryStalled" : "compare.summaryWorking")}
        </p>
      )}
      {!starting && !working && saved && !error && (!sessionId || historyLoaded) && !findings.length && (
        <p role="status" className="m-0 flex items-center gap-2 text-xs text-muted-foreground">
          <CircleAlert className="size-3.5 shrink-0" aria-hidden />
          {t("compare.summaryUnavailable")}
        </p>
      )}
      {error && (
        <p role="alert" className="m-0 flex items-start gap-2 text-xs text-error">
          <CircleAlert className="size-3.5 shrink-0" aria-hidden />
          {error}
        </p>
      )}
      {saved && findings.length > 0 && (
        <>
          <p className="m-0 border-t pt-2 text-xs text-muted-foreground">{t("compare.summaryGenerated")}</p>
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {findings.map(({ kind, text, candidates }, index) => (
              <li key={index} className="flex flex-col gap-1">
                <span className="text-xs font-medium">{t(KIND_LABEL[kind])}</span>
                <p className="m-0 text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">{text}</p>
                <div className="flex flex-wrap gap-1">
                  {candidates.map((number) => {
                    const candidate = saved.candidates[number - 1];
                    const available = canOpenDiff(candidate);
                    return (
                      <Action
                        key={number}
                        icon={<GitBranch className="size-3.5 shrink-0" aria-hidden />}
                        onClick={() => useStore.getState().openDiff(candidate.session_id, "session")}
                        disabled={!available}
                        title={available ? (candidate.branch ?? undefined) : t("compare.summaryDiffUnavailable")}
                      >
                        <span className="truncate">{t("compare.summaryOpenDiff", { candidate: label(candidate, number) })}</span>
                      </Action>
                    );
                  })}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {saved && warn && !starting && !working && (
        <details className="border-t pt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">{t("compare.summaryCoverage")}</summary>
          <ul className="m-0 flex list-none flex-col gap-2 px-0 pt-2">
            {saved.candidates.map((c, index) => {
              const messages = [
                c.diff === "partial" && t("compare.summaryPartial"),
                !canOpenDiff(c) && t("compare.summaryDiffUnavailable"),
                c.failed && t("compare.summaryCandidateFailed"),
                !c.has_checks && t("compare.summaryNoChecks"),
              ].filter(Boolean);
              return messages.length ? (
                <li key={c.session_id}>
                  <span className="font-medium">{label(c, index + 1)}</span>
                  <ul className="m-0 list-none p-0">
                    {messages.map((message) => (
                      <li key={String(message)}>{message}</li>
                    ))}
                  </ul>
                </li>
              ) : null;
            })}
          </ul>
        </details>
      )}
    </section>
  );
}
