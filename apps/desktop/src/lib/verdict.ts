// What a reviewer's answer says: which run a verdict takes, and whether a review found anything. The words asked for are
// in crates/plyfold-core/src/review.rs

/** The last line a verdict is asked for: "PLYFOLD-VERDICT: 2", or "none" */
const VERDICT = /^[\s#>*_`-]*PLYFOLD-VERDICT\s*[:：](.*)$/gim;

/** How a verdict began before that line was asked for: "Take: <run>", in the app's language */
const TAKE = /^\s*[#>*\-\s]*(?:採用|采用|take|adopt|adoptar|adotar|adopter|채택|выбор)\s*[:：]\s*(.+)$/im;

/** "No findings", in each language */
const NO_FINDINGS = new Set([
  "指摘なし",
  "no findings",
  "没有发现问题",
  "sin hallazgos",
  "sem apontamentos",
  "aucun problème",
  "지적 사항 없음",
  "замечаний нет",
]);

/** The run's name as the reviewer was shown it: the profile, or the agent for a default profile */
const runLabel = (r: { profile: string; agent: string }) => (r.profile === r.agent ? r.agent : r.profile);

const plain = (s: string) =>
  s
    .replace(/[*_`"'「」『』()（）[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/** Whether a review's whole answer is that nothing is wrong */
export const foundNothing = (answer: string) =>
  NO_FINDINGS.has(
    plain(answer.normalize("NFC").replace(/[“”«»‘’]/g, " "))
      .replace(/[.!。！]+$/, "")
      .trim(),
  );

/**
 * The id of the run the verdict names, or null when it names none (or more than one) of them. `numbered`: the runs' ids
 * in the order they were numbered for the reviewer (absent for a verdict asked by an older version)
 */
export function verdictChoice(answer: string, runs: { id: string; profile: string; agent: string }[], numbered: string[] = []): string | null {
  const last = [...answer.matchAll(VERDICT)].at(-1);
  if (last) {
    const number = /^\d+$/.exec(plain(last[1]).replace(/[.。]$/, ""));
    const id = number ? numbered[Number(number[0]) - 1] : undefined;
    return runs.some((r) => r.id === id) ? id! : null;
  }
  const line = TAKE.exec(answer)?.[1];
  if (!line) return null;
  const said = plain(line);
  // The longest name inside the line wins ("codex-xerosharc" over "codex")
  const hits = runs
    .map((r) => ({ id: r.id, label: plain(runLabel(r)) }))
    .filter((r) => r.label && said.includes(r.label))
    .sort((a, b) => b.label.length - a.label.length);
  if (hits.length === 0) return null;
  const best = hits[0];
  // Two runs named in the line (a comparison, not a choice), or two with that name: no choice
  return hits.some((h) => h.id !== best.id && (h.label === best.label || !best.label.includes(h.label))) ? null : best.id;
}
