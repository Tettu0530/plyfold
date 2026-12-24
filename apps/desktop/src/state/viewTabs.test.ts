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

  it("replaces a session only looked at, and keeps one that was worked in", async () => {
    await store().switchToSession("b");
    expect(current().preview).toBe(true);
    await store().switchToSession("c");
    expect(tabsOf()).toEqual([["a"], ["c"]]);
    // Looked at again from another view: still the same place
    store().showView("v1");
    await store().switchToSession("d");
    expect(tabsOf()).toEqual([["a"], ["d"]]);
    // A pane beside it keeps it
    store().openDiff("d", "git");
    expect(current().preview).toBeUndefined();
    await store().switchToSession("b");
    expect(tabsOf()).toEqual([["a"], ["d", "git:d"], ["b"]]);
    store().enqueue("b", "hello", []);
    expect(current().preview).toBeUndefined();
  });

  it("fills an empty pane that was split off", async () => {
    store().splitFocused("right");
    await store().switchToSession("b");
    expect(tabsOf()).toEqual([["a", "b"]]);
  });

  it("keeps a new session's text when its view is closed", () => {
    store().newDraft();
    const draft = openTabs(store())[0];
    saveComposerDraft(draft, { text: "half a thought" });
    store().closeView(current().id);
    expect(tabsOf()).toEqual([["a"]]);
    expect(hasComposerDraft(draft)).toBe(true);
    store().newDraft();
    expect(tabsOf()).toEqual([["a"], [draft]]);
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
    await store().switchToSession("b");
    store().renameView(current().id, "Work");
    await store().switchToSession("c");
    store().closeOtherViews(current().id);
    expect(tabsOf()).toEqual([["c"]]);
    store().closeView(current().id);
    expect(tabsOf()).toEqual([[]]);
    expect(store().viewTabs).toHaveLength(1);
  });

  it("saves the view on screen like the others", () => {
    const views = [
      { id: "v1", view: null, name: "Work" },
      { id: "v2", view: saved(["b", "terminal:b:1"]), preview: true },
    ];
    const back = parseViews(JSON.parse(serializeViews(views, saved(["a", "git:a"]))))!;
    expect(shownTabs(back.live!)).toEqual(["a", "git:a"]);
    expect(back.tabs[0]).toEqual({ id: "v1", view: null, name: "Work" });
    expect(back.tabs[1].preview).toBe(true);
    expect(shownTabs(back.tabs[1].view!)).toEqual(["b"]);
    expect(parseViews({ version: 1, tabs: [] })).toBeNull();
  });
});
