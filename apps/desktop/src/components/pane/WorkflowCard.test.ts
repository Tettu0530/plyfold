import { describe, expect, it } from "vitest";

import type { WorkflowRecord } from "@/lib/types";
import { mergeWorkflow } from "@/state/store";
import { isWorkflowCall, requestedWorkflow } from "./WorkflowCard";

const record = (script: string, status: WorkflowRecord["status"]): WorkflowRecord => ({
  id: "w1",
  session_id: "s1",
  title: "t",
  script,
  inputs: null,
  profile: null,
  concurrency: 4,
  status,
  phase: null,
  log: [],
  sessions: [],
  result: null,
  error: null,
  created_at: 1,
  finished_at: null,
});

describe("workflow calls", () => {
  it("recognizes run_workflow however the agent names the tool", () => {
    expect(isWorkflowCall({ toolName: "mcp__plyfold-mailbox__run_workflow", title: "" })).toBe(true);
    expect(isWorkflowCall({ toolName: null, title: "plyfold-mailbox.run_workflow" })).toBe(true);
    expect(isWorkflowCall({ toolName: "mcp__plyfold-mailbox__delegate", title: "" })).toBe(false);
  });

  it("reads the workflow id from the tool's answer", () => {
    expect(requestedWorkflow('{"workflow":"wabc","status":"awaiting_approval"}')).toBe("wabc");
    expect(requestedWorkflow('{"error":"no"}')).toBeNull();
    expect(requestedWorkflow("")).toBeNull();
  });

  it("keeps the script it already has when an update leaves it out", () => {
    const merged = mergeWorkflow(record("return 1;", "pending"), record("", "running"));
    expect(merged.script).toBe("return 1;");
    expect(merged.status).toBe("running");
    expect(mergeWorkflow(undefined, record("", "running")).script).toBe("");
  });
});
