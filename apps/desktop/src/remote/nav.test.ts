// @vitest-environment happy-dom
import { beforeAll, expect, it, vi } from "vitest";

import type * as Nav from "./nav";

let nav: typeof Nav;
beforeAll(async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  nav = await import("./nav");
});

it("reads the address it writes", () => {
  for (const route of [{ page: "home" }, { page: "new" }, { page: "session", session: "a/b c" }, { page: "changes", session: "s1" }] as const)
    expect(nav.parseRoute(nav.routeHash(route))).toEqual(route);
});

it("goes to the list from a session a notification opened", () => {
  history.replaceState(null, "", "#s1");
  nav.goBack({ page: "home" });
  expect(nav.parseRoute(location.hash)).toEqual({ page: "home" });
});
