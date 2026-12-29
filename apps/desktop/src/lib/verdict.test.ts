import { describe, expect, it } from "vitest";

import { foundNothing, verdictChoice } from "./verdict";

const runs = [
  { id: "a", profile: "claude", agent: "claude" },
  { id: "b", profile: "codex-xerosharc", agent: "codex" },
  { id: "c", profile: "codex", agent: "codex" },
];

describe("verdictChoice", () => {
  it("reads the run named on the first line, in each language", () => {
    expect(verdictChoice("Take: claude\n\nIt passes every test.", runs)).toBe("a");
    expect(verdictChoice("採用: codex-xerosharc\n\n理由は…", runs)).toBe("b");
    expect(verdictChoice("采用：claude", runs)).toBe("a");
  });

  it("ignores markdown around the line and the name", () => {
    expect(verdictChoice("**Take: `claude`**", runs)).toBe("a");
    expect(verdictChoice("## 採用: 「codex」", runs)).toBe("c");
  });

  it("prefers the longer name that contains a shorter one", () => {
    expect(verdictChoice("Take: codex-xerosharc", runs)).toBe("b");
  });

  it("gives no choice when none or several are named", () => {
    expect(verdictChoice("None of them should be taken.", runs)).toBeNull();
    expect(verdictChoice("Take: gemini", runs)).toBeNull();
    expect(verdictChoice("Take: claude or codex", runs)).toBeNull();
  });

  it("reads the old first line in the other languages too", () => {
    for (const line of ["Adoptar: codex", "Adotar: codex", "Adopter : codex", "채택: codex", "Выбор: codex"]) expect(verdictChoice(line, runs)).toBe("c");
  });

  const twins = [
    { id: "x", profile: "claude", agent: "claude" },
    { id: "y", profile: "claude", agent: "claude" },
  ];

  it("gives no choice when two runs have the name", () => {
    expect(verdictChoice("Take: claude", twins)).toBeNull();
  });

  it("reads the number on the last line, whatever the runs are called", () => {
    expect(verdictChoice("Run 2 is smaller.\n\nPLYFOLD-VERDICT: 2", twins, ["x", "y"])).toBe("y");
    expect(verdictChoice("**`PLYFOLD-VERDICT: 1`**", twins, ["x", "y"])).toBe("x");
    // Asked again in the same conversation: the later answer
    expect(verdictChoice("PLYFOLD-VERDICT: 1\nOn second thought\nPLYFOLD-VERDICT: 2", twins, ["x", "y"])).toBe("y");
  });

  it("gives no choice when the last line names none, several, or a run that is gone", () => {
    for (const said of ["none", "1 or 2", "3", "0", ""]) expect(verdictChoice(`Take: claude\nPLYFOLD-VERDICT: ${said}`, runs, ["a", "b"])).toBeNull();
    expect(verdictChoice("PLYFOLD-VERDICT: 1", twins, ["gone", "y"])).toBeNull();
    expect(verdictChoice("PLYFOLD-VERDICT: 1", twins)).toBeNull();
  });
});

describe("foundNothing", () => {
  it("reads it in every language the reviewer is asked in", () => {
    const said = ["指摘なし", "No findings.", "没有发现问题。", "Sin hallazgos", "Sem apontamentos", "Aucun problème", "‘지적 사항 없음’", "«Замечаний нет»."];
    for (const answer of said) expect(foundNothing(answer), answer).toBe(true);
    expect(foundNothing("**No findings**")).toBe(true);
  });

  it("is not taken from an answer that lists something", () => {
    expect(foundNothing("a.ts:1 — No findings are shown — show them")).toBe(false);
    expect(foundNothing("")).toBe(false);
  });
});
