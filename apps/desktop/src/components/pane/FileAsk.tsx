// Asking a session's agent about lines of a file: the bar shown for picked lines, the queue of remarks and its send
// button, and the find bar of the file view.

import { ChevronDown, ChevronUp, MessageCircleQuestionMark, ScanEye, Send, TextQuote, Trash2, Wrench, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { formatFinding, type DiffSide } from "@/lib/diffAnnotations";
import { PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import { lineRange, quoteBlock } from "@/lib/lineQuote";
import { cn } from "@/lib/utils";
import { addFileRemark, removeFileRemark, removeFileRemarks, setFileRemarkNote, useFileRemarks, type FileRemark, type RemarkIntent } from "@/state/fileRemarks";
import { paneOf } from "@/state/paneTabs";
import { loadSession, useStore } from "@/state/store";

/** Lines picked in a file or in its change, ready to quote */
export interface PickedLines {
  /** Relative to the session's folder */
  path: string;
  start: number;
  end: number;
  side?: DiffSide;
  excerpt: string;
  /** Grammar id, used for the quote's code fence */
  lang: string | null;
}

type T = ReturnType<typeof useT>;

function locationOf(t: T, at: { path: string; start: number; end: number; side?: DiffSide }): string {
  const lines = lineRange(at.start, at.end);
  return at.side
    ? t("diff.commentLocation", { path: at.path, side: t(at.side === "old" ? "diff.commentOldSide" : "diff.commentNewSide"), lines })
    : t("pane.remarkLocation", { path: at.path, lines });
}

const INTENT_LABEL = { explain: "pane.askExplain", review: "pane.askReview", fix: "pane.askFix" } as const;
const INTENT_ASK = { explain: "pane.remarkExplain", review: "pane.remarkReview", fix: "pane.remarkFix" } as const;

/** The prompt that carries the queued remarks, in the shape diff comments are sent in */
export function remarksPrompt(t: T, remarks: readonly FileRemark[]): string {
  const findings = remarks.map((r) => {
    const ask = t(INTENT_ASK[r.intent]);
    return formatFinding(locationOf(t, r), r.excerpt, r.note.trim() ? `${ask}\n${r.note.trim()}` : ask);
  });
  return t("pane.remarkRequest", { findings: findings.join("\n\n") });
}

/** Put text into a session's message box, bringing the session forward so the box can be seen */
export function quoteInto(sessionId: string, text: string) {
  const s = useStore.getState();
  const slot = paneOf(s, sessionId);
  if (slot === undefined) void s.openInPane(sessionId);
  else {
    if (s.panes[slot] !== sessionId) s.selectTab(sessionId, slot);
    s.focusPane(slot);
  }
  s.insertIntoComposer(sessionId, text);
}

const BAR_BUTTON = "flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground";

/** What can be done with picked lines: queue a remark of one of three kinds, or quote them into the message box */
export function LineActions({ sessionId, picked, onDone }: { sessionId: string; picked: PickedLines; onDone: (queued: string | null) => void }) {
  const t = useT();
  const queue = (intent: RemarkIntent) =>
    onDone(addFileRemark(sessionId, { path: picked.path, start: picked.start, end: picked.end, side: picked.side, excerpt: picked.excerpt, intent, note: "" }));
  return (
    <div role="toolbar" aria-label={t("pane.lineActions")} className="flex shrink-0 flex-wrap items-center gap-1 border-t bg-card px-2 py-1.5">
      <span className="px-1 font-mono text-xs text-muted-foreground tabular">{t("pane.selectedLines", { lines: lineRange(picked.start, picked.end) })}</span>
      <span className="grow" />
      <button type="button" className={BAR_BUTTON} onClick={() => queue("explain")}>
        <MessageCircleQuestionMark className="size-3.5" aria-hidden />
        {t("pane.askExplain")}
      </button>
      <button type="button" className={BAR_BUTTON} onClick={() => queue("review")}>
        <ScanEye className="size-3.5" aria-hidden />
        {t("pane.askReview")}
      </button>
      <button type="button" className={BAR_BUTTON} onClick={() => queue("fix")}>
        <Wrench className="size-3.5" aria-hidden />
        {t("pane.askFix")}
      </button>
      <button
        type="button"
        className={BAR_BUTTON}
        onClick={() => {
          quoteInto(sessionId, quoteBlock(locationOf(t, picked), picked.excerpt, picked.lang));
          onDone(null);
        }}
      >
        <TextQuote className="size-3.5" aria-hidden />
        {t("pane.quoteToComposer")}
      </button>
      <button
        type="button"
        aria-label={t("pane.clearSelection")}
        title={t("pane.clearSelection")}
        onClick={() => onDone(null)}
        className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}

/** The remarks queued for a session, from any of its files, and the button that sends them as one prompt */
export function RemarkTray({ sessionId, focus }: { sessionId: string; focus: string | null }) {
  const t = useT();
  const remarks = useFileRemarks(sessionId);
  const [open, setOpen] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const sendingRef = useRef(false);
  // A remark just queued opens the list, so a note can be added to it
  useEffect(() => {
    if (focus) setOpen(true);
  }, [focus]);

  if (remarks.length === 0) return null;
  const send = async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError("");
    try {
      await loadSession(sessionId);
      const s = useStore.getState();
      const v = s.sessions[sessionId];
      if (!v || v.record.trashed_at) {
        setError(t("pane.remarkSessionGone"));
        return;
      }
      const sent = [...remarks];
      s.submitPrompt(sessionId, remarksPrompt(t, sent));
      removeFileRemarks(
        sessionId,
        sent.map((r) => r.id),
      );
      setOpen(false);
    } catch (e) {
      setError(String(e));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };
  const listId = `remarks-${sessionId}`;
  return (
    <section aria-label={t("pane.remarks")} className="flex max-h-[45%] shrink-0 flex-col border-t bg-background">
      {open && (
        <ul id={listId} className="min-h-0 divide-y overflow-y-auto px-3 text-xs">
          {remarks.map((r) => (
            <li key={r.id} className="flex items-start gap-2 py-2">
              <div className="flex min-w-0 grow flex-col gap-1">
                <p className="flex min-w-0 items-baseline gap-2">
                  <span className="shrink-0">{t(INTENT_LABEL[r.intent])}</span>
                  <span className="min-w-0 truncate font-mono text-muted-foreground" title={r.excerpt}>
                    {locationOf(t, r)}
                  </span>
                </p>
                <input
                  {...PLAIN_TEXT}
                  autoFocus={r.id === focus}
                  aria-label={t("pane.remarkNote")}
                  placeholder={t("pane.remarkNote")}
                  maxLength={4000}
                  value={r.note}
                  onChange={(e) => setFileRemarkNote(sessionId, r.id, e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeKey(e)) {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                  className="h-7 rounded-md border border-input bg-transparent px-2 text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-1 focus-visible:ring-ring"
                />
              </div>
              <button
                type="button"
                aria-label={t("pane.remarkRemove", { location: locationOf(t, r) })}
                title={t("pane.remarkRemove", { location: locationOf(t, r) })}
                disabled={sending}
                onClick={() => removeFileRemark(sessionId, r.id)}
                className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <Trash2 className="size-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className={cn("flex shrink-0 flex-wrap items-center gap-2 px-2 py-1.5 text-xs", open && "border-t")}>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen((v) => !v)}
          className="flex h-7 items-center gap-1.5 rounded-md px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {open ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronUp className="size-3.5" aria-hidden />}
          <span className="tabular">{t("pane.remarksQueued", { count: remarks.length })}</span>
        </button>
        {error && (
          <p role="alert" className="min-w-0 wrap-anywhere text-error">
            {error}
          </p>
        )}
        <span className="grow" />
        <button
          type="button"
          disabled={sending}
          onClick={() => void send()}
          className="inline-flex h-7 items-center gap-1.5 rounded-md bg-primary px-2 text-primary-foreground disabled:opacity-50"
        >
          <Send className="size-3.5" aria-hidden />
          <span className="tabular">{t("pane.remarksSend", { count: remarks.length })}</span>
        </button>
      </div>
    </section>
  );
}

/** Find in the opened file: Enter for the next match, Shift+Enter for the previous one, Escape to close */
export function FindBar({
  query,
  onQuery,
  count,
  current,
  capped,
  tooShort,
  onStep,
  onClose,
  focusSeq,
}: {
  query: string;
  onQuery: (q: string) => void;
  count: number;
  /** Index of the match the bar is on, or -1 */
  current: number;
  /** More matches exist than were counted */
  capped?: boolean;
  /** The query is too short to be looked for (rendered Markdown needs two characters) */
  tooShort?: boolean;
  onStep: (d: 1 | -1) => void;
  onClose: () => void;
  /** Changes each time the bar is asked for again (⌘F while open selects the query) */
  focusSeq: number;
}) {
  const t = useT();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus({ preventScroll: true });
    input.current?.select();
  }, [focusSeq]);
  return (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b px-3 text-xs">
      <input
        ref={input}
        {...PLAIN_TEXT}
        aria-label={t("pane.findInFile")}
        placeholder={t("pane.findInFile")}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            onClose();
          } else if (e.key === "Enter" && !isImeKey(e)) {
            e.preventDefault();
            onStep(e.shiftKey ? -1 : 1);
          }
        }}
        className="min-w-0 grow bg-transparent outline-none placeholder:text-muted-foreground"
      />
      <span className="font-mono text-muted-foreground tabular" aria-live="polite">
        {!query || tooShort ? "" : count === 0 ? t("transcript.findNone") : `${current + 1} / ${count}${capped ? "+" : ""}`}
      </span>
      <button
        type="button"
        aria-label={t("transcript.findPrevious")}
        title={t("transcript.findPrevious")}
        disabled={count === 0}
        onClick={() => onStep(-1)}
        className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
      >
        <ChevronUp className="size-3.5" aria-hidden />
      </button>
      <button
        type="button"
        aria-label={t("transcript.findNext")}
        title={t("transcript.findNext")}
        disabled={count === 0}
        onClick={() => onStep(1)}
        className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
      >
        <ChevronDown className="size-3.5" aria-hidden />
      </button>
      <button
        type="button"
        aria-label={t("search.close")}
        title={t("search.close")}
        onClick={onClose}
        className="flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <X className="size-3.5" aria-hidden />
      </button>
    </div>
  );
}
