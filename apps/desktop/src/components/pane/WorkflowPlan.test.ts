import { describe, expect, it } from "vitest";

import type { UltraTask } from "@/lib/types";
import { taskHint } from "./WorkflowPlan";

const task = (over: Partial<UltraTask>): UltraTask => ({
  id: "a",
  title: "A",
  detail: "",
  depends_on: [],
  profile: null,
  access: null,
  workspace: null,
  status: "planned",
  session: null,
  outcome: null,
  error: null,
  data: null,
  branch: null,
  changes: null,
  note: null,
  unreported: false,
  runs: 0,
  ...over,
});

describe("Ultra Workflow plan", () => {
  const after = (ids: string) => `After ${ids}`;

  it("puts the detail, the dependencies and the note on hover", () => {
    expect(taskHint(task({ detail: "Write the parser", depends_on: ["x", "y"], note: "checked" }), after)).toBe("Write the parser\nAfter x, y\nchecked");
    expect(taskHint(task({}), after)).toBe("");
  });

  it("shows a failed run's error until the task is judged", () => {
    expect(taskHint(task({ status: "ended", outcome: "failed", error: "boom" }), after)).toBe("boom");
    expect(taskHint(task({ status: "done", outcome: "failed", error: "boom" }), after)).toBe("");
  });
});
