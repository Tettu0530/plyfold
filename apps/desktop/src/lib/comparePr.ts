// The title and body of a PR opened from a comparison: the prompt the runs shared, which candidate was taken (and
// whether the verdict agreed), the checks it passed, and how big its diff is
import type { T } from "@/i18n";
import type { VerifyResult } from "./types";

export interface ComparisonPrInput {
  /** The comparison's title (the runs share it) */
  title: string;
  /** The prompt every run started from */
  prompt: string;
  /** The candidate taken, as the compare view names it ("Candidate 2 (work)") */
  candidate: string;
  /** Every candidate, the taken one included, as the compare view names them */
  candidates: string[];
  /** The candidate was made by combining others */
  combined: boolean;
  /** The verdict's reviewer, when the verdict chose this candidate */
  verdictBy: string | null;
  /** Why it was taken, as the user wrote it (may be empty) */
  reason: string;
  checks: VerifyResult[];
  diff: { files: number; added: number; removed: number } | null;
}

const quote = (text: string) =>
  text
    .trim()
    .split("\n")
    .map((line) => (line.trim() ? `> ${line}` : ">"))
    .join("\n");

export function comparisonPrDraft(t: T, input: ComparisonPrInput): { title: string; body: string } {
  const sections: string[] = [];
  if (input.prompt.trim()) sections.push(`## ${t("compare.prPromptHeading")}\n\n${quote(input.prompt)}`);

  const comparison = [t("compare.prChosen", { candidate: input.candidate, count: input.candidates.length })];
  if (input.combined) comparison.push(t("compare.prCombined"));
  if (input.verdictBy) comparison.push(t("compare.prVerdict", { profile: input.verdictBy }));
  if (input.reason.trim()) comparison.push(t("compare.prReason", { reason: input.reason.trim() }));
  const list = input.candidates.map((name) => `- ${name}`).join("\n");
  sections.push(`## ${t("compare.prComparisonHeading")}\n\n${comparison.join("\n\n")}\n\n${list}`);

  const passed = input.checks.filter((check) => check.status === "passed");
  if (input.checks.length > 0) {
    const lines = passed.length ? passed.map((check) => `- \`${check.command.replaceAll("`", "'")}\``).join("\n") : t("compare.prNoChecksPassed");
    sections.push(`## ${t("compare.prChecksHeading")}\n\n${lines}`);
  }

  if (input.diff) {
    sections.push(`## ${t("compare.prChangesHeading")}\n\n${t("compare.prDiff", { ...input.diff, count: input.diff.files })}`);
  }

  return { title: input.title.trim(), body: sections.join("\n\n") };
}
