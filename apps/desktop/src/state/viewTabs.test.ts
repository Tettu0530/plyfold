import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { SessionRecord } from "@/lib/types";
import { hasComposerDraft, saveComposerDraft } from "./composerDrafts";
import { leaves, preset } from "./layout";
import { captureView, shownTabs } from "./sessionLayouts";
import { openTabs, reduceEvent, useStore, type SessionView } from "./store";
import { besideInViews, parseViews, serializeViews, singleView } from "./viewTabs";

const saved = (tabs: string[]) => captureView(singleView(tabs), null, {}, 0);
const session = (id: string): SessionView => {
  const record = {
    id,
    title: id,
    status: "idle",
    agent: "claude",
    profile: "claude",
    repo_path: "/r",
    updated_at: 0,
    created_at: 0,
  } as unknown as SessionRecord;
  return { ...reduceEvent({}, { type: "session_created", session: record })[id], historyLoaded: true } as SessionView;
};
const store = () => useStore.getState();
const current = () => store().viewTabs.find((v) => !v.view)!;
const tabsOf = () => store().viewTabs.map((v) => (v.view ? shownTabs(v.view) : openTabs(store())));

describe("view tabs", () => {
  const original = useStore.getState();
  beforeEach(() => {
    vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    useStore.setState({
      ...original,
      sessions: Object.fromEntries(["a", "b", "c", "d"].map((id) => [id, session(id)])),
      viewTabs: [{ id: "v1", view: null }],
      sessionLayouts: {},
      layout: preset(1),
      panes: ["a", null, null, null],
      paneTabs: {},
      focusedPane: 0,
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    useStore.setState(original);
  });

  it("adds sessions and new ones to the active pane", async () => {
    await store().switchToSession("b");
    await store().switchToSession("c");
    expect(tabsOf()).toEqual([["a", "b", "c"]]);
    expect(leaves(store().layout)).toHaveLength(1);
    store().newDraft();
    expect(store().viewTabs).toHaveLength(1);
    expect(openTabs(store())).toHaveLength(4);
  });

  it("opens a session in a view of its own only when asked, and goes back to it", async () => {
    await store().switchToSession("b");
    store().openDiff("b", "git", undefined, true);
    await store().openInNewView("b");
    expect(tabsOf()).toEqual([["a"], ["b", "git:b"]]);
    await store().openInNewView("c");
    expect(tabsOf()).toEqual([["a"], ["b", "git:b"], ["c"]]);
    await store().switchToSession("b");
    expect(tabsOf()).toEqual([["a"], ["b", "git:b"], ["c"]]);
    expect(openTabs(store())).toContain("b");
    // Alone in its view already
    await store().openInNewView("a");
    expect(tabsOf()).toEqual([["a"], ["b", "git:b"], ["c"]]);
    expect(openTabs(store())).toEqual(["a"]);
  });

  it("fills an empty pane that was split off, also from another view or with a new session", async () => {
    await store().openInNewView("b");
    store().openDiff("b", "git", undefined, true);
    store().showView("v1");
    store().splitFocused("right");
    await store().switchToSession("b");
    expect(tabsOf()).toEqual([["a", "b", "git:b"]]);
    store().splitFocused("right");
    const slot = store().focusedPane;
    store().newDraft();
    expect(store().panes[slot]).toMatch(/^draft:/);
    expect(store().viewTabs).toHaveLength(1);
  });

  it("brings a closed view back when nothing else is open", async () => {
    await store().switchToSession("b");
    store().closeView(current().id);
    expect(tabsOf()).toEqual([[]]);
    await store().switchToSession("b");
    expect(tabsOf()).toEqual([["a", "b"]]);
  });

  it("opens an empty view to fill, and only one at a time", async () => {
    store().openSettings();
    store().openEmptyView();
    expect(store().settingsView).toBeNull();
    expect(tabsOf()).toEqual([["a"], []]);
    store().openEmptyView();
    expect(tabsOf()).toEqual([["a"], []]);
    await store().switchToSession("b");
    expect(tabsOf()).toEqual([["a"], ["b"]]);
    // Left empty, it goes when another view is shown
    store().openEmptyView();
    store().showView("v1");
    expect(tabsOf()).toEqual([["a"], ["b"]]);
  });

  it("goes Home to the view picked, and stays on a screen when a view is closed from there", async () => {
    await store().openInNewView("c");
    const [first, second] = store().viewTabs.map((v) => v.id);
    store().openSettings();
    store().showView(second);
    expect(store().settingsView).toBeNull();
    expect(current().id).toBe(second);
    store().openSettings();
    store().closeView(second);
    expect(store().settingsView).not.toBeNull();
    expect(current().id).toBe(first);
  });

  it("reorders the views, the one on screen included", async () => {
    await store().switchToSession("b");
    await store().openInNewView("b");
    await store()
      .openInNewView("c")
      .catch(() => {});
    const ids = store().viewTabs.map((v) => v.id);
    const shown = current().id;
    store().moveView(ids[ids.length - 1], ids[0]);
    expect(store().viewTabs.map((v) => v.id)).toEqual([ids[ids.length - 1], ...ids.slice(0, -1)]);
    store().moveView(ids[ids.length - 1], null);
    expect(store().viewTabs.map((v) => v.id)).toEqual(ids);
    expect(current().id).toBe(shown);
    // Unknown views and a place before itself change nothing
    const before = store().viewTabs;
    store().moveView("gone", null);
    store().moveView(ids[0], ids[0]);
    store().moveView(ids[0], "gone");
    expect(store().viewTabs).toBe(before);
  });

  it("starts a new session in an empty view", () => {
    store().openEmptyView();
    store().newDraft();
    expect(tabsOf()).toEqual([["a"], [expect.stringMatching(/^draft:/)]]);
  });

  it("keeps a new session's text when its view is closed", () => {
    store().newDraft();
    const draft = openTabs(store()).find((id) => id !== "a")!;
    saveComposerDraft(draft, { text: "half a thought" });
    store().closeView(current().id);
    expect(tabsOf()).toEqual([[]]);
    expect(hasComposerDraft(draft)).toBe(true);
    store().newDraft();
    expect(tabsOf()).toEqual([[draft]]);
    // Without text it goes
    saveComposerDraft(draft, { text: "" });
    store().closeView(current().id);
    expect(store().drafts[draft]).toBeUndefined();
  });

  it("takes the companion tabs along when a session moves from a view put away", () => {
    useStore.setState({
      viewTabs: [
        { id: "v1", view: null },
        { id: "v2", view: saved(["b", "git:b"]) },
        { id: "v3", view: saved(["c"]) },
      ],
    });
    store().moveToView("b", "v3");
    expect(tabsOf()).toEqual([["a"], ["c", "b", "git:b"]]);
    expect(current().id).toBe("v3");
  });

  it("goes to the view that has the comparison, or its session", () => {
    useStore.setState({
      viewTabs: [
        { id: "v1", view: null },
        { id: "v2", view: saved(["b"]) },
      ],
    });
    store().openCompare("g", "b");
    expect(tabsOf()).toEqual([["a"], ["b", "compare:g"]]);
    store().showView("v1");
    store().openCompare("g", "b");
    expect(tabsOf()).toEqual([["a"], ["b", "compare:g"]]);
    expect(current().id).toBe("v2");
  });

  it("gathers candidates in the view they were started from", () => {
    const views = besideInViews(
      [
        { id: "v1", view: null },
        { id: "v2", view: saved(["b"]) },
      ],
      "b",
      "c",
    )!;
    expect(shownTabs(views[1].view!)).toEqual(["b", "c"]);
    expect(leaves(views[1].view!.layout)).toHaveLength(2);
    expect(besideInViews(views, "x", "d")).toBeNull();
  });

  it("closes the only view to an empty one, and every other view", async () => {
    await store().openInNewView("b");
    store().renameView(current().id, "Work");
    await store().openInNewView("c");
    store().closeOtherViews(current().id);
    expect(tabsOf()).toEqual([["c"]]);
    store().closeView(current().id);
    expect(tabsOf()).toEqual([[]]);
    expect(store().viewTabs).toHaveLength(1);
  });

  it("saves the view on screen like the others", () => {
    const views = [
      { id: "v1", view: null, name: "Work" },
      { id: "v2", view: saved(["b", "terminal:b:1"]) },
    ];
    const back = parseViews(JSON.parse(serializeViews(views, saved(["a", "git:a"]))))!;
    expect(shownTabs(back.live!)).toEqual(["a", "git:a"]);
    expect(back.tabs[0]).toEqual({ id: "v1", view: null, name: "Work" });
    expect(shownTabs(back.tabs[1].view!)).toEqual(["b"]);
    expect(parseViews({ version: 1, tabs: [] })).toBeNull();
  });

  it("shows a session's changes and Git in its side panel, and in a pane when asked", async () => {
    await store().switchToSession("b");
    const before = tabsOf();
    store().openDiff("b");
    expect(store().sidePanels.b).toEqual({ tab: "diff" });
    store().openDiff("b", "git");
    expect(store().sidePanels.b).toEqual({ tab: "git" });
    expect(tabsOf()).toEqual(before);
    // What a candidate changed since it started is read beside the others
    store().openDiff("b", "session");
    expect(openTabs(store())).toContain("diff:session:b");
    store().openDiff("b", "git", undefined, true);
    expect(openTabs(store())).toContain("git:b");
  });
});
