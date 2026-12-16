import { describe, expect, it } from "vitest";
import { mergeCommands, pluginCommandAt } from "./plugins";

const agent = [{ name: "compact", description: "", hint: null }];
const plugin = [
  { name: "notes", description: "", hint: "[tag]", plugin: "Notes" },
  { name: "compact", description: "", hint: null, plugin: "Other" },
];

describe("plugin commands", () => {
  it("adds plugin commands after the agent's, which keep their names", () => {
    expect(mergeCommands(agent, plugin).map((c) => [c.name, c.plugin])).toEqual([
      ["compact", undefined],
      ["notes", "Notes"],
    ]);
    expect(mergeCommands(agent, [])).toBe(agent);
  });

  it("finds a plugin command at the start of a message", () => {
    const all = mergeCommands(agent, plugin);
    expect(pluginCommandAt("/notes v1.2\nmore", all)).toEqual({ name: "notes", args: "v1.2\nmore" });
    expect(pluginCommandAt("  /notes", all)).toEqual({ name: "notes", args: "" });
    expect(pluginCommandAt("/compact", all)).toBeNull();
    expect(pluginCommandAt("say /notes", all)).toBeNull();
  });
});
