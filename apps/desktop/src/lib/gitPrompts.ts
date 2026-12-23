import type { T } from "@/i18n";
import type { BranchStatus, GitConflict, PullRequest } from "./types";

/** The prompt asking the agent to resolve a stopped merge or rebase, with the files and what git printed */
export function resolvePrompt(t: T, conflict: GitConflict, output?: string | null): string {
  const files = conflict.files.length ? conflict.files.map((f) => `- ${f}`).join("\n") : "-";
  const text = t(conflict.operation === "rebase" ? "pane.gitResolveRebasePrompt" : "pane.gitResolveMergePrompt", { files });
  const said = output?.trim();
  return said ? `${text}\n\n${t("pane.gitPromptOutput", { output: said })}` : text;
}

/**
 * The prompt asking the agent to fix a PR's failing checks: each failed check by name and link, and what plugins
 * report as failing for the branch. Without names, how many failed
 */
export function fixChecksPrompt(t: T, pr: PullRequest, rows: BranchStatus[] = []): string {
  const lines = (pr.failing ?? []).map((c) => (c.url ? `- ${c.name} (${c.url})` : `- ${c.name}`));
  for (const row of rows) {
    if (row.state !== "fail") continue;
    lines.push(`- ${row.plugin}${row.label ? `: ${row.label}` : ""}${row.url ? ` (${row.url})` : ""}`);
  }
  if (lines.length === 0) lines.push(t("pane.gitFailedChecksCount", { count: pr.checks.failed }));
  return t("pane.gitFixChecksPrompt", { number: pr.number, url: pr.url, checks: lines.join("\n") });
}
