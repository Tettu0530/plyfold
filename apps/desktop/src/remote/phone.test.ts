// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

import { profileRecipientId } from "@/lib/sessionAddress";
import { groupTools } from "@/state/toolGroups";
import { fromHistory, type TranscriptItem } from "@/state/transcript";
import type { EventRecord } from "@/lib/types";
import { Composer } from "./Composer";
import { createLogProjector, turnEnds } from "./Conversation";
import type { RemoteSession } from "./feed";
import { listed } from "./HomeScreen";
import { addressed, stillNamed } from "./mentions";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

// nav.ts asks for the width as it loads
vi.hoisted(() => {
  globalThis.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof matchMedia;
});

const codex = { id: profileRecipientId("work"), address: "Codex" };
const docs = { id: "s2", address: "docs" };

test("a message to a session loses the address that leads it", () => {
  expect(addressed("@docs read @a.md", { recipients: [docs], files: ["a.md", "b.md"] })).toEqual({
    text: "read @a.md",
    files: ["a.md"],
    to: { kind: "session", session: "s2" },
  });
});

test("a message to profiles keeps their addresses", () => {
  expect(addressed("@Codex fix it", { recipients: [codex], files: [] })).toEqual({
    text: "@Codex fix it",
    files: [],
    to: { kind: "profiles", profiles: [{ name: "work", address: "Codex" }] },
  });
});

test("an address alone is no message, and one that was deleted counts no more", () => {
  expect(addressed("@Codex ", { recipients: [codex], files: [] }).text).toBe("");
  expect(addressed("fix it", { recipients: [codex], files: ["a.md"] })).toEqual({ text: "fix it", files: [], to: null });
  expect(stillNamed("@docs hi", { recipients: [docs, codex], files: [] }).recipients).toEqual([docs]);
});

test("a turn's numbers go under its last answer, except a failed one's", () => {
  const stats = (error: string | null): TranscriptItem => ({ kind: "stats", stats: null, stopReason: null, error, endedAt: 1 });
  const items: TranscriptItem[] = [
    { kind: "user", text: "a" },
    { kind: "agent", text: "first" },
    { kind: "agent", text: "last" },
    stats(null),
    { kind: "agent", text: "broke" },
    stats("no"),
    { kind: "agent", text: "being written" },
  ];
  const { ends, attached } = turnEnds(groupTools(items), true);
  expect([...ends.keys()]).toEqual([2, 4]);
  expect(ends.get(4)).toBeNull();
  expect([...attached]).toEqual([3]);
  expect(turnEnds(groupTools(items), false).ends.has(6)).toBe(true);
});

test("a delegated session is listed only when the one that started it is gone", () => {
  const session = (id: string, delegate_of: string | null) => ({ id, delegate_of }) as RemoteSession;
  expect(listed([session("a", null), session("b", "a"), session("c", "gone")]).map((s) => s.id)).toEqual(["a", "c"]);
});

test("incremental log projection matches full fromHistory + groupTools across appends and resets", () => {
  const mk = (id: number, kind: EventRecord["kind"], payload: object): EventRecord => ({
    id,
    session_id: "s1",
    ts: id * 10,
    kind,
    payload: JSON.stringify(payload),
  });
  const e1 = mk(1, "frame_out", { method: "session/prompt", params: { sessionId: "acp", prompt: [{ type: "text", text: "Hi" }] } });
  const e2 = mk(2, "frame_in", { method: "session/update", params: { update: { sessionUpdate: "tool_call", toolCallId: "t1", status: "in_progress" } } });
  const e3 = mk(3, "frame_in", { method: "session/update", params: { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } } });
  const e4 = mk(4, "frame_in", {
    method: "session/update",
    params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } },
  });
  const e5 = mk(5, "frame_in", {
    method: "session/update",
    params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } } },
  });

  const project = createLogProjector();
  const batches = [
    [e1, e2],
    [e1, e2, e3],
    [e1, e2, e3, e4],
    [e1, e2, e3, e4, e5],
    [e1, e4],
  ];
  for (const events of batches) {
    const got = project(events)!;
    const expectedItems = fromHistory(events).items;
    expect(got.items).toEqual(expectedItems);
    expect(got.blocks).toEqual(groupTools(expectedItems));
  }
});

test("remote Composer skips offsetHeight reads on re-renders when resting does not change", () => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ profiles: [] })));
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const session: RemoteSession = {
    id: "s1",
    title: "Test",
    agent: "claude",
    profile: "claude",
    label: null,
    status: "working",
    chat: false,
    branch: null,
    folder: null,
    repo_path: null,
    pinned_at: null,
    sort_rank: null,
    delegate_of: null,
    updated_at: 1,
  };
  const noop = () => {};
  const renderComposer = (used: number) =>
    act(() => {
      root.render(
        createElement(Composer, {
          session,
          sessions: [session],
          asking: false,
          info: { session: "s1", options: [], locked: false, commands: [], used, size: 1000, started: 1 },
          quote: null,
          replies: 0,
          onQuote: noop,
          onSent: noop,
          onDetails: noop,
        }),
      );
    });

  renderComposer(10);
  const desc = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
  let reads = 0;
  Object.defineProperty(HTMLElement.prototype, "offsetHeight", {
    configurable: true,
    get() {
      reads++;
      return 48;
    },
  });
  try {
    for (let i = 0; i < 20; i++) renderComposer(20 + i);
    expect(reads).toBe(0);
  } finally {
    fetchSpy.mockRestore();
    if (desc) Object.defineProperty(HTMLElement.prototype, "offsetHeight", desc);
    act(() => root.unmount());
    container.remove();
  }
});
