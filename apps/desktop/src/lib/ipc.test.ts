import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ made: [] as [string, Record<string, unknown>][], direct: [] as string[], answer: (_cmd: string): unknown => null }));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage: (v: unknown) => void;
    constructor(handler: (v: unknown) => void = () => {}) {
      this.onmessage = handler;
    }
  },
  // What goes to the host is noted as the command it names
  invoke: (tauri: string, sent: Record<string, unknown>) => {
    const { cmd, args, ...beside } = tauri === "host" ? (sent as { cmd: string; args: Record<string, unknown> }) : { cmd: tauri, args: sent };
    calls.direct.push(tauri);
    calls.made.push([cmd, { ...args, ...beside }]);
    return new Promise((resolve) => resolve(calls.answer(cmd)));
  },
}));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

import type { EngineEvent, SessionRecord } from "./types";
import { besides, computerOf, markFor, plainOf } from "./computerMark";
import { Channel, invoke, invokeEach, invokeOn, markEvent, route } from "./ipc";

const A = "00112233445566aa";
const B = "ffeeddccbbaa9988";
const record = { id: "s1", repo_path: "/code/app", worktree_path: null, delegate_of: "s0", profile: "claude", title: "t" } as unknown as SessionRecord;

beforeEach(() => {
  calls.made = [];
  calls.direct = [];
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

describe("the way to this computer's app", () => {
  it("is the host, but for what needs the desktop", async () => {
    await invoke("list_sessions");
    await invoke("open_url", { url: "https://example.com" });
    await invoke("save_markdown_file", { suggestedName: markFor(A, "notes.md"), content: markFor(B, "# Transcript") });
    expect(calls.direct).toEqual(["host", "open_url", "save_markdown_file"]);
    expect(calls.made[2]).toEqual(["save_markdown_file", { suggestedName: markFor(A, "notes.md"), content: markFor(B, "# Transcript") }]);
  });

  it("passes a channel beside the arguments", async () => {
    const created = new Channel();
    await invoke("start_chat", { profile: "claude", title: "t", created });
    expect(calls.made).toEqual([["start_chat", { profile: "claude", title: "t", output: created }]]);
  });
});

describe("what comes back", () => {
  it("is a linked computer's own session after a PR was linked to it there", async () => {
    calls.answer = () => record;
    const text = markFor(B, "7");
    const back = await invoke<SessionRecord>("set_pull_request", { id: markFor(A, "s1"), reference: text });
    expect(calls.made).toEqual([["link_invoke", { pc: A, cmd: "set_pull_request", args: { id: "s1", reference: text } }]]);
    expect(back.id).toBe(markFor(A, "s1"));
  });

  it("is marked where the page hands it back later", async () => {
    calls.answer = () => [record];
    const [r] = await invokeOn<SessionRecord[]>(A, "list_sessions");
    expect(r).toMatchObject({
      id: markFor(A, "s1"),
      repo_path: markFor(A, "/code/app"),
      worktree_path: null,
      delegate_of: markFor(A, "s0"),
      profile: markFor(A, "claude"),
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

describe("what a linked computer is told and tells", () => {
  it("keeps its profiles apart from this one's, and names them plainly to it", async () => {
    calls.answer = () => [{ name: "claude", agent: "claude" }];
    expect(await invokeOn(A, "list_profiles")).toEqual([{ name: markFor(A, "claude"), agent: "claude" }]);
    const marked = markEvent(A, { type: "session_created", session: record } as EngineEvent) as { session: SessionRecord };
    expect(marked.session.profile).toBe(markFor(A, "claude"));

    // A conversation has no folder: its profile says where it runs
    calls.made = [];
    calls.answer = () => record;
    const chat = await invoke<SessionRecord>("start_chat", { profile: markFor(A, "claude"), title: "t", created: new Channel() });
    expect(calls.made[0]).toMatchObject(["link_stream", { pc: A, cmd: "start_chat", args: { profile: "claude", title: "t" } }]);
    expect(chat.id).toBe(markFor(A, "s1"));
  });

  it("hands over attached files as that computer can read them, or not at all", async () => {
    const id = markFor(A, "s1");
    const file = (path: string) => ({ kind: "file", path });
    await invoke("prompt", { id, text: "x", attachments: [file(markFor(A, "/code/app/a.ts"))] });
    expect(calls.made).toEqual([["link_invoke", { pc: A, cmd: "prompt", args: { id: "s1", text: "x", attachments: [file("/code/app/a.ts")] } }]]);

    calls.made = [];
    calls.answer = (cmd) => (cmd === "read_image" ? "data:image/png;base64,AAAA" : null);
    await invoke("prompt", { id, text: "x", attachments: [file("/here/shot.png")] });
    expect(calls.made[0]).toEqual(["read_image", { path: "/here/shot.png" }]);
    expect(calls.made[1][1]).toMatchObject({ args: { attachments: [{ kind: "image", data: "AAAA", mime: "image/png", name: "shot.png" }] } });

    calls.made = [];
    await expect(invoke("prompt", { id, text: "x", attachments: [file("/here/notes.txt")] })).rejects.toThrow("notes.txt");
    expect(calls.made).toEqual([]);
  });

  it("asks each computer about its own sessions, and does without one that does not answer", async () => {
    const ids = ["s1", markFor(A, "s1"), markFor(B, "s2")];
    calls.answer = (cmd) => (cmd === "link_invoke" ? [["s1", 5]] : [["s1", 3]]);
    expect(await invokeEach("worktree_sizes", ids.slice(0, 2))).toEqual([
      ["s1", 3],
      [markFor(A, "s1"), 5],
    ]);
    calls.answer = (cmd) => {
      if (cmd === "link_invoke") throw new Error("asleep");
      return [["s1", 3]];
    };
    expect(await invokeEach("worktree_sizes", ids)).toEqual([["s1", 3]]);
    await expect(invokeEach("worktree_sizes", ids.slice(1))).rejects.toThrow("asleep");
  });

  it("puts a session this computer asked for under the one that asked", async () => {
    const seen = markEvent(A, { type: "session_created", session: { ...record, delegate_of: "elsewhere:s7" } } as EngineEvent) as { session: SessionRecord };
    expect(seen.session.delegate_of).toBe("s7");
  });

  it("marks what a linked computer's trash let go", async () => {
    calls.answer = () => ({ deleted: ["s1"], kept: [] });
    expect(await invokeOn(A, "empty_trash", { removeWorktree: false })).toEqual({ deleted: [markFor(A, "s1")], kept: [] });
  });
});
