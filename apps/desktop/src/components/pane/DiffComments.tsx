import { Send, Trash2 } from "lucide-react";
import { useRef, useState } from "react";

import { useT, type Params } from "@/i18n";
import { commentKey, type DiffAnchor, type DiffComment } from "@/lib/diffAnnotations";
import { api } from "@/lib/api";
import { commentKey, formatFinding, type DiffAnchor, type DiffComment } from "@/lib/diffAnnotations";
import { loadSession, useStore } from "@/state/store";

function anchorParams(anchor: DiffAnchor, side: string): Params {
  return { path: anchor.path, side, lines: anchor.start === anchor.end ? anchor.start : `${anchor.start}–${anchor.end}` };
}

export function DiffComments({
  id,
  comparison,
  verify,
  open,
  comments,
  setComments,
  revision,
  snapshotError,
  anchor,
  busy,
  onClearAnchor,
}: {
  id: string;
  /** A comparison's candidate: the request speaks of the candidate's review */
  comparison: boolean;
  /** Reads the revision of the diff as it is now, to send only comments written on it */
  verify: () => Promise<string>;
  open: boolean;
  comments: DiffComment[];
  setComments: (comments: DiffComment[]) => void;
  revision: string | undefined;
  snapshotError: string | null;
  anchor: DiffAnchor | null;
  busy: boolean;
  onClearAnchor: () => void;
}) {
  const t = useT();
  const [text, setText] = useState("");
  const [choices, setChoices] = useState<Record<string, boolean>>({});
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const isSelected = (comment: DiffComment) => !comment.sent && (choices[comment.id] ?? comment.revision === revision);
  const selected = comments.filter(isSelected);
  const location = (value: DiffAnchor) =>
    t("diff.commentLocation", anchorParams(value, t(value.side === "old" ? "diff.commentOldSide" : "diff.commentNewSide")));

  const save = (next: DiffComment[]) => {
    try {
      localStorage.setItem(commentKey(id), JSON.stringify(next));
      setComments(next);
      setError("");
      return true;
    } catch {
      setError(t("diff.commentSaveFailed"));
      return false;
    }
  };

  const add = () => {
    if (!anchor || !text.trim() || sendingRef.current) return;
    if (save([...comments, { ...anchor, id: crypto.randomUUID(), text: text.trim(), sent: false }])) {
      setText("");
      onClearAnchor();
    }
  };

  const send = async () => {
    if (busy || !revision || !selected.length || sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError("");
    try {
      await loadSession(id);
      const get = useStore.getState;
      if ((await verify()) !== revision) {
        get().bumpDiff();
        setError(t("diff.commentDiffChanged"));
        return;
      }
      const candidate = get().sessions[id];
      if (
        !candidate ||
        (comparison && !candidate.record.worktree_path) ||
        candidate.record.trashed_at ||
        candidate.transcript.inTurn ||
        !["idle", "suspended", "closed", "error"].includes(candidate.record.status)
      ) {
        setError(t(comparison ? "compare.reviewCandidateBusy" : "diff.commentSessionBusy"));
        return;
      }
      const findings = selected.map((comment) => {
        const context = comment.revision === revision ? location(comment) : t("diff.commentPreviousLocation", { location: location(comment) });
        return formatFinding(context, comment.excerpt, comment.text);
      });
      const problem = await get().sendPrompt(id, t(comparison ? "diff.commentRequest" : "diff.commentRequestSession", { findings: findings.join("\n\n") }));
      if (problem) {
        setError(problem);
        return;
      }
      const sent = new Set(selected.map((comment) => comment.id));
      const next = comments.map((comment) => (sent.has(comment.id) ? { ...comment, sent: true } : comment));
      if (!save(next)) {
        setComments(next);
        setError(t("diff.commentSentSaveFailed"));
      }
    } catch (problem) {
      setError(String(problem));
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  if (!open) return null;

  return (
    <section aria-label={t("diff.comments")} className="flex max-h-[45%] shrink-0 flex-col border-t bg-background">
      <div className="min-h-0 overflow-y-auto px-3 py-2 text-xs">
        {anchor ? (
          <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              add();
            }}
          >
            <label className="flex flex-col gap-1">
              <span className="font-mono break-all">{location(anchor)}</span>
              <textarea
                aria-label={t("diff.commentText")}
                placeholder={t("diff.commentText")}
                rows={2}
                maxLength={4000}
                value={text}
                onChange={(event) => setText(event.target.value)}
                className="resize-y rounded-md border bg-background px-2 py-1 text-foreground"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="rounded-md px-2 py-1 text-muted-foreground hover:bg-accent hover:text-foreground"
                onClick={() => {
                  onClearAnchor();
                  setText("");
                }}
              >
                {t("diff.commentCancel")}
              </button>
              <button type="submit" disabled={!text.trim() || sending} className="rounded-md border px-2 py-1 hover:bg-accent disabled:opacity-50">
                {t("diff.commentAdd")}
              </button>
            </div>
          </form>
        ) : revision ? (
          <p className="text-muted-foreground">{t("diff.commentSelectLines")}</p>
        ) : (
          <p className="text-muted-foreground">{snapshotError ? t("diff.loadFailed", { error: snapshotError }) : t("diff.loading")}</p>
        )}
        {comments.length > 0 && (
          <ul className="divide-y">
            {comments.map((comment) => (
              <li key={comment.id} className="flex items-start gap-2 py-2">
                {!comment.sent && (
                  <input
                    type="checkbox"
                    aria-label={t("diff.commentInclude", { location: location(comment), text: comment.text })}
                    checked={isSelected(comment)}
                    disabled={sending}
                    onChange={(event) => setChoices({ ...choices, [comment.id]: event.target.checked })}
                    className="mt-1 shrink-0"
                  />
                )}
                <div className="min-w-0 grow">
                  <details>
                    <summary className="cursor-pointer wrap-anywhere text-muted-foreground">
                      <span className="font-mono">{location(comment)}</span>
                      {comment.sent && <span className="ml-2">{t("diff.commentSent")}</span>}
                      {revision && comment.revision !== revision && <span className="ml-2">{t("diff.commentPrevious")}</span>}
                    </summary>
                    <pre className="my-1 max-h-32 overflow-auto rounded bg-card px-2 py-1 font-mono">{comment.excerpt}</pre>
                  </details>
                  <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{comment.text}</p>
                </div>
                <button
                  type="button"
                  aria-label={t("diff.commentRemove", { location: location(comment) })}
                  disabled={sending}
                  onClick={() => save(comments.filter((item) => item.id !== comment.id))}
                  className="shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  <Trash2 className="size-4" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 border-t px-3 py-2 text-xs">
        {error && (
          <p role="alert" className="mr-auto wrap-anywhere text-error">
            {error}
          </p>
        )}
        <button
          type="button"
          disabled={busy || sending || !revision || selected.length === 0}
          title={busy ? t("diff.busyDuringTurn") : undefined}
          onClick={() => void send()}
          className="inline-flex items-center gap-2 rounded-md bg-primary px-2 py-1 text-primary-foreground disabled:opacity-50"
        >
          <Send className="size-4" aria-hidden />
          {t(sending ? "diff.commentSending" : "diff.commentSend", { count: selected.length })}
        </button>
      </div>
    </section>
  );
}
