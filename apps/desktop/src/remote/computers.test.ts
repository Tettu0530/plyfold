// @vitest-environment happy-dom
import { beforeAll, expect, it, vi } from "vitest";

import type * as Computers from "./computers";

let computers: typeof Computers;
beforeAll(async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  computers = await import("./computers");
});

it("takes an address however it is pasted, but not this page's own", () => {
  const own = "mac.example.ts.net";
  expect(computers.hostOf(" https://Box.example.ts.net/ ", own)).toBe("box.example.ts.net");
  expect(computers.hostOf("box.example.ts.net:8443/#s1", own)).toBe("box.example.ts.net:8443");
  for (const bad of ["", "box", own, "https://user@box.example.ts.net", "box.example.ts.net:x"]) expect(computers.hostOf(bad, own)).toBeNull();
});

it("always has the computer the page is from, whatever was saved", () => {
  const own = { id: "", name: "" };
  const box = { id: "box.example.ts.net", name: "Box" };
  for (const saved of [null, "{", "{}", "null"]) expect(computers.parseComputers(saved)).toEqual([own]);
  expect(computers.parseComputers(JSON.stringify([box, { id: "evil/../x", name: "" }]))).toEqual([own, box]);
  expect(computers.parseComputers(JSON.stringify([{ id: "", name: "Mac" }, box]))).toHaveLength(2);
});

it("falls back to the page's own computer when the listed one is removed", () => {
  computers.addComputer("box.example.ts.net");
  computers.nameComputer("box.example.ts.net", "Box");
  expect(JSON.parse(localStorage.getItem("plyfold.remote.computers")!)).toEqual([
    { id: "", name: "" },
    { id: "box.example.ts.net", name: "Box" },
  ]);
  computers.removeComputer("box.example.ts.net");
  expect(JSON.parse(localStorage.getItem("plyfold.remote.computers")!)).toEqual([{ id: "", name: "" }]);
});
