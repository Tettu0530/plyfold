import { describe, expect, it } from "vitest";

import type { EventRecord } from "@/lib/types";
import { fromHistory } from "./transcript";

const note = (id: number, payload: string) => ({ id, session_id: "s1", ts: id, kind: "note", payload }) as EventRecord;

describe("a context reset in the log", () => {
  it("is a divider, with the handoff note when there is one", () => {
    expect(fromHistory([note(1, "context:reset")]).items).toEqual([{ kind: "reset", note: null }]);
    expect(fromHistory([note(1, "context:reset\nGoal: ship\n- a")]).items).toEqual([{ kind: "reset", note: "Goal: ship\n- a" }]);
    expect(fromHistory([note(1, "context:resetting")]).items).toEqual([{ kind: "notice", text: "context:resetting" }]);
  });
});
