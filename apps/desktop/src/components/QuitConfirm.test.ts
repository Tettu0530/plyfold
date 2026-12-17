import { describe, expect, it } from "vitest";

import type { SessionRecord } from "@/lib/types";
import { workingSessions } from "./QuitConfirm";

const rec = (id: string, status: SessionRecord["status"], updated_at: number) => ({ id, status, updated_at, title: id }) as SessionRecord;

describe("workingSessions", () => {
  it("lists the sessions a quit would interrupt, newest first", () => {
    const records = Object.fromEntries(
      [
        rec("a", "idle", 1),
        rec("b", "working", 2),
        rec("c", "awaiting_permission", 3),
        rec("d", "stalled", 4),
        rec("e", "closed", 5),
        rec("f", "starting", 6),
      ].map((r) => [r.id, r]),
    );
    expect(workingSessions(records).map((r) => r.id)).toEqual(["f", "d", "c", "b"]);
  });
});
