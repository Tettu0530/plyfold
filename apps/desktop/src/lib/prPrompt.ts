// The message that hands failures and comments of a pull request to the agent. What others wrote is quoted line by line
// under its author, so none of it can pass for the person's own words. The names of checks, steps and files are
// others' choice too
import type { T } from "@/i18n";
import type { CheckLog, FailedCheck, PrRemark, PrThread, PullRequest } from "./types";

/** Each line behind "> ", whatever it is that ends the line */
export const quoted = (text: string) =>
  text
    .split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/)
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");

/** "src/cart.ts:12" */
export const placeOf = ({ path, line }: Pick<PrThread, "path" | "line">) => (line === null ? path : `${path}:${line}`);

export interface PickedFeedback {
  /** With the end of its log, where that could be read */
  checks: { check: FailedCheck; log?: CheckLog }[];
  threads: PrThread[];
  remarks: PrRemark[];
}

export function feedbackPrompt(t: T, pr: Pick<PullRequest, "number" | "url">, { checks, threads, remarks }: PickedFeedback): string {
  const said = (r: PrRemark) => `${t("pane.prPromptSaid", { author: r.author })}\n${quoted(r.text)}`;
  const parts = [t("pane.prPrompt", { number: pr.number, url: pr.url })];
  if (threads.length || remarks.length || checks.length) parts.push(t("pane.prPromptQuoted"));
  if (checks.length) parts.push(`## ${t("pane.prPromptChecks")}`);
  for (const { check, log } of checks) {
    const name = check.url ? `${check.name} (${check.url})` : check.name;
    if (!log?.text) parts.push(quoted(name));
    else parts.push(`${quoted(log.step ? `${name}\n${log.step}` : name)}\n\n${t("pane.prLog")}\n${quoted(log.text)}`);
  }
  if (threads.length) parts.push(`## ${t("pane.prPromptThreads")}`);
  for (const thread of threads) {
    const place = placeOf(thread);
    parts.push(`${quoted(thread.outdated ? t("pane.prPromptOutdated", { place }) : place)}\n\n${thread.comments.map(said).join("\n\n")}`);
  }
  if (remarks.length) parts.push(`## ${t("pane.prConversation")}`, ...remarks.map(said));
  return parts.join("\n\n");
}
