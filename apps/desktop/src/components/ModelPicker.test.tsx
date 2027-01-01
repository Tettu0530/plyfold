// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { t } from "@/i18n";
import type { ProviderModel } from "@/lib/types";
import { ModelPicker } from "./ModelPicker";

let root: Root;
const picked = vi.fn();
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  picked.mockReset();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

const open = async (load: () => Promise<ProviderModel[]>) => {
  await act(async () => root.render(<ModelPicker load={load} value={null} onPick={picked} />));
  await act(async () => document.querySelector("button")!.click());
};
const search = () => document.querySelector<HTMLInputElement>('input[role="combobox"]')!;
const type = (value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), value);
    search().dispatchEvent(new Event("input", { bubbles: true }));
  });
const press = (key: string) => act(async () => void search().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const rows = () => [...document.querySelectorAll('[role="option"]')].map((r) => r.textContent);

it("finds a listed model and takes it with Enter", async () => {
  await open(async () => [{ id: "big-1" }, { id: "small-1", name: "Small One" }] as ProviderModel[]);
  expect(rows()).toHaveLength(2);
  await type("one");
  await press("Enter");
  expect(picked).toHaveBeenCalledWith("small-1");
  expect(document.querySelector('[role="listbox"]')).toBeNull();
});

it("says why the list could not be read, and takes a typed name", async () => {
  await open(() => Promise.reject("HTTP 401"));
  expect(document.querySelector('[role="alert"]')!.textContent).toContain("HTTP 401");
  await type("my-model");
  expect(rows()).toEqual([t("profiles.modelUse", { model: "my-model" })]);
  await press("Enter");
  expect(picked).toHaveBeenCalledWith("my-model");
});
