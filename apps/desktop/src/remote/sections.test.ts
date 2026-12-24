import { beforeAll, expect, it, vi } from "vitest";

import type { RemoteSession } from "./feed";
import type { sectionsOf as SectionsOf } from "./HomeScreen";

let sectionsOf: typeof SectionsOf;
beforeAll(async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: () => {} }));
  ({ sectionsOf } = await import("./HomeScreen"));
});

it("lists running sessions first and the rest by day", () => {
  const now = new Date(2026, 11, 24, 9).getTime();
  const hour = 3_600_000;
  const s = (id: string, ago: number, status: RemoteSession["status"] = "idle") => ({ id, status, updated_at: now - ago * hour }) as RemoteSession;
  const sections = sectionsOf(
    [s("old", 24 * 30), s("today", 1), s("last night", 12), s("works", 50, "working"), s("this week", 24 * 4), s("just now", 0)],
    now,
  );
  expect(sections.map((x) => [x.label, x.sessions.map((y) => y.id)])).toEqual([
    ["status.working", ["works"]],
    ["remote.today", ["just now", "today"]],
    ["remote.yesterday", ["last night"]],
    ["remote.week", ["this week"]],
    ["remote.older", ["old"]],
  ]);
});
