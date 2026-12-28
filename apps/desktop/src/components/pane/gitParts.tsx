// How a branch and its pull request stand, for the window's Git pane and the phone's page, which has no store
import { ArrowDown, ArrowRight, ArrowUp, Check, CircleDot, ExternalLink, GitMerge, GitPullRequest, X } from "lucide-react";

import { useT } from "@/i18n";
import type { GitInfo, PullRequest } from "@/lib/types";

/** "→ base ↑ahead ↓behind": the branch it will be merged into, and how far apart the two are */
export function BaseStatus({ info, base }: { info: GitInfo; base: string }) {
  const t = useT();
  return (
    <span className="flex min-w-0 shrink items-center gap-2 text-xs text-muted-foreground">
      <ArrowRight className="size-3.5 shrink-0" aria-hidden />
      <span className="sr-only">{t("pane.gitBaseLabel")}</span>
      <span className="min-w-0 truncate font-mono" title={t("pane.gitBaseTitle", { base })}>
        {base}
      </span>
      <span className="flex shrink-0 items-center gap-1 font-mono tabular" aria-label={t("pane.gitAheadBase", { count: info.ahead_base, base })}>
        <ArrowUp className="size-3" aria-hidden />
        {info.ahead_base}
      </span>
      <span className="flex shrink-0 items-center gap-1 font-mono tabular" aria-label={t("pane.gitBehindBase", { count: info.behind_base, base })}>
        <ArrowDown className="size-3" aria-hidden />
        {info.behind_base}
      </span>
    </span>
  );
}

export function UpstreamStatus({ info }: { info: GitInfo }) {
  const t = useT();
  if (info.upstream_gone) return t("pane.gitUpstreamGone", { upstream: info.upstream_gone });
  if (!info.upstream) return t(info.remote_url ? "pane.gitNotPushed" : "pane.gitNoRemote");
  if (info.ahead === 0 && info.behind === 0) return t("pane.gitUpToDate", { upstream: info.upstream });
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 truncate font-mono" title={info.upstream}>
        {info.upstream}
      </span>
      {info.ahead > 0 && (
        <span className="flex items-center gap-1 font-mono tabular" title={t("pane.gitAheadTitle")} aria-label={t("pane.gitAheadCount", { count: info.ahead })}>
          <ArrowUp className="size-3" aria-hidden />
          {info.ahead}
        </span>
      )}
      {info.behind > 0 && (
        <span
          className="flex items-center gap-1 font-mono tabular"
          title={t("pane.gitBehindTitle")}
          aria-label={t("pane.gitBehindCount", { count: info.behind })}
        >
          <ArrowDown className="size-3" aria-hidden />
          {info.behind}
        </span>
      )}
    </span>
  );
}

/** What the pull request is and how it is doing, on two lines */
export function PrLines({ pr }: { pr: PullRequest }) {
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
    <>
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
    </>
  );
}
