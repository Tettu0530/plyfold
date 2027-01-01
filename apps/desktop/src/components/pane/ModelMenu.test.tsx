// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

import { t } from "@/i18n";
import type { ConfigOption } from "@/lib/types";
import { ModelMenu } from "./ModelMenu";

afterEach(() => {
  document.body.replaceChildren();
  vi.useRealTimers();
});

it("spins in the chip while a model change is on its way", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  const model = {
    id: "model",
    category: "model",
    name: "Model",
    current: "a",
    choices: [
      { value: "a", name: "A" },
      { value: "b", name: "B" },
    ],
  } as unknown as ConfigOption;
  let done = () => {};
  const onSet = vi.fn(() => new Promise<void>((resolve) => (done = resolve)));
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<ModelMenu agent="claude" model={model} effort={null} onSet={onSet} />));
  const chip = host.querySelector("button")!;
  await act(async () => void chip.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  await act(async () => document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')[1].click());
  expect(onSet).toHaveBeenCalledWith("model", "b");
  expect(chip.getAttribute("aria-busy")).toBeNull();
  await act(async () => void vi.advanceTimersByTime(200));
  expect(chip.getAttribute("aria-busy")).toBe("true");
  await act(async () => done());
  expect(chip.getAttribute("aria-busy")).toBeNull();
  act(() => root.unmount());
});

it("reads the list again on request, with the menu left open", async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const model = { id: "model", category: "model", name: "Model", current: "a", choices: [{ value: "a", name: "A" }] } as unknown as ConfigOption;
  const run = vi.fn();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const show = (reading: boolean, error: string | null) =>
    act(async () => root.render(<ModelMenu agent="claude" model={model} effort={null} onSet={() => {}} refresh={{ reading, error, run }} />));
  await show(false, null);
  await act(async () => void host.querySelector("button")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const button = () => document.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.modelRefresh")}"]`)!;
  await act(async () => button().click());
  expect(run).toHaveBeenCalledOnce();
  await show(true, null);
  expect(button().disabled).toBe(true);
  await show(false, "signed out");
  expect(document.querySelector('[role="alert"]')!.textContent).toContain("signed out");
  act(() => root.unmount());
});
