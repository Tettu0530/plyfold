import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("names and commands that differ per OS", () => {
  it.each([
    ["MacIntel", "pane.revealMac", "brew install gh"],
    ["Win32", "pane.revealWindows", "winget install --id GitHub.cli"],
    ["Linux x86_64", "pane.revealLinux", "https://cli.github.com"],
  ])("on %s", async (platform, reveal, gh) => {
    vi.resetModules();
    vi.stubGlobal("navigator", { platform, userAgent: "" });
    const { REVEAL_LABEL, GH_INSTALL } = await import("./platform");
    expect([REVEAL_LABEL, GH_INSTALL]).toEqual([reveal, gh]);
  });
});
