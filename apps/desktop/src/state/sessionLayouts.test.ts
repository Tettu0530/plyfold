import { describe, expect, it } from "vitest";

import { leaf, leaves, preset } from "./layout";
import { tabsAt } from "./paneTabs";
import {
  captureView,
  defaultView,
  filterView,
  parkedTerminals,
  parseSaved,
  serializeSaved,
  tabOwner,
  trimSaved,
  usableView,
  viewOwnerOf,
  type SessionLayout,
  type ViewShape,
} from "./sessionLayouts";

const sessions = new Set(["a", "b", "c"]);
const isSession = (id: string) => sessions.has(id);

/** Session a with its Git pane on the right and a terminal tab beside the Git pane */
const aView: ViewShape = {
  layout: preset(2),
  panes: ["a", "git:a", null, null],
  paneTabs: { 1: ["git:a", "terminal:a#1"] },
  focusedPane: 0,
};

const saved = (v: ViewShape, at = 1, extra: Partial<SessionLayout> = {}): SessionLayout => ({ ...v, sidePanel: null, pages: {}, at, ...extra });

describe("tabOwner", () => {
  it("names the session a tab belongs to", () => {
    expect(tabOwner("a")).toBe("a");
    expect(tabOwner("git:a")).toBe("a");
    expect(tabOwner("files:a")).toBe("a");
    expect(tabOwner("diff:working:a")).toBe("a");
    expect(tabOwner("diff:turn:12ab.34cd:a")).toBe("a");
    expect(tabOwner("terminal:a#2")).toBe("a");
    expect(tabOwner("terminal:~#1")).toBeNull();
    expect(tabOwner("subagent:a:child")).toBe("a");
    expect(tabOwner("ultra:a:w1")).toBe("a");
    expect(tabOwner("ultra:pc-0123456789abcdef!a:w1")).toBe("pc-0123456789abcdef!a");
    expect(tabOwner("draft:1")).toBeNull();
    expect(tabOwner("compare:g")).toBeNull();
    expect(tabOwner("file:/r/x.ts")).toBeNull();
  });

  it("gives a preview to the session it was opened from, when its anchor names one", () => {
    const previews = { "preview:1": { anchor: "a:shells" }, "preview:2": { anchor: "app:browser" } };
    expect(tabOwner("preview:1", previews, isSession)).toBe("a");
    expect(tabOwner("preview:2", previews, isSession)).toBeNull();
  });
});

describe("viewOwnerOf", () => {
  it("is the owner of the focused tab", () => {
    expect(viewOwnerOf(aView, {}, isSession)).toBe("a");
    expect(viewOwnerOf({ ...aView, focusedPane: 1 }, {}, isSession)).toBe("a");
    expect(viewOwnerOf({ ...aView, panes: ["draft:1", "git:a"] }, {}, isSession)).toBeNull();
  });
});

describe("filterView", () => {
  it("drops the panes it empties but keeps panes that were empty and at least one pane", () => {
    const v: ViewShape = { layout: preset(4), panes: ["a", "git:a", null, "b"], paneTabs: {}, focusedPane: 1 };
    const out = filterView(v, (id) => id !== "git:a");
    expect(leaves(out.layout)).toEqual([0, 2, 3]);
    expect(out.focusedPane).toBe(0);
    const none = filterView({ layout: leaf(0), panes: ["a"], paneTabs: {}, focusedPane: 0 }, () => false);
    expect(leaves(none.layout)).toEqual([0]);
    expect(none.panes[0]).toBeNull();
  });
});

describe("defaultView", () => {
  it("puts the session in place of the one left and takes the companions of others away", () => {
    const v: ViewShape = { layout: preset(4), panes: ["a", "git:a", "c", "files:c"], paneTabs: { 1: ["git:a", "terminal:a#1"] }, focusedPane: 1 };
    const out = defaultView(v, "b", "a", {});
    expect(leaves(out.layout)).toEqual([0, 2]);
    expect(out.panes[0]).toBe("b");
    expect(out.panes[2]).toBe("c");
    expect(out.focusedPane).toBe(0);
  });

  it("keeps the session's own companions", () => {
    const v: ViewShape = { layout: preset(2), panes: ["a", "git:b"], paneTabs: {}, focusedPane: 0 };
    const out = defaultView(v, "b", "a", {});
    expect(out.panes.slice(0, 2)).toEqual(["b", "git:b"]);
  });
});

describe("usableView", () => {
  it("brings back what still exists, with its session selected and focused", () => {
    const v: ViewShape = { layout: preset(2), panes: ["git:a", "files:gone"], paneTabs: { 0: ["a", "git:a"] }, focusedPane: 1 };
    const out = usableView(saved(v), "a", (id) => id !== "files:gone");
    expect(out).not.toBeNull();
    expect(leaves(out!.layout)).toEqual([0]);
    expect(out!.panes[0]).toBe("a");
    expect(tabsAt(out!, 0)).toEqual(["a", "git:a"]);
    expect(out!.focusedPane).toBe(0);
  });

  it("is null when the view no longer shows its session", () => {
    expect(usableView(saved(aView), "a", (id) => id !== "a")).toBeNull();
  });
});

describe("captureView", () => {
  it("keeps the pages of its previews and only side panels that are safe to reopen", () => {
    const v: ViewShape = { layout: preset(2), panes: ["a", "preview:1"], paneTabs: {}, focusedPane: 0 };
    const previews = { "preview:1": { url: "http://localhost:3000", anchor: "a" }, "preview:2": { url: "x", anchor: "b" } };
    const out = captureView(v, { tab: "files" }, previews, 5);
    expect(out.pages).toEqual({ "preview:1": { url: "http://localhost:3000", anchor: "a" } });
    expect(out.sidePanel).toEqual({ tab: "files" });
    expect(captureView(v, { tab: "sideChat" }, previews, 5).sidePanel).toBeNull();
    expect(captureView(v, { tab: "git" }, previews, 5).sidePanel).toEqual({ tab: "git" });
  });
});

describe("parkedTerminals", () => {
  it("lists terminals of saved views that are not on screen, once each", () => {
    const views = { a: saved(aView), c: saved({ ...aView, panes: ["c", "terminal:a#1"], paneTabs: {} }) };
    expect(parkedTerminals(views, [])).toEqual([{ id: "terminal:a#1", slot: 1 }]);
    expect(parkedTerminals(views, ["terminal:a#1"])).toEqual([]);
  });
});

describe("saving", () => {
  it("round-trips through storage without the tabs a restart cannot bring back", () => {
    const v: ViewShape = { layout: preset(2), panes: ["a", "preview:1"], paneTabs: { 0: ["a", "draft:1", "artifact:x", "terminal:a#1"] }, focusedPane: 1 };
    const views = { a: saved(v, 3, { sidePanel: { tab: "plan" }, pages: { "preview:1": { url: "http://x", anchor: "a" } } }) };
    const back = parseSaved(JSON.parse(serializeSaved(views)));
    expect(tabsAt(back.a, 0)).toEqual(["a"]);
    expect(back.a.panes[1]).toBe("preview:1");
    expect(back.a.pages).toEqual({ "preview:1": { url: "http://x", anchor: "a" } });
    expect(back.a.sidePanel).toEqual({ tab: "plan" });
    expect(back.a.focusedPane).toBe(1);
  });

  it("drops malformed data and views that lost their session", () => {
    expect(parseSaved(null)).toEqual({});
    expect(parseSaved({ version: 2, views: {} })).toEqual({});
    expect(parseSaved({ version: 1, views: { a: { layout: { kind: "nope" }, panes: [] }, b: "x" } })).toEqual({});
    const lost = serializeSaved({ a: saved({ layout: leaf(0), panes: ["draft:1"], paneTabs: {}, focusedPane: 0 }) });
    expect(parseSaved(JSON.parse(lost))).toEqual({});
  });

  it("keeps the newest views past the limit", () => {
    const views = { a: saved(aView, 1), b: saved(aView, 3), c: saved(aView, 2) };
    expect(Object.keys(trimSaved(views, 2)).sort()).toEqual(["b", "c"]);
  });
});
