// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { t } from "@/i18n";
import { api } from "@/lib/api";
import type { ProfileDetail, ProfileForm, ProfileSummary } from "@/lib/types";
import { useStore } from "@/state/store";
import { Editor } from "./ProfilesView";

const agent = (name: string, config_dir_env: string | null): ProfileSummary => ({
  name,
  agent: name,
  label: "default",
  isolate: false,
  keyed: false,
  uses_key: false,
  custom_provider: false,
  config_dir_env,
});

let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  useStore.setState({ profiles: [agent("codex", "CODEX_HOME"), agent("antigravity-acp", "GEMINI_HOME"), agent("added", null)] });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  useStore.setState({ profiles: [] });
  vi.restoreAllMocks();
});

const show = (name: string, saved: string | null = null) =>
  act(async () => root.render(<Editor agent={name} name={saved} sessions={0} onCheck={() => {}} onSaved={() => {}} onDeleted={() => {}} />));
const field = (id: string) => document.getElementById(id);

it("offers a directory of its own only where the agent has a variable for it", async () => {
  await show("codex");
  expect(field("pf-iso")?.getAttribute("aria-checked")).toBe("true");
  expect(field("pf-configdir")).not.toBeNull();
  act(() => root.render(null));
  await show("added");
  expect(field("pf-iso")).toBeNull();
  expect(field("pf-configdir")).toBeNull();
});

it("shows Antigravity's config directory for a new profile, and no model it could not set", async () => {
  await show("antigravity-acp");
  expect(field("pf-configdir")).not.toBeNull();
  expect(field("pf-model")).toBeNull();
  act(() => root.render(null));
  await show("codex");
  expect(field("pf-model")).not.toBeNull();
});

it("saves a profile without a directory of its own when the agent has no variable for it", async () => {
  const form: ProfileForm = { name: "mine", agent: "added", label: null, auth: "login", base_url: null, isolate: true, mcp: [] };
  const detail: ProfileDetail = {
    form,
    supported: ["login"],
    key_var: null,
    key_account: null,
    key_set: false,
    key_tail: null,
    shared_with: [],
    config_dir_env: null,
  };
  vi.spyOn(api, "profileDetail").mockResolvedValue(detail);
  vi.spyOn(api, "listProfiles").mockResolvedValue([]);
  const save = vi.spyOn(api, "saveProfile").mockResolvedValue(undefined);
  await show("added", "mine");
  // It was saved with the switch on, which kept it from starting: Save is offered at once
  const button = [...document.querySelectorAll("button")].at(-1)!;
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(save.mock.calls[0]?.[0].isolate).toBe(false);
});

it("lists a custom endpoint's models without the CLI and puts the picked one in the field", async () => {
  const form: ProfileForm = { name: "gw", agent: "codex", label: null, auth: "custom", base_url: "https://gw.test/v1", isolate: true, mcp: [] };
  const detail: ProfileDetail = {
    form,
    supported: ["login", "api", "custom"],
    key_var: "KEY",
    key_account: "gw/KEY",
    key_set: true,
    key_tail: null,
    shared_with: [],
    config_dir_env: "CODEX_HOME",
  };
  vi.spyOn(api, "profileDetail").mockResolvedValue(detail);
  const list = vi.spyOn(api, "endpointModels").mockResolvedValue([{ id: "m-1", name: null, efforts: [] }]);
  await show("codex", "gw");
  const choose = [...document.querySelectorAll("button")].find((b) => b.textContent === t("profiles.modelChoose"))!;
  await act(async () => choose.click());
  expect(list).toHaveBeenCalledWith("codex", "https://gw.test/v1", null, "gw");
  await act(async () => document.querySelector<HTMLElement>('[role="option"]')!.click());
  expect((field("pf-model") as HTMLInputElement).value).toBe("m-1");
});

it("keeps the usual directory of a Codex profile that has a custom key and no base URL", async () => {
  const form: ProfileForm = { name: "mine", agent: "codex", label: null, auth: "custom", base_url: null, isolate: false, mcp: [] };
  const detail: ProfileDetail = {
    form,
    supported: ["login", "api", "custom"],
    key_var: "PLYFOLD_PROVIDER_KEY",
    key_account: "mine/PLYFOLD_PROVIDER_KEY",
    key_set: true,
    key_tail: null,
    shared_with: [],
    config_dir_env: "CODEX_HOME",
  };
  vi.spyOn(api, "profileDetail").mockResolvedValue(detail);
  vi.spyOn(api, "listProfiles").mockResolvedValue([]);
  const save = vi.spyOn(api, "saveProfile").mockResolvedValue(undefined);
  await show("codex", "mine");
  const own = field("pf-iso") as HTMLButtonElement;
  expect(own.getAttribute("aria-checked")).toBe("false");
  expect(own.disabled).toBe(false);
  await act(async () => own.click());
  await act(async () => own.click());
  const label = field("pf-label") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(label, "Renamed");
    label.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => [...document.querySelectorAll("button")].at(-1)!.click());
  expect(save.mock.calls[0]?.[0]).toMatchObject({ label: "Renamed", isolate: false });
});
