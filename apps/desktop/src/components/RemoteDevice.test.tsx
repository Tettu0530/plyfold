// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { setLang } from "@/i18n";
import { api } from "@/lib/api";
import type { RemoteAccess } from "@/lib/types";
import { type Device, DevicePage } from "./RemoteDevice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const phone = (over: Partial<Device>): Device =>
  ({ id: "p1", name: "iPhone", approved: true, computer: false, access: "operate", last_seen: 1, created_at: 1, notifies: false, ...over }) as Device;
const show = (device: Device) => act(() => root.render(<DevicePage device={device} onChanged={() => Promise.resolve()} />));
const press = (name: string) => act(async () => [...document.querySelectorAll("button")].find((b) => b.textContent === name)!.click());
const dialog = () => document.querySelector("[role=alertdialog]");
const given = () => set.mock.calls.map(([, access]) => access);
let set: { mock: { calls: [string, RemoteAccess][] } };

beforeEach(() => {
  setLang("en");
  set = vi.spyOn(api, "remoteSetAccess").mockResolvedValue(undefined as never) as never;
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

it("gives a paired phone full access only after the warning", async () => {
  show(phone({}));
  await press("Full access");
  expect(dialog()).not.toBeNull();
  expect(document.activeElement?.textContent).toBe("Cancel");
  await press("Cancel");
  expect(dialog()).toBeNull();
  expect(given()).toEqual([]);
  await press("Full access");
  await press("Allow full access");
  expect(given()).toEqual(["full"]);
});

it("lowers the access at once", async () => {
  show(phone({ access: "full" }));
  await press("Read-only");
  expect(dialog()).toBeNull();
  expect(given()).toEqual(["view"]);
});

it("approves a new phone with what was chosen, which starts at reading", async () => {
  show(phone({ approved: false, access: "view" }));
  await press("Full access");
  expect(given()).toEqual([]);
  await press("Allow full access");
  // Chosen, not given yet
  expect(given()).toEqual([]);
  await press("Approve");
  expect(given()).toEqual(["full"]);
});
