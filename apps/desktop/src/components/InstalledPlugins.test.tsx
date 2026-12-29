// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { PluginInfo } from "@/lib/types";
import { usePluginPackage } from "@/state/pluginPackage";
import { InstalledPlugins } from "./InstalledPlugins";
import { PluginInstallDialog } from "./PluginInstallDialog";

const base: PluginInfo = {
  id: "p",
  name: "Example",
  version: "1.0.0",
  description: null,
  scope: "user",
  repo: null,
  dir: "/plugins/p",
  state: { kind: "loaded" },
  hash: "h",
  commands: [],
  providers: [],
  permissions: [],
  hooks: [],
  hooks_enabled: true,
};
const sources = [{ id: "s", name: "Open issues", script: "s.js" }];
const reports = [{ id: "r", name: "cargo test", commands: ["cargo test"] }];
const context = [{ agents: ["claude"], command: "/context" }];

let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  usePluginPackage.setState(usePluginPackage.getInitialState(), true);
});

it.each([
  ["sources", { sources }, "Open issues"],
  ["reports", { reports }, "cargo test"],
  ["context", { context }, "/context"],
])("opens a plugin that has only %s", async (_, part, text) => {
  await act(async () => root.render(<InstalledPlugins plugins={[{ ...base, ...part }]} registry={null} query="" onChanged={() => {}} />));
  const row = document.querySelector<HTMLButtonElement>("li button")!;
  expect(row.disabled).toBe(false);
  await act(async () => row.click());
  expect(document.getElementById("plugin-details-user-p")?.textContent).toContain(text);
});

it("lists sources, reports, context and keys before a plugin is installed", async () => {
  const plugin: PluginInfo = { ...base, sources, reports, context, secrets: [{ name: "token", label: "API token", url: null }] };
  usePluginPackage.setState({ preview: { plugin, installed: null } as never });
  await act(async () => root.render(<PluginInstallDialog />));
  const text = document.querySelector('[role="dialog"]')!.textContent!;
  for (const part of ["Open issues", "cargo test", "Claude Code", "/context", "API token"]) expect(text).toContain(part);
});
