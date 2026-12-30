// What changed on a pull request between two looks at it, as far as the person wants to hear of it
import type { T } from "@/i18n";
import type { PullRequest } from "./types";

export type PrNews =
  /** Every check passed, or one failed */
  { about: "checks"; passed: boolean } | { about: "review"; author: string; state: string };

/** What is remembered of a look at a PR */
export interface PrSeen {
  number: number;
  checks: "failed" | "pending" | "passed" | null;
  head: string | null;
  /** When the latest review came */
  review: string | null;
}

/** The worst of a PR's checks; null when it has none */
export const worstCheck = ({ checks }: Pick<PullRequest, "checks">): PrSeen["checks"] =>
  checks.failed > 0 ? "failed" : checks.pending > 0 ? "pending" : checks.passed > 0 ? "passed" : null;

export const seenOf = (pr: PullRequest): PrSeen => ({
  number: pr.number,
  checks: worstCheck(pr),
  head: pr.head ?? null,
  review: pr.last_review?.at ?? null,
});

/** The first look at a PR is what later ones are compared with, so it is no news itself. Nor is a merged or closed one */
export function prNews(before: PrSeen | undefined, pr: PullRequest): PrNews[] {
  if (!before || before.number !== pr.number || pr.state !== "OPEN") return [];
  const now = seenOf(pr);
  const news: PrNews[] = [];
  // The same result for a newer commit is a result of its own
  if ((now.checks === "passed" || now.checks === "failed") && (now.checks !== before.checks || now.head !== before.head))
    news.push({ about: "checks", passed: now.checks === "passed" });
  if (pr.last_review && pr.last_review.at > (before.review ?? "")) news.push({ about: "review", author: pr.last_review.author, state: pr.last_review.state });
  return news;
}

export function prNewsText(t: T, number: number, news: PrNews): string {
  if (news.about === "checks") return t(news.passed ? "notifications.prPassed" : "notifications.prFailed", { number });
  const { author, state } = news;
  const key = state === "APPROVED" ? "notifications.prApproved" : state === "CHANGES_REQUESTED" ? "notifications.prChanges" : "notifications.prReview";
  return t(key, { number, author });
}
