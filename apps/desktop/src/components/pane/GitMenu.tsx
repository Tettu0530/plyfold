import { Check, CircleDot, ExternalLink, GitMerge, GitPullRequest, X } from "lucide-react";
import { useVisible } from "@/lib/visibility";
import { useCallback, useEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import type { GitInfo, PullRequest } from "@/lib/types";
import { noteGitInfo } from "@/state/gitStatus";
import { useStore } from "@/state/store";

export { unpushed } from "@/lib/gitNextStep";

export function useGitInfo(id: string, busy: boolean, original = false, live = false) {
  const [info, setInfo] = useState<GitInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const diffVersion = useStore((s) => s.diffVersion);
  const request = useRef(0);
  const invalidate = useCallback(() => {
    request.current++;
  }, []);
  const refresh = useCallback(async () => {
    if (!inTauri || !id) return;
    const current = ++request.current;
    try {
      // Reads that run at once share one result; one after a change in the window does not join an older read
      const next = await api.gitInfo(id, original, String(diffVersion));
      if (current !== request.current) return;
      // The sidebar's icon reads the session's own checkout from here
      if (!original) noteGitInfo(id, next, diffVersion);
      setInfo(next);
      setError(null);
    } catch (problem) {
      if (current === request.current) setError(String(problem));
    }
  }, [id, original, diffVersion]);

  // Polling refreshes what is on screen: none while the tab is behind another or the window is hidden
  const visible = useVisible();
  useEffect(() => {
    if (!id || (busy && !live)) return;
    void refresh();
    if (live) window.addEventListener("focus", refresh);
    const timer = visible && live && busy ? window.setInterval(refresh, 5000) : undefined;
    return () => {
      invalidate();
      window.removeEventListener("focus", refresh);
      window.clearInterval(timer);
    };
  }, [id, busy, live, refresh, invalidate, diffVersion, visible]);
  return { info, error, refresh };
}

export function PrRow({ pr, title }: { pr: PullRequest; title: string }) {
  const t = useT();
  const state =
    pr.state === "MERGED"
      ? { Icon: GitMerge, label: t("pane.gitPrMerged") }
      : pr.state === "CLOSED"
        ? { Icon: X, label: t("pane.gitPrClosed") }
        : { Icon: GitPullRequest, label: pr.draft ? t("pane.gitPrDraft") : t("pane.gitPrOpen") };
  const review =
    pr.review === "APPROVED"
      ? t("pane.gitReviewApproved")
      : pr.review === "CHANGES_REQUESTED"
        ? t("pane.gitReviewChanges")
        : pr.review === "REVIEW_REQUIRED"
          ? t("pane.gitReviewRequired")
          : null;
  const { passed, failed, pending } = pr.checks;
  return (
    <button
      type="button"
      onClick={() => void api.openUrl(pr.url)}
      title={pr.title || title}
      className="flex min-w-0 flex-col gap-1 rounded-md px-2 py-1 text-left hover:bg-accent"
    >
      <span className="flex items-center gap-1.5">
        <state.Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="font-mono text-xs">#{pr.number}</span>
        <span className="min-w-0 grow truncate text-sm">{pr.title}</span>
        <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      </span>
      <span className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
        <span>{state.label}</span>
        {review && <span>{review}</span>}
        {passed + failed + pending > 0 && (
          <span className="flex items-center gap-2" aria-label={t("pane.gitChecks", { passed, failed, pending })}>
            {passed > 0 && (
              <span className="flex items-center gap-0.5">
                <Check className="size-3 text-working" aria-hidden />
                <span className="font-mono tabular">{passed}</span>
              </span>
            )}
            {failed > 0 && (
              <span className="flex items-center gap-0.5">
                <X className="size-3 text-error" aria-hidden />
                <span className="font-mono tabular">{failed}</span>
              </span>
            )}
            {pending > 0 && (
              <span className="flex items-center gap-0.5">
                <CircleDot className="size-3 text-permission" aria-hidden />
                <span className="font-mono tabular">{pending}</span>
              </span>
            )}
          </span>
        )}
      </span>
    </button>
  );
}
