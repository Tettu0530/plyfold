// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";

import { setLang } from "@/i18n";
import type { WorkflowAccess } from "@/lib/types";
import { AccessPicker } from "./workflowParts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let chosen: WorkflowAccess[];

function Picker({ unrestricted }: { unrestricted?: boolean }) {
  const [value, setValue] = useState<WorkflowAccess>("full_access");
  return (
    <AccessPicker
      value={value}
      unrestricted={unrestricted}
      onChange={(v) => {
        chosen.push(v);
        setValue(v);
      }}
    />
  );
}

const show = (unrestricted?: boolean) => act(() => root.render(<Picker unrestricted={unrestricted} />));
const button = (name: string) => [...document.querySelectorAll("button")].find((b) => b.textContent === name);
const press = (name: string) => act(() => button(name)!.click());
const dialog = () => document.querySelector("[role=alertdialog]");

beforeEach(() => {
  setLang("en");
  chosen = [];
  const host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
});

it("chooses the level without limits only after its warning", () => {
  show();
  press("Unrestricted");
  expect(dialog()).not.toBeNull();
  expect(chosen).toEqual([]);
  expect(document.activeElement?.textContent).toBe("Cancel");
  press("Cancel");
  expect(dialog()).toBeNull();
  expect(chosen).toEqual([]);
  press("Unrestricted");
  press("Use unrestricted");
  expect(dialog()).toBeNull();
  expect(chosen).toEqual(["unrestricted"]);
});

it("asks nothing for the other levels", () => {
  show();
  press("Read-only");
  expect(dialog()).toBeNull();
  expect(chosen).toEqual(["read_only"]);
});

it("leaves the level out where it cannot be chosen", () => {
  show(false);
  expect(button("Full access")).toBeDefined();
  expect(button("Unrestricted")).toBeUndefined();
});
