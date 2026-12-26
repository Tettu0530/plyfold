// @vitest-environment happy-dom
import { expect, test, vi } from "vitest";

import { profileRecipientId } from "@/lib/sessionAddress";
import { groupTools } from "@/state/toolGroups";
import type { TranscriptItem } from "@/state/transcript";
import { turnEnds } from "./Conversation";
import type { RemoteSession } from "./feed";
import { listed } from "./HomeScreen";
import { addressed, stillNamed } from "./mentions";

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
