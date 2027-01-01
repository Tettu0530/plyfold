import { describe, expect, it } from "vitest";

import type { SessionRecord } from "@/lib/types";
import { preset } from "./layout";
import {
  CHAT_GROUP,
  groupNameOf,
  groupsOf,
  hiddenBySuspendFilter,
  openSessionIds,
  orderGroups,
  pinnedOf,
  placeGroup,
  placeIn,
  stepGroup,
  withoutHidden,
} from "./sidebarOrder";

const rec = (id: string, over: Partial<SessionRecord> = {}): SessionRecord =>
  ({ id, repo_path: "/r/a", updated_at: 0, pinned_at: null, sort_rank: null, chat: false, ...over }) as SessionRecord;

describe("sidebar order", () => {
  it("lists a group by recent activity, without the pinned", () => {
    const groups = groupsOf([rec("a", { updated_at: 1 }), rec("b", { updated_at: 3 }), rec("c", { updated_at: 2, pinned_at: 9 })], "recent");
    expect(groups.map(([k, l]) => [k, l.map((r) => r.id)])).toEqual([["/r/a", ["b", "a"]]]);
  });

  it("puts unplaced sessions first in manual order, then the placed ones by rank", () => {
    const list = [rec("old", { sort_rank: 0, updated_at: 1 }), rec("mid", { sort_rank: 1, updated_at: 5 }), rec("new", { updated_at: 9 })];
    expect(groupsOf(list, "manual")[0][1].map((r) => r.id)).toEqual(["new", "old", "mid"]);
  });

  it("orders pins by rank, then newest pin", () => {
    const list = [rec("x", { pinned_at: 1 }), rec("y", { pinned_at: 5 }), rec("z", { pinned_at: 2, sort_rank: 0 })];
    expect(pinnedOf(list).map((r) => r.id)).toEqual(["z", "y", "x"]);
  });

  it("keeps the placed groups first, in their order, and drops the ones that are gone", () => {
    expect(orderGroups(["a", "b", "c"], ["c", "gone", "a"])).toEqual(["c", "a", "b"]);
    expect(groupsOf([rec("1", { repo_path: "/x" }), rec("2", { chat: true })], "recent", [CHAT_GROUP]).map(([k]) => k)).toEqual([CHAT_GROUP, "/x"]);
  });

  it("renumbers a zone when something is dropped in, changing only what moved", () => {
    const others = [rec("a", { sort_rank: 0 }), rec("b", { sort_rank: 1 })];
    expect(placeIn(others, rec("m"), 1, true)).toEqual([
      { id: "m", pinned: true, rank: 1 },
      { id: "b", pinned: false, rank: 2 },
    ]);
  });

  it("gives ranks to sessions that had none", () => {
    expect(placeIn([rec("a"), rec("b")], rec("m", { pinned_at: 4, sort_rank: 7 }), 2, false)).toEqual([
      { id: "a", pinned: false, rank: 0 },
      { id: "b", pinned: false, rank: 1 },
      { id: "m", pinned: false, rank: 2 },
    ]);
  });

  it("moves a group among the others", () => {
    expect(placeGroup(["a", "b", "c"], "a", 2)).toEqual(["b", "c", "a"]);
    expect(placeGroup(["a", "b", "c"], "c", 0)).toEqual(["c", "a", "b"]);
  });
});

describe("hiding suspended sessions", () => {
  it("hides suspended sessions, but not pinned ones or ones open in a pane", () => {
    const list = [
      rec("idle", { status: "idle" }),
      rec("asleep", { status: "suspended" }),
      rec("pinned", { status: "suspended", pinned_at: 1 }),
      rec("shown", { status: "suspended" }),
    ];
    expect([...hiddenBySuspendFilter(list, new Set(["shown"]))]).toEqual(["asleep"]);
  });

  it("hides a project, but not its sessions that are to stay in sight", () => {
    const groups = groupsOf([rec("a"), rec("b"), rec("c", { repo_path: "/r/b" }), rec("d", { chat: true })], "recent");
    const ids = (hidden: string[], keep: string[], pc?: string) => withoutHidden(groups, hidden, new Set(keep), pc).map(([k, l]) => [k, l.map((r) => r.id)]);
    expect(ids(["/r/a"], [])).toEqual([
      ["/r/b", ["c"]],
      [CHAT_GROUP, ["d"]],
    ]);
    expect(ids(["/r/a", "/r/b"], ["b"])[0]).toEqual(["/r/a", ["b"]]);
    // The conversations of a linked computer are hidden apart from those here
    expect(ids([groupNameOf(CHAT_GROUP, "1")], [])).toHaveLength(3);
    expect(ids([groupNameOf(CHAT_GROUP, "1")], [], "1")).toHaveLength(2);
  });

  it("moves a group one place, and keeps the places of those not in the list", () => {
    expect(stepGroup(["a", "b", "c"], "b", -1, ["c", "hidden", "a"])).toEqual(["b", "a", "c", "hidden"]);
    expect(stepGroup(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    expect(stepGroup(["a", "b"], "a", -1)).toEqual(["a", "b"]);
  });

  it("keeps suspended and hidden-project sessions in sight when only their companion or preview tabs are open", () => {
    const known = new Set(["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9", "asleep"]);
    const isSession = (id: string) => known.has(id);
    const open = [
      "git:s1",
      "files:s2",
      "diff:working:s3",
      "terminal:s4#1",
      "subagent:s5:child",
      "ultra:s6:w1",
      "preview:p1",
      "preview:orphan",
      "terminal:~#1",
      "draft:1",
    ];
    const previews = {
      "preview:p1": { anchor: "s7:dev" },
      "preview:orphan": { anchor: "gone:dev" },
    };
    const viewTabs = [
      { view: null },
      {
        view: {
          layout: preset(1),
          panes: ["diff:working:s8", null, null, null],
          paneTabs: { 0: ["diff:working:s8", "preview:p2"] },
          focusedPane: 0,
          sidePanel: null,
          pages: { "preview:p2": { url: "http://localhost:3000", anchor: "s9" } },
          at: 1,
        },
      },
    ];

    const inSight = openSessionIds(open, previews, viewTabs, isSession);
    expect([...inSight].sort()).toEqual(["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "s9"]);

    const list = [
      rec("s1", { status: "suspended" }),
      rec("s7", { status: "suspended" }),
      rec("s8", { status: "suspended" }),
      rec("s9", { status: "suspended" }),
      rec("asleep", { status: "suspended" }),
    ];
    expect([...hiddenBySuspendFilter(list, inSight)]).toEqual(["asleep"]);

    const groups = groupsOf(list, "recent");
    expect(withoutHidden(groups, ["/r/a"], inSight).map(([k, rows]) => [k, rows.map((r) => r.id).sort()])).toEqual([["/r/a", ["s1", "s7", "s8", "s9"]]]);
  });
});
