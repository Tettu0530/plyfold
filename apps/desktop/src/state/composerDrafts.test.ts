import { expect, it, vi } from "vitest";

import type { Attached } from "@/lib/attachments";
import { dropComposerDrafts, dropUltraDraftsOf, readComposerDraft, saveComposerDraft } from "./composerDrafts";

it("keeps an unsent input until it is emptied or its session goes", () => {
  saveComposerDraft("s1", { text: "half a thought" });
  saveComposerDraft("draft:1", { text: "a new task", recipients: [{ id: "s2", address: "@two" }] });
  expect(readComposerDraft("s1")?.text).toBe("half a thought");
  expect(readComposerDraft("draft:1")?.recipients).toEqual([{ id: "s2", address: "@two" }]);

  // Sending empties the input, which forgets it
  saveComposerDraft("s1", { text: "  ", recipients: [], attachments: [] });
  expect(readComposerDraft("s1")).toBeUndefined();

  // A started or closed draft, or a deleted session, takes its input with it
  dropComposerDrafts(["draft:1"]);
  expect(readComposerDraft("draft:1")).toBeUndefined();
});

it("drops Ultra Workflow follow-up drafts when their owning session is deleted", () => {
  saveComposerDraft("ultra:s1:w1", { text: "continue" });
  saveComposerDraft("ultra:s2:w2", { text: "keep" });
  dropUltraDraftsOf(new Set(["s1"]));
  expect(readComposerDraft("ultra:s1:w1")).toBeUndefined();
  expect(readComposerDraft("ultra:s2:w2")?.text).toBe("keep");
  dropComposerDrafts(["ultra:s2:w2"]);
});

it("caches oversized attachment checks instead of re-stringifying them on every flush", () => {
  vi.useFakeTimers();
  const store = new Map<string, string>();
  const orig = globalThis.localStorage;
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
    },
  });
  const big = {
    id: "img1",
    preview: { kind: "image", name: "a.png", dataUrl: `data:image/png;base64,${"A".repeat(100_000)}` },
    wire: { kind: "image", mime: "image/png", data: "A".repeat(100_000) },
  } as unknown as Attached;
  try {
    saveComposerDraft("s-img", { text: "see image", attachments: [big] });
    vi.advanceTimersByTime(350);
    const spy = vi.spyOn(JSON, "stringify");
    for (let i = 0; i < 5; i++) {
      saveComposerDraft("s-other", { text: `typing ${i}` });
      vi.advanceTimersByTime(350);
    }
    expect(spy.mock.calls.filter(([arg]) => arg === big)).toHaveLength(0);
    spy.mockRestore();
  } finally {
    dropComposerDrafts(["s-img", "s-other"]);
    vi.advanceTimersByTime(350);
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: orig });
    vi.useRealTimers();
  }
});
