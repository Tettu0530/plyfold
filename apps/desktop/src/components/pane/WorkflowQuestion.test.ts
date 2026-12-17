import { describe, expect, it } from "vitest";

import { answerOf } from "./WorkflowQuestion";

const q = (multiple: boolean, other: boolean, labels = ["a", "b"]) => ({
  question: "Which?",
  options: labels.map((label) => ({ label, description: null })),
  multiple,
  other,
});

describe("answerOf", () => {
  it("is the picked label for one answer", () => {
    expect(answerOf(q(false, false), ["b"], "")).toBe("b");
    expect(answerOf(q(false, false), [], "")).toBeNull();
  });

  it("prefers written words when they are accepted", () => {
    expect(answerOf(q(false, true), [], "  mine ")).toBe("mine");
    // Ignored when the question takes only its choices
    expect(answerOf(q(false, false), ["a"], "mine")).toBe("a");
  });

  it("is a list when several may be picked", () => {
    expect(answerOf(q(true, true), ["a", "b"], "c")).toEqual(["a", "b", "c"]);
    expect(answerOf(q(true, false), [], "")).toBeNull();
  });

  it("is the written words when there are no choices", () => {
    expect(answerOf(q(false, true, []), [], "go")).toBe("go");
  });
});
