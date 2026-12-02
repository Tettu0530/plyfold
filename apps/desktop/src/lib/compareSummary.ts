import type { TranscriptItem } from "@/state/transcript";

const kinds = ["common", "differences", "tests", "tradeoffs"] as const;
type FindingKind = (typeof kinds)[number];

interface Finding {
  kind: FindingKind;
  text: string;
  candidates: number[];
}

function isKind(value: unknown): value is FindingKind {
  return kinds.some((kind) => kind === value);
}

/** Only use a completed first answer. Candidate numbers index the evidence sent with that request. */
export function summaryFindings(items: TranscriptItem[], candidateCount: number): Finding[] {
  const start = items.findIndex((item) => item.kind === "user");
  // Live engine-started turns can begin with the reply. The user prompt is present in the saved log.
  const turn = start < 0 || items.slice(0, start).some((item) => item.kind === "stats") ? items : items.slice(start + 1);
  const end = turn.findIndex((item) => item.kind === "stats");
  if (end < 0) return [];
  const result = turn[end];
  if (result.kind !== "stats" || result.error || result.stopReason !== "end_turn") return [];
  const answer = turn
    .slice(0, end)
    .flatMap((item) => (item.kind === "agent" ? [item.text] : []))
    .join("\n")
    .trim();
  let parsed: unknown;
  try {
    const fenced = answer.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    parsed = JSON.parse(fenced?.[1] ?? answer);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || !("findings" in parsed) || !Array.isArray(parsed.findings)) return [];
  return parsed.findings.flatMap((item: unknown): Finding[] => {
    if (!item || typeof item !== "object" || !("kind" in item && "text" in item && "candidates" in item)) return [];
    const { kind, text, candidates } = item;
    if (!isKind(kind) || typeof text !== "string" || !text.trim() || !Array.isArray(candidates)) return [];
    const references = [...new Set(candidates.filter((id): id is number => Number.isInteger(id) && id >= 1 && id <= candidateCount))];
    return references.length ? [{ kind, text: text.trim(), candidates: references }] : [];
  });
}
