import { unpushed } from "./gitNextStep";
import type { GitInfo, PullRequest } from "./types";

/** One thing about a session's branch worth a glance from the sidebar */
export type GitFact =
  /** A merge or rebase stopped on conflicts */
  | { kind: "conflict" }
  /** Its PR was merged on the host: the worktree can go */
  | { kind: "merged"; number: number }
  /** Its PR is open; `checks` is the worst of its checks (null when it has none) */
  | { kind: "pr"; number: number; draft: boolean; checks: "failed" | "pending" | "passed" | null }
  | { kind: "changes"; count: number }
  /** Commits the remote does not have yet */
  | { kind: "ahead"; count: number };

/** Most pressing first: the sidebar shows the first one's icon and lists them all in its tooltip */
const ORDER: GitFact["kind"][] = ["conflict", "merged", "pr", "changes", "ahead"];

type Info = Pick<GitInfo, "branch" | "upstream" | "upstream_gone" | "ahead" | "ahead_base" | "changed" | "remote_url" | "conflict">;

/**
 * What the sidebar says about a branch, most pressing first. Empty when nothing needs attention: a clean branch with
 * everything pushed and no PR, or a PR that was closed without merging. An open PR with failing checks goes before
 * uncommitted changes; one whose checks pass or are still running goes after unpushed commits
 */
export function gitFacts(info: Info | null | undefined, pr: PullRequest | null | undefined): GitFact[] {
  if (!info) return [];
  const out: GitFact[] = [];
  if (info.conflict) out.push({ kind: "conflict" });
  if (pr?.state === "MERGED") out.push({ kind: "merged", number: pr.number });
  if (pr?.state === "OPEN") {
    const { failed, pending, passed } = pr.checks;
    out.push({
      kind: "pr",
      number: pr.number,
      draft: pr.draft,
      checks: failed > 0 ? "failed" : pending > 0 ? "pending" : passed > 0 ? "passed" : null,
    });
  }
  if (info.changed > 0) out.push({ kind: "changes", count: info.changed });
  const ahead = info.remote_url && info.branch ? unpushed(info) : 0;
  if (ahead > 0) out.push({ kind: "ahead", count: ahead });
  const rank = (f: GitFact) => (f.kind === "pr" && f.checks !== "failed" ? ORDER.length : ORDER.indexOf(f.kind));
  return out.sort((a, b) => rank(a) - rank(b));
}
