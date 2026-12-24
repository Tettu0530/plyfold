import { describe, expect, it } from "vitest";

import type { WorkflowAgent, WorkflowRecord } from "@/lib/types";
import { mergeWorkflow } from "@/state/store";
import { isWorkflowCall, newestPending } from "./WorkflowCard";
import { isWorkflowSender, phaseGroups, requestedWorkflow, workflowOutcome } from "./workflowParts";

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
  agents: [],
  result: null,
  error: null,
  created_at: 1,
  finished_at: null,
  governance: { access: "workspace_write", profiles: [], max_sessions: 50, budget_tokens: null },
  audit: [],
  tokens: 0,
});

describe("workflow calls", () => {
  it("recognizes run_workflow however the agent names the tool", () => {
    expect(isWorkflowCall({ toolName: "mcp__plyfold-mailbox__run_workflow", title: "" })).toBe(true);
    expect(isWorkflowCall({ toolName: null, title: "plyfold-mailbox.run_workflow" })).toBe(true);
    expect(isWorkflowCall({ toolName: "mcp__plyfold-mailbox__run_ultra_workflow", title: "" })).toBe(true);
    expect(isWorkflowCall({ toolName: "mcp__plyfold-mailbox__delegate", title: "" })).toBe(false);
  });

  it("reads the workflow id from the tool's answer", () => {
    expect(requestedWorkflow('{"workflow":"wabc","status":"awaiting_approval"}')).toBe("wabc");
    expect(requestedWorkflow('{"error":"no"}')).toBeNull();
    expect(requestedWorkflow("")).toBeNull();
  });

  it("keeps the script only while the workflow waits to be allowed", () => {
    expect(mergeWorkflow(record("return 1;", "pending"), record("", "pending")).script).toBe("return 1;");
    const running = mergeWorkflow(record("return 1;", "pending"), record("", "running"));
    expect(running.script).toBe("");
    expect(running.status).toBe("running");
  });

  it("groups agents by the phase they were called in, the current phase even before its first agent", () => {
    const agent = (session: string, phase: string | null): WorkflowAgent => ({
      session,
      phase,
      title: session,
      prompt: "",
      profile: "p",
      model: null,
      effort: null,
      started_at: null,
      finished_at: null,
    });
    const agents = [agent("a", "Explore"), agent("b", "Explore"), agent("c", "Build")];
    const groups = phaseGroups({ agents, phase: "Review", status: "running" });
    expect(groups.map((g) => [g.name, g.agents.map((a) => a.session)])).toEqual([
      ["Explore", ["a", "b"]],
      ["Build", ["c"]],
      ["Review", []],
    ]);
    expect(phaseGroups({ agents, phase: "Review", status: "done" })).toHaveLength(2);
  });

  it("finds the workflow a call still waits on: the session's newest one waiting to be allowed", () => {
    const w = (id: string, session_id: string, status: WorkflowRecord["status"], created_at: number) => ({ ...record("", status), id, session_id, created_at });
    const list = [w("a", "s1", "pending", 1), w("b", "s1", "pending", 3), w("c", "s1", "running", 5), w("d", "s2", "pending", 9)];
    const state = {
      workflows: Object.fromEntries(list.map((x) => [x.id, x])),
      workflowsBySession: { s1: ["a", "b", "c"], s2: ["d"] },
    };
    expect(newestPending(state, "s1")).toBe("b");
    expect(newestPending(state, "s3")).toBeNull();
  });

  it("reads a finished workflow's message, and tells it from a session's", () => {
    const text = JSON.stringify({ workflow: "wabc", title: "t", status: "failed", result: null, error: "boom", sessions: [] }, null, 2);
    expect(workflowOutcome(text)).toEqual({ id: "wabc", status: "failed", result: null, error: "boom" });
    expect(workflowOutcome(text + "\n\n[cut: the full result is in the workflow card]").id).toBeNull();
    expect(isWorkflowSender({ id: "wabc", title: "Workflow: fan out" })).toBe(true);
    expect(isWorkflowSender({ id: "wabc", title: "Superweave: fan out" })).toBe(true);
    expect(isWorkflowSender({ id: "s1", title: "Fix the tests" })).toBe(false);
    expect(isWorkflowSender({ id: "s1a2b", title: "Workflow: fake" })).toBe(false);
  });
});
