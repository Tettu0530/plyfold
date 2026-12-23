import { describe, expect, it, vi } from "vitest";

import type { AgentForm, PermissionChoice, SessionRecord, VerifyResult, WorkflowRecord } from "@/lib/types";
import { allowAll, allowAllKinds, allowAllTargets, collectInbox, groupInbox, inboxCount, singleChoice, type InboxSource } from "./inbox";
import type { PendingPermission } from "./transcript";

const record = (id: string, patch: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  title: `title ${id}`,
  profile: "p",
  agent: "claude",
  repo_path: "/repo",
  worktree_path: null,
  branch: null,
  base_ref: null,
  acp_session_id: null,
  status: "awaiting_permission",
  created_at: 1,
  updated_at: 10,
  ...patch,
});

const OPTIONS: PermissionChoice[] = [
  { option_id: "once", name: "Allow", kind: "allow_once" },
  { option_id: "always", name: "Always", kind: "allow_always" },
  { option_id: "no", name: "Deny", kind: "reject_once" },
];

const permission = (id: string, kind: string, at: number, options = OPTIONS): PendingPermission => ({
  permissionId: id,
  title: `run ${id}`,
  toolCall: { kind },
  options,
  at,
});

const workflow = (id: string, session: string, patch: Partial<WorkflowRecord> = {}): WorkflowRecord => ({
  id,
  session_id: session,
  title: `workflow ${id}`,
  script: "",
  inputs: null,
  profile: null,
  concurrency: 4,
  status: "running",
  phase: null,
  log: [],
  agents: [],
  result: null,
  error: null,
  created_at: 5,
  finished_at: null,
  governance: { access: "workspace_write", profiles: [], max_sessions: 50, budget_tokens: null },
  audit: [],
  tokens: 0,
  ...patch,
});

const source = (patch: Partial<InboxSource>): InboxSource => ({
  records: {},
  pending: {},
  workflows: {},
  readAttention: {},
  verifications: {},
  dismissedChecks: {},
  ...patch,
});

const failed = (command: string): VerifyResult => ({ command, status: "failed", exit_code: 1, duration_ms: 10, output: "", truncated: false });
const passed = (command: string): VerifyResult => ({ ...failed(command), status: "passed", exit_code: 0 });

describe("collectInbox", () => {
  it("lists every kind of request and counts each one", () => {
    const form: AgentForm = { id: "f1", message: "Which?", schema: { properties: { pick: { type: "string", enum: ["a", "b"] } } }, at: 30 };
    const results = [passed("npm test"), failed("npm run lint")];
    const items = collectInbox(
      source({
        records: {
          s1: record("s1"),
          s2: record("s2", { status: "error", updated_at: 40 }),
          s3: record("s3", { status: "idle", run_group: "g1" }),
          parent: record("parent", { status: "working" }),
        },
        pending: { s1: { permissions: [permission("p1", "execute", 20)], forms: [form] } },
        workflows: {
          w1: workflow("w1", "parent", { status: "pending", created_at: 50 }),
          w2: workflow("w2", "parent", {
            question: { question: "Which area?", options: [{ label: "API", description: null }], multiple: false, other: false },
            audit: [{ at: 60, kind: "asked", session: null, text: "Which area?" }],
          }),
        },
        verifications: { g1: { results: { s3: results }, current: {} } },
      }),
    );
    expect(items.map((i) => i.kind)).toEqual(["workflowQuestion", "workflowApproval", "error", "question", "permission", "checkFailed"]);
    expect(inboxCount(items)).toBe(6);
    const check = items.find((i) => i.kind === "checkFailed");
    expect(check?.kind === "checkFailed" && check.commands).toEqual(["npm run lint"]);
  });

  it("never counts a session that finished well, nor one set aside", () => {
    const items = collectInbox(
      source({
        records: {
          done: record("done", { status: "idle" }),
          seen: record("seen", { status: "error" }),
          gone: record("gone", { status: "error", trashed_at: 1 }),
        },
        readAttention: { seen: { status: "error", at: 10 } },
      }),
    );
    expect(inboxCount(items)).toBe(0);
  });

  it("leaves out checks still running and ones set aside until they run again", () => {
    const results = [failed("cargo test")];
    const base = { records: { s1: record("s1", { status: "idle", run_group: "g" }) } };
    expect(inboxCount(collectInbox(source({ ...base, verifications: { g: { results: { s1: results }, current: { s1: "cargo test" } } } })))).toBe(0);
    const dismissed = { [`g\0s1`]: results };
    expect(inboxCount(collectInbox(source({ ...base, verifications: { g: { results: { s1: results }, current: {} } }, dismissedChecks: dismissed })))).toBe(0);
    // Checked again: new results, back in the inbox
    expect(
      inboxCount(collectInbox(source({ ...base, verifications: { g: { results: { s1: [failed("cargo test")] }, current: {} } }, dismissedChecks: dismissed }))),
    ).toBe(1);
  });
});

describe("collectInbox: Ultra Workflows", () => {
  const ultra = (tasks: NonNullable<WorkflowRecord["ultra"]>["tasks"]): WorkflowRecord["ultra"] => ({
    goal: "g",
    orchestrator_profile: "p",
    orchestrator: "orch",
    tasks,
    deadline_at: null,
    restarts: 0,
    wakes: 0,
    nudges: 0,
  });
  const task = (id: string, patch: Partial<NonNullable<WorkflowRecord["ultra"]>["tasks"][number]>) => ({
    id,
    title: `task ${id}`,
    detail: "",
    depends_on: [],
    profile: null,
    access: null,
    workspace: null,
    status: "ended" as const,
    session: null,
    outcome: "failed",
    error: "boom",
    data: null,
    branch: null,
    changes: null,
    note: null,
    unreported: true,
    runs: 1,
    ...patch,
  });

  it("lists a failed task run under its workflow until it is judged or set aside", () => {
    const records = { parent: record("parent", { status: "idle" }), s1: record("s1", { status: "idle" }), s2: record("s2", { status: "error" }) };
    const w = workflow("w1", "parent", {
      ultra: ultra([
        task("a", { session: "s1" }),
        task("b", { session: "s2" }),
        task("c", { outcome: "done", session: "s1" }),
        task("d", { status: "done" }),
        task("e", {}),
      ]),
    });
    const items = collectInbox(source({ records, workflows: { w1: w } }));
    const failedTasks = items.filter((i) => i.kind === "taskFailed");
    // b's session stopped with an error, which is listed as that; e never got a session, so it points at the orchestrator
    expect(failedTasks.map((i) => [i.sessionId, i.kind === "taskFailed" && i.taskId])).toEqual([
      ["s1", "a"],
      ["orch", "e"],
    ]);
    expect(failedTasks.every((i) => i.group?.kind === "workflow" && i.group.id === "w1")).toBe(true);
    const dismissed = collectInbox(source({ records, workflows: { w1: w }, dismissedTasks: { "task:w1:a:1": true } }));
    expect(dismissed.filter((i) => i.kind === "taskFailed").map((i) => i.kind === "taskFailed" && i.taskId)).toEqual(["e"]);
  });

  it("lists a workflow that failed while the app ran, until set aside", () => {
    const records = { parent: record("parent", { status: "idle" }) };
    const workflows = { w1: workflow("w1", "parent", { status: "failed", error: "time limit" }), w2: workflow("w2", "parent", { status: "failed" }) };
    const items = collectInbox(source({ records, workflows, failedWorkflows: { w1: 50 } }));
    expect(items.map((i) => i.key)).toEqual(["failed:w1"]);
    expect(collectInbox(source({ records, workflows, failedWorkflows: {} }))).toEqual([]);
  });
});

describe("groupInbox", () => {
  it("groups by comparison or workflow, then by session, newest group first", () => {
    const items = collectInbox(
      source({
        records: {
          a: record("a", { run_group: "g" }),
          b: record("b", { run_group: "g" }),
          child: record("child"),
          lone: record("lone"),
          parent: record("parent"),
        },
        pending: {
          a: { permissions: [permission("pa1", "execute", 10), permission("pa2", "execute", 12)], forms: [] },
          b: { permissions: [permission("pb", "execute", 11)], forms: [] },
          child: { permissions: [permission("pc", "edit", 30)], forms: [] },
          lone: { permissions: [permission("pl", "read", 20)], forms: [] },
        },
        workflows: {
          w: workflow("w", "parent", {
            agents: [{ session: "child", phase: null, title: "", prompt: "", profile: "p", model: null, effort: null, started_at: 1, finished_at: null }],
          }),
        },
      }),
    );
    const groups = groupInbox(items);
    expect(groups.map((g) => g.key)).toEqual(["workflow:w", "session:lone", "comparison:g"]);
    const comparison = groups[2];
    expect(comparison.sessions.map((s) => s.sessionId)).toEqual(["a", "b"]);
    // Oldest first within a session, as they came
    expect(comparison.sessions[0].items.map((i) => i.key)).toEqual(["permission:a:pa1", "permission:a:pa2"]);
  });
});

describe("allow all", () => {
  const group = () =>
    groupInbox(
      collectInbox(
        source({
          records: { a: record("a", { run_group: "g" }), b: record("b", { run_group: "g" }) },
          pending: {
            a: { permissions: [permission("p1", "execute", 1), permission("p2", "edit", 2)], forms: [] },
            b: {
              permissions: [permission("p3", "execute", 3), permission("p4", "execute", 4, [{ option_id: "no", name: "Deny", kind: "reject_once" }])],
              forms: [],
            },
          },
        }),
      ),
    )[0];

  it("is offered only for a tool kind with more than one request that can be allowed", () => {
    expect(allowAllKinds(group())).toEqual([{ toolKind: "execute", count: 2 }]);
  });

  it("lists exactly the requests it will allow once, and answers each", async () => {
    const targets = allowAllTargets(group(), "execute");
    expect(targets.map((t) => [t.sessionId, t.permission.permissionId, t.optionId])).toEqual([
      ["b", "p3", "once"],
      ["a", "p1", "once"],
    ]);
    const respond = vi.fn(async (_s: string, permissionId: string) => {
      if (permissionId === "p3") throw new Error("already answered");
    });
    await allowAll(targets, respond);
    expect(respond).toHaveBeenCalledTimes(2);
    expect(respond).toHaveBeenCalledWith("a", "p1", "once");
  });
});

describe("singleChoice", () => {
  it("answers in place only a question with one field to pick from", () => {
    const one: AgentForm = { id: "f", message: "", schema: { properties: { x: { type: "string", oneOf: [{ const: "a", title: "A" }] } } } };
    expect(singleChoice(one)?.choices).toEqual([{ const: "a", title: "A" }]);
    const text: AgentForm = { id: "f", message: "", schema: { properties: { x: { type: "string" } } } };
    expect(singleChoice(text)).toBeNull();
    const two: AgentForm = { id: "f", message: "", schema: { properties: { x: { type: "string", enum: ["a"] }, y: { type: "string", enum: ["b"] } } } };
    expect(singleChoice(two)).toBeNull();
  });
});
