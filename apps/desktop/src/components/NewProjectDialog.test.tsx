// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { t } from "@/i18n";
import { api } from "@/lib/api";
import { openNewProject, useNewProject } from "@/state/newProject";
import { useStore } from "@/state/store";
import { NewProjectDialog } from "./NewProjectDialog";

let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root.render(<NewProjectDialog />));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  useNewProject.setState({ open: false, draft: null });
  vi.restoreAllMocks();
});

const button = () => [...document.querySelectorAll("button")].find((b) => b.textContent === t("draft.newProjectCreate"))!;
const type = (id: string, value: string) =>
  act(async () => {
    const input = document.getElementById(id) as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
const submit = () => act(async () => void document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));

it("makes the project, sets the session that asked to it, and keeps the location for next time", async () => {
  const make = vi.spyOn(api, "createProject").mockResolvedValue("/code/app");
  useStore.getState().newDraft(undefined, undefined, true);
  const id = Object.keys(useStore.getState().drafts).at(-1)!;
  await act(async () => openNewProject(id));
  expect(button().disabled).toBe(true);
  await type("np-name", " app ");
  await type("np-parent", "/code");
  await submit();
  expect(make).toHaveBeenCalledWith("app", "/code");
  expect(useNewProject.getState().open).toBe(false);
  expect(useStore.getState().drafts[id].repo).toBe("/code/app");
  await act(async () => openNewProject());
  expect((document.getElementById("np-parent") as HTMLInputElement).value).toBe("/code");
});

it("stays open with the reason when the project could not be made", async () => {
  vi.spyOn(api, "createProject").mockRejectedValue("already there");
  await act(async () => openNewProject());
  await type("np-name", "app");
  await submit();
  expect(document.querySelector('[role="alert"]')!.textContent).toBe("already there");
  expect(button().disabled).toBe(false);
});
