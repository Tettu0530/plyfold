import { describe, expect, it } from "vitest";

import { dismissSetup, setSetupProgress, useSetups } from "./setups";

describe("setup progress", () => {
  it("keeps the latest state per session and forgets a dismissed one", () => {
    setSetupProgress("a", { state: "asking", commands: ["npm ci"] });
    setSetupProgress("b", { state: "running", commands: ["make"], current: 0 });
    setSetupProgress("a", { state: "failed", commands: ["npm ci"], failed: 0, output: "boom", timed_out: false });
    expect(useSetups.getState().a?.state).toBe("failed");
    expect(useSetups.getState().b?.state).toBe("running");
    dismissSetup("a");
    expect(useSetups.getState().a).toBeUndefined();
    setSetupProgress("b", null);
    expect(useSetups.getState()).toEqual({});
  });
});
