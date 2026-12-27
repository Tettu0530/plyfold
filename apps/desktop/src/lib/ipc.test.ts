import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ made: [] as [string, Record<string, unknown>][], answer: (_cmd: string): unknown => null }));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: (v: unknown) => void;
    constructor(handler: (v: unknown) => void = () => {}) {
      this.onmessage = handler;
    }
  },
  invoke: (cmd: string, args: Record<string, unknown>) => {
    calls.made.push([cmd, args]);
    return Promise.resolve(calls.answer(cmd));
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import type { EngineEvent, SessionRecord } from "./types";
import { besides, computerOf, markFor, plainOf } from "./computerMark";
import { Channel, invoke, invokeOn, markEvent, route } from "./ipc";

const A = "00112233445566aa";
const B = "ffeeddccbbaa9988";
const record = { id: "s1", repo_path: "/code/app", worktree_path: null, delegate_of: "s0", profile: "claude", title: "t" } as unknown as SessionRecord;

beforeEach(() => {
  calls.made = [];
  calls.answer = () => null;
});

describe("which computer a call goes to", () => {
  it("leaves this computer's calls as they are", async () => {
    await invoke("cancel", { id: "s1" });
    expect(calls.made).toEqual([["cancel", { id: "s1" }]]);
  });

  it("sends a marked one there without the marks", async () => {
    await invoke("read_text_file", { path: markFor(A, "/code/app/a.ts") });
    expect(calls.made).toEqual([["link_invoke", { pc: A, cmd: "read_text_file", args: { path: "/code/app/a.ts" } }]]);
  });

  it("finds marks inside lists and objects, and refuses two computers at once", () => {
    expect(route({ ids: [markFor(A, "s1"), markFor(A, "s2")] })).toEqual({ pc: A, args: { ids: ["s1", "s2"] } });
    expect(() => route({ base: markFor(A, "s1"), source: markFor(B, "s2") })).toThrow();
  });

  it("never lets what someone wrote choose the computer", () => {
    const text = markFor(B, "hello");
    expect(route({ id: "s1", text })).toEqual({ pc: null, args: { id: "s1", text } });
    expect(route({ id: markFor(A, "s1"), text })).toEqual({ pc: A, args: { id: "s1", text } });
  });

  it("does not open another computer's file with this one's programs", async () => {
    await expect(invoke("open_file_default", { path: markFor(A, "/x.sh") })).rejects.toThrow();
    expect(calls.made).toEqual([]);
  });
});

describe("what comes back", () => {
  it("is marked where the page hands it back later", async () => {
    calls.answer = () => [record];
    const [r] = await invokeOn<SessionRecord[]>(A, "list_sessions");
    expect(r).toMatchObject({
      id: markFor(A, "s1"),
      repo_path: markFor(A, "/code/app"),
      worktree_path: null,
      delegate_of: markFor(A, "s0"),
      profile: "claude",
    });
  });

  it("marks an event's session, and nothing an agent chose", () => {
    const e = markEvent(A, { type: "permission_resolved", session_id: "s1", permission_id: "p1", option_id: "allow" } as EngineEvent);
    expect(e).toEqual({ type: "permission_resolved", session_id: markFor(A, "s1"), permission_id: "p1", option_id: "allow" });
  });

  it("keeps a linked computer's terminal apart from one with the same number here", async () => {
    calls.answer = (cmd) => (cmd === "link_stream" ? 7 : null);
    const id = await invoke<number>("start_terminal", { session: markFor(A, "s1"), rows: 1, cols: 1, output: new Channel() });
    expect(id).not.toBe(7);
    calls.made = [];
    await invoke("write_terminal", { terminal: id, data: [1] });
    await invoke("write_terminal", { terminal: 7, data: [2] });
    expect(calls.made).toEqual([
      ["link_invoke", { pc: A, cmd: "write_terminal", args: { terminal: 7, data: [1] } }],
      ["write_terminal", { terminal: 7, data: [2] }],
    ]);
  });
});

it("reads and takes off a mark", () => {
  expect(computerOf(markFor(A, "/x"))).toBe(A);
  expect(computerOf("pc-1!x")).toBeNull();
  expect(plainOf(markFor(A, "/x"))).toBe("/x");
  expect(besides(markFor(A, "/code"), "/etc/hosts")).toBe(markFor(A, "/etc/hosts"));
  expect(besides("/code", "/etc/hosts")).toBe("/etc/hosts");
});
