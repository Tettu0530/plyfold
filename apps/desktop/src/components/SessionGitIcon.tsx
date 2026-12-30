import { ArrowUp, FilePen, GitMerge, GitPullRequest, GitPullRequestDraft, TriangleAlert, type LucideIcon } from "lucide-react";
import { useEffect } from "react";

import { useT, type T } from "@/i18n";
import { inTauri } from "@/lib/api";
import { gitFacts, type GitFact } from "@/lib/gitBadge";
import type { SessionRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { requestGitStatus, useGitStatus } from "@/state/gitStatus";
import { isBusyStatus, useStore } from "@/state/store";

/** The sentence a fact reads as in the tooltip */
export function gitFactLabel(t: T, fact: GitFact): string {
  switch (fact.kind) {
    case "conflict":
      return t("sidebar.gitConflict");
    case "merged":
      return t("sidebar.gitMerged", { number: fact.number });
    case "changes":
      return t("sidebar.gitChanges", { count: fact.count });
    case "ahead":
      return t("sidebar.gitAhead", { count: fact.count });
    case "pr": {
      const pr = t(fact.draft ? "sidebar.gitPrDraft" : "sidebar.gitPrOpen", { number: fact.number });
      if (!fact.checks) return pr;
      const checks = t(
        fact.checks === "failed" ? "sidebar.gitChecksFailed" : fact.checks === "pending" ? "sidebar.gitChecksPending" : "sidebar.gitChecksPassed",
      );
      return `${pr}\n${checks}`;
    }
  }
}

function iconOf(fact: GitFact): { Icon: LucideIcon; color?: string } {
  switch (fact.kind) {
    case "conflict":
      return { Icon: TriangleAlert, color: "text-error" };
    case "merged":
      return { Icon: GitMerge };
    case "pr":
      return { Icon: fact.draft ? GitPullRequestDraft : GitPullRequest, color: fact.checks === "failed" ? "text-error" : undefined };
    case "changes":
      return { Icon: FilePen };
    case "ahead":
      return { Icon: ArrowUp };
  }
}

/**
 * A session row's Git state, as one icon and only when something needs attention (see gitFacts). Every fact is in the
 * tooltip. It reuses what the Git pane last read, and asks for a read itself only when that one is stale: on showing,
 * on window focus and after a change, never on a timer, and not while the agent's turn runs
 */
export function SessionGitIcon({ record: r }: { record: SessionRecord }) {
  const t = useT();
  const entry = useGitStatus((s) => s[r.id]);
  const version = useStore((s) => s.diffVersion);
  const tracked = inTauri && !!r.worktree_path && !r.chat;
  const busy = isBusyStatus(r.status);
  useEffect(() => {
    if (!tracked || busy) return;
    const read = () => requestGitStatus(r.id, version, !!r.linked_pr);
    read();
    window.addEventListener("focus", read);
    return () => window.removeEventListener("focus", read);
  }, [tracked, busy, r.id, version, r.linked_pr]);
  if (!tracked || !entry) return null;
  // A PR looked up for an older name of the branch says nothing about this one
  const pr = entry.prBranch === entry.info.branch ? entry.pr : undefined;
  const facts = gitFacts(entry.info, pr);
  if (facts.length === 0) return null;
  const { Icon, color } = iconOf(facts[0]);
  const label = facts.map((f) => gitFactLabel(t, f)).join("\n");
  return (
    <span role="img" aria-label={label} title={label} className={cn("flex shrink-0 items-center", color ?? "text-muted-foreground")}>
      <Icon className="size-3" aria-hidden />
    </span>
  );
}
