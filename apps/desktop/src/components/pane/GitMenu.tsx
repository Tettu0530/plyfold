import { RefreshCw } from "lucide-react";
import { useT } from "@/i18n";
import { useVisible } from "@/lib/visibility";
import { useCallback, useEffect, useRef, useState } from "react";

import { api, inTauri } from "@/lib/api";
import type { GitInfo, PullRequest } from "@/lib/types";
import { noteGitInfo } from "@/state/gitStatus";
import { useStore } from "@/state/store";
import { PrLines } from "./gitParts";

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
  return (
    <button
      type="button"
      onClick={() => void api.openUrl(pr.url)}
      title={pr.title || title}
      className="flex min-w-0 flex-col gap-1 rounded-md px-2 py-1 text-left hover:bg-accent"
    >
      <PrLines pr={pr} />
    </button>
  );
}

/** The PR could not be looked up: why, what to do about it, and a way to ask again */
export function PrFailed({ error, onRetry }: { error: string; onRetry: () => void }) {
  const t = useT();
  return (
    <div role="status" className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <span className="min-w-0 whitespace-pre-wrap wrap-anywhere select-text">{error}</span>
      <button type="button" onClick={onRetry} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-input px-2 hover:bg-accent">
        <RefreshCw className="size-3.5" aria-hidden />
        {t("compare.prCheckAgain")}
      </button>
    </div>
  );
}
