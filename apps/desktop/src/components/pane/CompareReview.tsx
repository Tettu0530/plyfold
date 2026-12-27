import { useProfilesOf } from "@/state/store/links";
import { ArrowUp, GitBranch, Play, Square } from "lucide-react";
import { memo, useEffect, useId, useMemo, useState } from "react";

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { parsePatch, type PatchLine } from "@/lib/patch";
import type { CandidateEvidence, SessionRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useVirtualRange } from "@/lib/virtual";
import { restoreTranscript, loadSession, useStore } from "@/state/store";
import type { TranscriptItem } from "@/state/transcript";
import { ProfileOption, Spinner } from "../icons";
import { CompareAction as Action } from "./CompareAction";
import { runName } from "./ComparisonHistory";
import { Markdown } from "./Markdown";

const BUSY = new Set(["starting", "working", "awaiting_permission", "stalled"]);
const NO_FINDINGS = /^(?:no findings|指摘なし|没有发现问题)[.!。！]?$/i;

export const CompareReview = memo(function CompareReview({
  candidate,
  blocked,
  evidence,
  onEvidenceChanged,
}: {
  candidate: SessionRecord;
  blocked: boolean;
  evidence?: CandidateEvidence;
  onEvidenceChanged: () => void;
}) {
  const t = useT();
  const id = candidate.id;
  const profiles = useProfilesOf(id);
  const records = useStore((s) => s.records);
  const reviews = useMemo(
    () =>
      Object.values(records)
        .filter((record) => record.chat && record.review && record.side_of === id)
        .reverse(),
    [records, id],
  );
  const [open, setOpen] = useState(false);
  const [choice, setChoice] = useState("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const profile = profiles.find((p) => p.name === choice) ?? profiles.find((p) => p.name !== candidate.profile) ?? profiles[0];
  const running = reviews.some((review) => BUSY.has(review.status));
  if (!inTauri) return null;

  const start = async () => {
    if (!profile || blocked || starting || running) return;
    setStarting(true);
    setError("");
    try {
      if (!(await api.comparisonReview(id, profile.name))) setError(t("compare.reviewNoDiff"));
      else onEvidenceChanged();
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
            <ReviewResult
              key={review.id}
              review={review}
              candidate={candidate}
              blocked={blocked}
              revision={evidence?.revision}
              reviewedRevision={evidence?.reviews[review.id]}
              onEvidenceChanged={onEvidenceChanged}
            />
          ))}
        </div>
      )}
    </details>
  );
});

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

function ReviewResult({
  review,
  candidate,
  blocked,
  revision: candidateRevision,
  reviewedRevision,
  onEvidenceChanged,
}: {
  review: SessionRecord;
  candidate: SessionRecord;
  blocked: boolean;
  revision?: string | null;
  reviewedRevision?: string;
  onEvidenceChanged: () => void;
}) {
  const t = useT();
  const id = review.id;
  const candidateId = candidate.id;
  const running = BUSY.has(review.status);
  const [items, setItems] = useState<TranscriptItem[]>();
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const revisionKey = `plyfold.compare.revision.${id}`;
  const [revision, setRevision] = useState(() => readRevision(revisionKey));
  const candidateView = useStore((s) => (revision ? s.sessions[candidateId] : undefined));
  const candidateHistoryReady = candidateView?.historyLoaded;
  useEffect(() => {
    if (running) return;
    let current = true;
    void restoreTranscript(id).then(
      (restored) => {
        if (current) setItems(restored.transcript.items);
      },
      (problem) => {
        if (current) setError(String(problem));
      },
    );
    return () => {
      current = false;
    };
  }, [id, running, review.status, review.updated_at]);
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
  const working = candidateView?.transcript.inTurn || BUSY.has(candidate.status);
  const state = revision && candidateView?.historyLoaded ? revisionStatus(candidateView.transcript.items, revision, working) : "compare.revisionWorking";
  const currentReview = !!candidateRevision && candidateRevision === reviewedRevision;
  const canRevise = complete && currentReview && !NO_FINDINGS.test(answer) && (!revision || state === "compare.revisionFailed");

  const revise = async () => {
    if (blocked || sending || !canRevise || !candidate.worktree_path) return;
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
      if ((await api.comparisonRevision(candidateId)) !== reviewedRevision) {
        onEvidenceChanged();
        setError(t("compare.reviewStale"));
        return;
      }
      const at = Date.now();
      const problem = await store.sendPrompt(candidateId, t("compare.revisionInstruction", { findings: answer }));
      if (problem) {
        setError(problem);
        return;
      }
      onEvidenceChanged();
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
    <section aria-label={t("compare.reviewFor", { profile: runName(review) })} className="flex min-w-0 flex-col gap-2 border-t pt-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium">{runName(review)}</span>
        {running && (
          <>
            <span role="status" className="flex items-center gap-1 text-muted-foreground">
              <Spinner className="size-3.5" />
              {t(review.status === "stalled" ? "compare.summaryStalled" : "compare.reviewWorking")}
            </span>
            {review.status !== "starting" && (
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
        {!running && complete && !currentReview && (
          <span role="status" className="text-muted-foreground">
            {t(candidateRevision && reviewedRevision ? "compare.reviewStale" : "compare.evidenceUnavailable")}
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
              disabled={blocked || sending || !candidate.worktree_path}
              onClick={() => void revise()}
            >
              {t("compare.revisionSend")}
            </Action>
          )}
          {revision > 0 && candidate.worktree_path && (
            <Action icon={<GitBranch className="size-3.5" aria-hidden />} onClick={() => useStore.getState().openDiff(candidateId, "session")}>
              {t("compare.revisionDiff")}
            </Action>
          )}
        </div>
      )}
    </section>
  );
}

type ReviewRow = { kind: "header"; fileIndex: number; path: string } | { kind: "line"; line: PatchLine };

const REVIEW_HEADER_HEIGHT = 28;
const REVIEW_LINE_HEIGHT = 20;
const REVIEW_VIRTUAL_THRESHOLD = 80;

function ReviewedDiff({ patch, answer }: { patch: string; answer: string }) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [jumpTarget, setJumpTarget] = useState<{ fileIndex: number; seq: number } | null>(null);
  const files = useMemo(() => parsePatch(patch), [patch]);
  const references = useMemo(() => files.flatMap((file, index) => (answer.includes(`${file.path}:`) ? [{ file, index }] : [])), [files, answer]);

  const { rows, heights, fileRowIndex } = useMemo(() => {
    const out: ReviewRow[] = [];
    const h: number[] = [];
    const indexMap: number[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      indexMap.push(out.length);
      out.push({ kind: "header", fileIndex: i, path: file.path });
      h.push(REVIEW_HEADER_HEIGHT);
      for (const line of file.lines) {
        out.push({ kind: "line", line });
        h.push(REVIEW_LINE_HEIGHT);
      }
    }
    return { rows: out, heights: h, fileRowIndex: indexMap };
  }, [files]);

  const { start, end, topSpacer, bottomSpacer, offsetOf } = useVirtualRange({
    scrollEl,
    count: open ? rows.length : 0,
    itemHeight: REVIEW_LINE_HEIGHT,
    itemHeights: rows.length > REVIEW_VIRTUAL_THRESHOLD ? heights : undefined,
    overscan: 20,
    threshold: REVIEW_VIRTUAL_THRESHOLD,
    fallbackHeight: 384,
  });

  useEffect(() => {
    if (!open || !scrollEl || !jumpTarget) return;
    const rowIdx = fileRowIndex[jumpTarget.fileIndex];
    if (rowIdx == null) return;
    scrollEl.scrollTop = offsetOf(rowIdx);
    const frame = requestAnimationFrame(() => {
      const el = document.getElementById(`${id}-${jumpTarget.fileIndex}`);
      el?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, scrollEl, jumpTarget, fileRowIndex, offsetOf, id]);

  const visible = start === 0 && end === rows.length ? rows : rows.slice(start, end);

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
                setJumpTarget((prev) => ({ fileIndex: index, seq: (prev?.seq ?? 0) + 1 }));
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
          <div ref={setScrollEl} className="mt-2 max-h-96 overflow-auto rounded-md border font-mono leading-5">
            {rows.length ? (
              <div className="min-w-max">
                {topSpacer > 0 && <div aria-hidden style={{ height: topSpacer }} />}
                {visible.map((row, offset) => {
                  const idx = start + offset;
                  if (row.kind === "header") {
                    return (
                      <h4
                        key={`h-${row.fileIndex}`}
                        id={`${id}-${row.fileIndex}`}
                        tabIndex={-1}
                        className={cn("m-0 flex h-7 items-center bg-card/60 px-2 font-mono font-medium whitespace-pre", row.fileIndex > 0 && "border-t")}
                      >
                        {row.path}
                      </h4>
                    );
                  }
                  const { line } = row;
                  return (
                    <div
                      key={`l-${idx}`}
                      className={cn("h-5 px-2 whitespace-pre", line.kind === "add" ? "text-working" : line.kind === "del" ? "text-error" : undefined)}
                    >
                      {line.kind === "add" ? "+" : line.kind === "del" ? "-" : line.kind === "ctx" ? " " : ""}
                      {line.text}
                    </div>
                  );
                })}
                {bottomSpacer > 0 && <div aria-hidden style={{ height: bottomSpacer }} />}
              </div>
            ) : (
              <pre className="m-0 p-2">{patch}</pre>
            )}
          </div>
        )}
      </details>
    </>
  );
}
