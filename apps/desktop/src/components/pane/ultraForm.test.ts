import { describe, expect, it } from "vitest";

import { checkUltraForm, commandLines, defaultUltraForm, type UltraForm } from "./ultraForm";

const KNOWN = ["claude", "codex-work"];
const form = (over: Partial<UltraForm> = {}): UltraForm => ({ ...defaultUltraForm("claude", "Add tests for the parser"), ...over });

describe("Ultra Workflow start form", () => {
  it("sends the defaults as the engine's own", () => {
    expect(checkUltraForm(form(), KNOWN)).toEqual({
      request: { goal: "Add tests for the parser", profile: "claude", access: "full_access", max_sessions: 50, concurrency: 4 },
      errors: null,
    });
  });

  it("sends what was set: profiles, commands, budget, lower access", () => {
    const check = checkUltraForm(
      form({
        profiles: ["codex-work"],
        access: "read_only",
        commands: " npm test \n\nnpm test\ncargo test",
        budget: "200000",
        maxSessions: "8",
        concurrency: "2",
      }),
      KNOWN,
    );
    expect(check.request).toEqual({
      goal: "Add tests for the parser",
      profile: "claude",
      access: "read_only",
      max_sessions: 8,
      concurrency: 2,
      profiles: ["codex-work"],
      commands: ["npm test", "cargo test"],
      budget_tokens: 200000,
    });
  });

  it("needs a goal within 20,000 bytes", () => {
    expect(checkUltraForm(form({ goal: "  \n " }), KNOWN).errors).toEqual({ goal: "subagent.ultraGoalMissing" });
    // Counted in bytes, as the engine counts: 7,000 three-byte characters are 21,000 bytes
    expect(checkUltraForm(form({ goal: "あ".repeat(7000) }), KNOWN).errors).toEqual({ goal: "subagent.ultraGoalTooLong" });
    expect(checkUltraForm(form({ goal: "a".repeat(20000) }), KNOWN).errors).toBeNull();
  });

  it("needs known profiles", () => {
    expect(checkUltraForm(form({ profile: "" }), KNOWN).errors).toEqual({ profile: "subagent.ultraProfileMissing" });
    expect(checkUltraForm(form({ profiles: ["gone"] }), KNOWN).errors).toEqual({ profiles: "subagent.ultraProfileMissing" });
  });

  it("holds commands to 10, each one line of up to 500 bytes", () => {
    const eleven = Array.from({ length: 11 }, (_, i) => `make t${i}`).join("\n");
    expect(checkUltraForm(form({ commands: eleven }), KNOWN).errors).toEqual({ commands: "subagent.ultraTooManyCommands" });
    expect(checkUltraForm(form({ commands: "x".repeat(501) }), KNOWN).errors).toEqual({ commands: "subagent.ultraCommandTooLong" });
    expect(commandLines("a\n a \n\nb")).toEqual(["a", "b"]);
  });

  it("holds the limits to whole numbers in range, the budget optional", () => {
    const errors = checkUltraForm(form({ maxSessions: "51", concurrency: "0", budget: "1.5" }), KNOWN).errors;
    expect(errors).toEqual({
      maxSessions: "subagent.ultraMaxSessionsRange",
      concurrency: "subagent.ultraConcurrencyRange",
      budget: "subagent.ultraBudgetInvalid",
    });
    expect(checkUltraForm(form({ concurrency: "9" }), KNOWN).errors).toEqual({ concurrency: "subagent.ultraConcurrencyRange" });
    expect(checkUltraForm(form({ budget: "0" }), KNOWN).errors).toEqual({ budget: "subagent.ultraBudgetInvalid" });
    expect(checkUltraForm(form({ budget: " " }), KNOWN).request?.budget_tokens).toBeUndefined();
  });
});
