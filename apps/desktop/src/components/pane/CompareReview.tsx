import { ArrowUp, GitBranch, Play, Square } from "lucide-react";
import { useEffect, useId, useMemo, useState } from "react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { parsePatch } from "@/lib/patch";
import { invalidateVerification } from "@/state/compareChecks";
import { loadSession, useStore, type SessionView } from "@/state/store";
import { fromHistory, type TranscriptItem } from "@/state/transcript";
import { ProfileOption, Spinner } from "../icons";
import { CompareAction as Action } from "./CompareAction";
import { runName } from "./ComparisonHistory";
import { Markdown } from "./Markdown";

const BUSY = new Set(["starting", "working", "awaiting_permission", "stalled"]);
const NO_FINDINGS = /^(?:no findings|指摘なし|没有发现问题)[.!。！]?$/i;

export function CompareReview({ candidate, blocked }: { candidate: SessionView; blocked: boolean }) {
  const t = useT();
  const id = candidate.record.id;
  const profiles = useStore((s) => s.profiles);
  const sessions = useStore((s) => s.sessions);
  const reviews = useMemo(
    () =>
      Object.values(sessions)
        .filter((view) => view.record.chat && view.record.review && view.record.side_of === id)
        .reverse(),
    [sessions, id],
  );
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const profile = profiles.find((p) => p.name === choice) ?? profiles.find((p) => p.name !== candidate.record.profile) ?? profiles[0];
  const running = reviews.some((review) => BUSY.has(review.record.status));
  if (!inTauri) return null;

  const start = async () => {
    if (!profile || blocked || starting || running) return;
    setStarting(true);
    setError("");
    try {
      if (!(await api.comparisonReview(id, profile.name))) setError(t("compare.reviewNoDiff"));
    } catch (problem) {
      setError(String(problem));
    } finally {
      setStarting(false);
    }
  };

  return (
    <details className="border-t pt-2" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer rounded-md text-xs font-medium">
        {t("compare.reviewTitle")}
        {reviews.length > 0 && <span className="ml-2 font-mono text-muted-foreground tabular">{reviews.length}</span>}
      </summary>
      {open && (
        <div className="mt-2 flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            {profile && (
              <Select value={profile.name} onValueChange={setChoice} disabled={starting || running}>
                <SelectTrigger size="sm" aria-label={t("compare.reviewBy")} className="min-w-0 text-xs">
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
            <Action
              icon={starting ? <Spinner className="size-3.5" /> : <Play className="size-3.5" aria-hidden />}
              disabled={!profile || starting || running || blocked}
              onClick={() => void start()}
            >
              {t("compare.reviewStart")}
            </Action>
          </div>
          {error && (
            <p role="alert" className="m-0 text-xs whitespace-pre-wrap text-error">
              {error}
            </p>
          )}
          {reviews.map((review) => (
            <ReviewResult key={review.record.id} review={review} candidate={candidate} blocked={blocked} />
          ))}
        </div>
      )}
    </details>
  );
}

function reviewSnapshot(items: TranscriptItem[]) {
  const prompt = items.find((item) => item.kind === "user");
  if (!prompt) return "";
  return /\n~~~~diff\n(diff --git [\s\S]*?)\n~~~~(?:\n|$)/.exec(prompt.text)?.[1] ?? "";
}

function readRevision(key: string) {
  try {
    return Number(localStorage.getItem(key)) || 0;
  } catch {
    return 0;
  }
}

function revisionStatus(items: TranscriptItem[], startedAt: number, working: boolean) {
  const at = items.findIndex((item) => item.kind === "user" && (item.at ?? 0) >= startedAt);
  const end = at < 0 ? undefined : items.slice(at + 1).find((item) => item.kind === "stats" || item.kind === "user");
  if (!end) return working ? "compare.revisionWorking" : "compare.revisionFailed";
  return end.kind === "stats" && !end.error && end.stopReason === "end_turn" ? "compare.revisionDone" : "compare.revisionFailed";
}

function ReviewResult({ review, candidate, blocked }: { review: SessionView; candidate: SessionView; blocked: boolean }) {
  const t = useT();
  const id = review.record.id;
  const candidateId = candidate.record.id;
  const running = BUSY.has(review.record.status);
  const [items, setItems] = useState<TranscriptItem[]>();
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const revisionKey = `plyfold.compare.revision.${id}`;
  const [revision, setRevision] = useState(() => readRevision(revisionKey));
  const candidateHistoryReady = candidate.historyLoaded;
  useEffect(() => {
    if (running) return;
    let current = true;
    void api.sessionHistory(id).then(
      (history) => {
        if (current) setItems(fromHistory(history).items);
      },
      (problem) => {
        if (current) setError(String(problem));
      },
    );
    return () => {
      current = false;
    };
  }, [id, running, review.record.status, review.record.updated_at]);
  useEffect(() => {
    if (!revision || candidateHistoryReady) return;
    void loadSession(candidateId).catch((problem) => setError(String(problem)));
  }, [candidateHistoryReady, candidateId, revision]);
  const answer = (items ?? [])
    .flatMap((item) => (item.kind === "agent" ? [item.text] : []))
    .join("\n")
    .trim();
  const end = (items ?? []).findLast((item) => item.kind === "stats");
  const complete = end?.stopReason === "end_turn" && !end.error && !!answer;
  const diff = useMemo(() => reviewSnapshot(items ?? []), [items]);
  const working = candidate.transcript.inTurn || BUSY.has(candidate.record.status);
  const state = revision && candidateHistoryReady ? revisionStatus(candidate.transcript.items, revision, working) : "compare.revisionWorking";
  const canRevise = complete && !NO_FINDINGS.test(answer) && (!revision || state === "compare.revisionFailed");

  const revise = async () => {
    if (blocked || sending || !canRevise || !candidate.record.worktree_path) return;
    setSending(true);
    setError("");
    try {
      await loadSession(candidateId);
      const store = useStore.getState();
      const current = store.sessions[candidateId];
      if (!current?.record.worktree_path || current.transcript.inTurn || BUSY.has(current.record.status)) {
        setError(t("compare.reviewCandidateBusy"));
        return;
      }
      const at = Date.now();
      const problem = await store.sendPrompt(candidateId, t("compare.revisionInstruction", { findings: answer }));
      if (problem) {
        setError(problem);
        return;
      }
      if (current.record.run_group) invalidateVerification(current.record.run_group, candidateId);
      setRevision(at);
      try {
        localStorage.setItem(revisionKey, String(at));
      } catch {
        /* Keep the link for this app run. */
      }
    } catch (problem) {
      setError(String(problem));
    } finally {
      setSending(false);
    }
  };
  return (
    <section aria-label={t("compare.reviewFor", { profile: runName(review.record) })} className="flex min-w-0 flex-col gap-2 border-t pt-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium">{runName(review.record)}</span>
        {running && (
          <>
            <span role="status" className="flex items-center gap-1 text-muted-foreground">
              <Spinner className="size-3.5" />
              {t(review.record.status === "stalled" ? "compare.summaryStalled" : "compare.reviewWorking")}
            </span>
            {review.record.status !== "starting" && (
              <Action icon={<Square className="size-3.5" aria-hidden />} onClick={() => void api.cancel(id).catch((problem) => setError(String(problem)))}>
                {t("compare.checksStop")}
              </Action>
            )}
          </>
        )}
        {!running && items && !complete && (
          <span role="status" className="text-error">
            {end?.error || t("compare.reviewFailed")}
          </span>
        )}
        {revision > 0 && (
          <span role="status" className="text-muted-foreground">
            {t(state)}
          </span>
        )}
      </div>
      {!running && answer && <Markdown text={answer} />}
      {diff && <ReviewedDiff patch={diff} answer={answer} />}
      {error && (
        <p role="alert" className="m-0 text-xs whitespace-pre-wrap text-error">
          {error}
        </p>
      )}
      {!running && complete && (
        <div className="flex flex-wrap items-center gap-2">
          {canRevise && (
            <Action
              icon={sending ? <Spinner className="size-3.5" /> : <ArrowUp className="size-3.5" aria-hidden />}
              disabled={blocked || sending || !candidate.record.worktree_path}
              onClick={() => void revise()}
            >
              {t("compare.revisionSend")}
            </Action>
          )}
          {revision > 0 && candidate.record.worktree_path && (
            <Action icon={<GitBranch className="size-3.5" aria-hidden />} onClick={() => useStore.getState().openDiff(candidateId, "session")}>
              {t("compare.revisionDiff")}
            </Action>
          )}
        </div>
      )}
    </section>
  );
}

function ReviewedDiff({ patch, answer }: { patch: string; answer: string }) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  const files = useMemo(() => parsePatch(patch), [patch]);
  const references = files.flatMap((file, index) => (answer.includes(`${file.path}:`) ? [{ file, index }] : []));
  return (
    <>
      {references.length > 0 && (
        <div className="flex flex-wrap gap-2 text-xs">
          {references.map(({ file, index }) => (
            <a
              key={index}
              href={`#${id}-${index}`}
              onClick={(event) => {
                event.preventDefault();
                setOpen(true);
                requestAnimationFrame(() => {
                  const file = document.getElementById(`${id}-${index}`);
                  file?.focus({ preventScroll: true });
                  file?.scrollIntoView({ block: "nearest" });
                });
              }}
              className="max-w-full font-mono break-all underline underline-offset-2"
            >
              {file.path}
            </a>
          ))}
        </div>
      )}
      <details open={open} onToggle={(event) => setOpen(event.currentTarget.open)} className="text-xs">
        <summary className="cursor-pointer rounded-md text-muted-foreground">{t("compare.reviewSnapshot")}</summary>
        {open && (
          <div className="mt-2 max-h-96 overflow-auto rounded-md border">
            {files.length ? (
              files.map((file, index) => (
                <section id={`${id}-${index}`} key={index} tabIndex={-1} className="border-b p-2 last:border-b-0">
                  <h4 className="m-0 mb-1 font-mono break-all">{file.path}</h4>
                  <pre className="m-0">
                    {file.lines.map((line, index) => (
                      <span key={index} className={line.kind === "add" ? "text-working" : line.kind === "del" ? "text-error" : undefined}>
                        {line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "ctx" ? " " : ""}
                        {line.text}
                        {"\n"}
                      </span>
                    ))}
                  </pre>
                </section>
              ))
            ) : (
              <pre className="m-0 p-2">{patch}</pre>
            )}
          </div>
        )}
      </details>
    </>
  );
}
