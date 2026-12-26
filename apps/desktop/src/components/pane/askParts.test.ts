import { describe, expect, it } from "vitest";

import { askDetails } from "./askParts";

describe("askDetails", () => {
  it("shows what goes with a command, without the agent's words about it", () => {
    const input = { command: "create", path: "/work/a.sh", file_text: "echo hi", description: "Adds a script", timeout: 1000, old: null };
    expect(askDetails(input, "command", "create")).toEqual([
      ["path", "/work/a.sh"],
      ["file_text", "echo hi"],
    ]);
    expect(askDetails({ command: "ls", sandbox: false, env: { A: "1" } }, "command", "ls")).toEqual([
      ["sandbox", "false"],
      ["env", '{"A":"1"}'],
    ]);
    expect(askDetails({ command: "ls" }, "command", "ls")).toEqual([]);
  });

  it("names the file of an edit only when the title does not", () => {
    const input = { file_path: "/work/a.ts", content: "long" };
    expect(askDetails(input, null, "Write")).toEqual([["file_path", "/work/a.ts"]]);
    expect(askDetails(input, null, "Write /work/a.ts")).toEqual([]);
    expect(askDetails(undefined, null, "Write")).toEqual([]);
  });
});
