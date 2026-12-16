import { describe, expect, it } from "vitest";

import { providerHosts } from "@/components/PluginInstallDialog";
import type { PluginInfo } from "@/lib/types";
import { isPackage } from "./pluginPackage";

describe("plugin packages", () => {
  it("recognises a package by its extension", () => {
    expect(isPackage("/tmp/OpenKodo.plyfold-plugin")).toBe(true);
    expect(isPackage("C:\\x\\a.PLYFOLD-PLUGIN")).toBe(true);
    expect(isPackage("/tmp/notes.zip")).toBe(false);
  });

  it("lists every host a provider calls once", () => {
    const plugin = {
      providers: [
        {
          id: "x",
          name: "X",
          icon: null,
          endpoints: { anthropic: "https://api.x.dev", openai: "https://api.x.dev/v1" },
          models: { url: "https://api.x.dev/v1/models" },
          usage: { url: "https://usage.x.dev/u" },
        },
      ],
    } as unknown as PluginInfo;
    expect(providerHosts(plugin)).toEqual(["api.x.dev", "usage.x.dev"]);
  });
});
