import { describe, expect, it } from "vitest";

import type { UltraTask } from "@/lib/types";
import { taskHint } from "./WorkflowPlan";
import { orderedTasks, taskState } from "./workflowParts";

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

const ids = (tasks: UltraTask[]) => tasks.map((t) => t.id);

describe("Ultra Workflow plan: state of a task", () => {
  it("tells a planned task waiting on others from one that can start", () => {
    const tasks = [
      task({ id: "a", status: "done" }),
      task({ id: "b", status: "planned" }),
      task({ id: "c", depends_on: ["a"] }),
      task({ id: "d", depends_on: ["a", "b"] }),
    ];
    expect(taskState(tasks[2], tasks)).toBe("ready");
    expect(taskState(tasks[3], tasks)).toBe("blocked");
    expect(taskState(tasks[1], tasks)).toBe("ready");
  });

  it("is queued until its session starts, then working", () => {
    expect(taskState(task({ status: "running" }), [])).toBe("queued");
    expect(taskState(task({ status: "running", session: "s1" }), [])).toBe("working");
  });

  it("waits for review after a good run, fails or stops after a bad one", () => {
    expect(taskState(task({ status: "ended", outcome: "done", session: "s1" }), [])).toBe("review");
    expect(taskState(task({ status: "ended", outcome: "failed", session: "s1" }), [])).toBe("failed");
    expect(taskState(task({ status: "ended", outcome: "stopped", session: "s1" }), [])).toBe("stopped");
  });

  it("keeps the orchestrator's judgment", () => {
    expect(taskState(task({ status: "done", outcome: "failed" }), [])).toBe("done");
    expect(taskState(task({ status: "skipped" }), [])).toBe("skipped");
  });

  it("shows a task still running when the workflow ended as stopped", () => {
    expect(taskState(task({ status: "running", session: "s1" }), [], false)).toBe("stopped");
    expect(taskState(task({ status: "running" }), [], false)).toBe("stopped");
  });
});

describe("Ultra Workflow plan: order", () => {
  it("puts a task after what it depends on, taking the first that can go in plan order", () => {
    const tasks = [task({ id: "merge", depends_on: ["api", "ui"] }), task({ id: "ui", depends_on: ["api"] }), task({ id: "api" }), task({ id: "docs" })];
    expect(ids(orderedTasks(tasks).open)).toEqual(["api", "ui", "merge", "docs"]);
  });

  it("folds done and skipped tasks away, in the same order", () => {
    const tasks = [
      task({ id: "c", depends_on: ["b"], status: "done" }),
      task({ id: "b", status: "done" }),
      task({ id: "d", depends_on: ["c"], status: "running", session: "s4" }),
      task({ id: "e", status: "skipped" }),
      task({ id: "f", status: "ended", outcome: "failed" }),
    ];
    const { open, finished } = orderedTasks(tasks);
    expect(ids(open)).toEqual(["d", "f"]);
    expect(ids(finished)).toEqual(["b", "c", "e"]);
  });

  it("ignores a dependency outside the plan and keeps a cycle in plan order", () => {
    expect(ids(orderedTasks([task({ id: "a", depends_on: ["gone"] }), task({ id: "b" })]).open)).toEqual(["a", "b"]);
    expect(ids(orderedTasks([task({ id: "x", depends_on: ["y"] }), task({ id: "y", depends_on: ["x"] }), task({ id: "z" })]).open)).toEqual(["z", "x", "y"]);
  });
});

describe("Ultra Workflow plan: hover", () => {
  const after = (ids: string) => `After ${ids}`;

  it("puts the state, the detail, the dependencies and the note on hover", () => {
    expect(taskHint(task({ detail: "Write the parser", depends_on: ["x", "y"], note: "checked" }), "Ready", after)).toBe(
      "Ready\nWrite the parser\nAfter x, y\nchecked",
    );
    expect(taskHint(task({}), "", after)).toBe("");
  });

  it("shows a failed run's error until the task is judged", () => {
    expect(taskHint(task({ status: "ended", outcome: "failed", error: "boom" }), "Failed", after)).toBe("Failed\nboom");
    expect(taskHint(task({ status: "done", outcome: "failed", error: "boom" }), "Done", after)).toBe("Done");
  });
});
