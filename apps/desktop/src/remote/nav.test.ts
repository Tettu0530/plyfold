// @vitest-environment happy-dom
import { beforeAll, expect, it, vi } from "vitest";

import type * as Nav from "./nav";

let nav: typeof Nav;
beforeAll(async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  nav = await import("./nav");
});

it("reads the address it writes", () => {
  const box = "box.example.ts.net:8443";
  for (const route of [
    { page: "home" },
    { page: "add" },
    { page: "new", computer: "" },
    { page: "new", computer: box },
    { page: "pair", computer: "" },
    { page: "session", computer: "", session: "a/b c" },
    { page: "session", computer: box, session: "s1" },
    { page: "changes", computer: box, session: "s1" },
    { page: "computer", computer: box },
    { page: "usage", computer: "" },
    { page: "trash", computer: box },
    { page: "theme" },
    { page: "language" },
  ] as const)
    expect(nav.parseRoute(nav.routeHash(route))).toEqual(route);
});

it("goes to the list from a session a notification opened", () => {
  history.replaceState(null, "", "#s1");
  nav.goBack({ page: "home" });
  expect(nav.parseRoute(location.hash)).toEqual({ page: "home" });
});
