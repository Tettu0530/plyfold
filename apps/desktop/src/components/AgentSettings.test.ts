import { describe, expect, it } from "vitest";

import type { AgentInfo } from "@/lib/types";
import { hasUpdate, parseArgs, parseEnv } from "./AgentSettings";

const agent = (version: string | null, latest: string | null): AgentInfo => ({
  id: "claude",
  name: null,
  kind: "built_in",
  changed: false,
  command: "npx",
  args: [],
  env: {},
  version,
  latest,
  used_by: [],
});

describe("agent launch fields", () => {
  it("reads one argument per line and skips blank lines", () => {
    expect(parseArgs("-y\n\n  @scope/pkg@1.2.3  \n")).toEqual(["-y", "@scope/pkg@1.2.3"]);
  });

  it("reads KEY=value lines, keeping = inside the value", () => {
    expect(parseEnv("A=1\n\nB=x=y\nC=")).toEqual({ env: { A: "1", B: "x=y", C: "" }, bad: null });
  });

  it("reports a line that is not KEY=value", () => {
    expect(parseEnv("A=1\nnope").bad).toBe("nope");
    expect(parseEnv("=1").bad).toBe("=1");
  });

  it("offers an update only when the registry has another version", () => {
    expect(hasUpdate(agent("0.117.1", "0.118.0"))).toBe(true);
    expect(hasUpdate(agent("0.118.0", "0.118.0"))).toBe(false);
    expect(hasUpdate(agent("0.117.1", null))).toBe(false);
    expect(hasUpdate(agent(null, "1.5.29"))).toBe(true);
  });
});
