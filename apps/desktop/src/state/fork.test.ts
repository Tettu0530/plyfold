import { describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { SessionRecord } from "@/lib/types";
import { forkPoint } from "./rewind";
import { reduceEvent, useStore } from "./store";
import type { TranscriptItem } from "./transcript";

const record: SessionRecord = {
  id: "s1",
  title: "Fix the parser",
  profile: "mock",
  agent: "mock",
  repo_path: "/r",
  worktree_path: "/w/s1",
  branch: "plyfold/s1",
  base_ref: "main",
  acp_session_id: "acp-1",
  status: "idle",
  created_at: 0,
  updated_at: 0,
};

const tree = (c: string) => c.repeat(40);
const stats = (changes?: { before: string; after: string }): TranscriptItem => ({
  kind: "stats",
  stats: null,
  stopReason: "end_turn",
  error: null,
  endedAt: 1,
  ...(changes ? { changes: { ...changes, files: 1, added: 1, removed: 0 } } : {}),
});

const items: TranscriptItem[] = [
  { kind: "user", text: "first" },
  { kind: "agent", text: "looking" },
  { kind: "agent", text: "done first" },
  stats({ before: tree("a"), after: tree("b") }),
  { kind: "user", text: "second" },
  { kind: "agent", text: "done second" },
  stats(),
  { kind: "user", text: "third" },
  { kind: "agent", text: "done third" },
  stats({ before: tree("c"), after: tree("d") }),
];

describe("forkPoint", () => {
  it("takes the exchanges up to the reply and the folder after its turn", () => {
    expect(forkPoint(items, 2)).toEqual({ turns: [{ user: "first", agent: "done first" }], tree: tree("b") });
    // A reply in the middle of a turn still forks from the folder that turn ended with
    expect(forkPoint(items, 1)).toEqual({ turns: [{ user: "first", agent: "looking" }], tree: tree("b") });
    expect(forkPoint(items, 8)).toEqual({
      turns: [
        { user: "first", agent: "done first" },
        { user: "second", agent: "done second" },
        { user: "third", agent: "done third" },
      ],
      tree: tree("d"),
    });
  });

  it("takes the folder the next change started from when the reply's turn changed nothing", () => {
    expect(forkPoint(items, 5)?.tree).toBe(tree("c"));
    // No change since: the folder as it is now
    expect(forkPoint(items.slice(0, 7), 5)?.tree).toBeNull();
  });

  it("has no point on a message, past the end, or in a turn still going", () => {
    expect(forkPoint(items, 0)).toBeNull();
    expect(forkPoint(items, 3)).toBeNull();
    expect(forkPoint(items, 99)).toBeNull();
    expect(forkPoint(items.slice(0, 9), 8)).toBeNull();
  });
});

describe("forkAtReply", () => {
  const setUp = () => {
    const original = useStore.getState();
    const sessions = reduceEvent({}, { type: "session_created", session: record });
    sessions.s1 = { ...sessions.s1, transcript: { ...sessions.s1.transcript, items }, historyLoaded: true };
    const openInPane = vi.fn().mockResolvedValue(undefined);
    const openCompare = vi.fn();
    const sendPrompt = vi.fn().mockResolvedValue(undefined);
    useStore.setState({ sessions, openInPane, openCompare, sendPrompt, settings: { ...original.settings, default_mode: undefined } });
    return { original, openInPane, openCompare, sendPrompt };
  };
  const forked = (id: string, profile: string): SessionRecord => ({
    ...record,
    id,
    profile,
    agent: profile,
    title: "Fork of Fix the parser",
    worktree_path: `/w/${id}`,
    forked_from: "s1",
  });

  it("forks on the session's own profile by default and opens it beside the source", async () => {
    const { original, openInPane, openCompare, sendPrompt } = setUp();
    const fork = vi.spyOn(api, "forkSessionAt").mockResolvedValue(forked("s2", "mock"));
    const group = vi.spyOn(api, "setRunGroup");
    try {
      await useStore.getState().forkAtReply("s1", 2, [], "  ");
      expect(fork).toHaveBeenCalledExactlyOnceWith("s1", [{ user: "first", agent: "done first" }], tree("b"), null);
      expect(useStore.getState().sessions.s2.record.forked_from).toBe("s1");
      expect(openInPane).toHaveBeenCalledExactlyOnceWith("s2", undefined, "session:s1");
      expect(openCompare).not.toHaveBeenCalled();
      expect(group).not.toHaveBeenCalled();
      // A blank follow-up sends nothing: the fork waits for a message
      expect(sendPrompt).not.toHaveBeenCalled();
      // The source is left as it was
      expect(useStore.getState().sessions.s1.transcript.items).toBe(items);
    } finally {
      fork.mockRestore();
      group.mockRestore();
      useStore.setState(original);
    }
  });

  it("sends the follow-up to a single fork on another profile", async () => {
    const { original, sendPrompt } = setUp();
    const fork = vi.spyOn(api, "forkSessionAt").mockResolvedValue(forked("s2", "other"));
    try {
      await useStore.getState().forkAtReply("s1", 5, ["other"], "now try it this way");
      expect(fork).toHaveBeenCalledExactlyOnceWith("s1", expect.any(Array), tree("c"), "other");
      expect(sendPrompt).toHaveBeenCalledExactlyOnceWith("s2", "now try it this way", []);
    } finally {
      fork.mockRestore();
      useStore.setState(original);
    }
  });

  it("starts several profiles as a comparison from the same point", async () => {
    const { original, openInPane, openCompare, sendPrompt } = setUp();
    const fork = vi
      .spyOn(api, "forkSessionAt")
      .mockImplementation(async (_id, _turns, _tree, profile) => (profile ? forked("s3", profile) : forked("s2", "mock")));
    const group = vi.spyOn(api, "setRunGroup").mockImplementation(async (id, run) => ({ ...forked(id, id === "s2" ? "mock" : "other"), run_group: run }));
    try {
      await useStore.getState().forkAtReply("s1", 8, ["mock", "other"], "add tests");
      expect(fork.mock.calls.map((call) => [call[2], call[3]])).toEqual([
        [tree("d"), null],
        [tree("d"), "other"],
      ]);
      const groups = new Set(group.mock.calls.map((call) => call[1]));
      expect(groups.size).toBe(1);
      const [run] = groups;
      expect(useStore.getState().sessions.s2.record.run_group).toBe(run);
      expect(useStore.getState().sessions.s3.record.run_group).toBe(run);
      expect(openCompare).toHaveBeenCalledExactlyOnceWith(run, "s1");
      expect(openInPane).not.toHaveBeenCalled();
      expect(sendPrompt.mock.calls.map((call) => [call[0], call[1]]).sort()).toEqual([
        ["s2", "add tests"],
        ["s3", "add tests"],
      ]);
    } finally {
      fork.mockRestore();
      group.mockRestore();
      useStore.setState(original);
    }
  });

  it("needs a follow-up to compare, and notes a failure on the source", async () => {
    const { original, openInPane, openCompare } = setUp();
    const fork = vi.spyOn(api, "forkSessionAt").mockRejectedValue("This folder is not a git repository");
    try {
      await useStore.getState().forkAtReply("s1", 2, ["mock", "other"], " ");
      expect(fork).not.toHaveBeenCalled();
      // Not a reply: nothing is forked
      await useStore.getState().forkAtReply("s1", 0, [], "x");
      expect(fork).not.toHaveBeenCalled();

      await useStore.getState().forkAtReply("s1", 2, ["mock", "other"], "go");
      expect(fork).toHaveBeenCalledTimes(2);
      const last = useStore.getState().sessions.s1.transcript.items.at(-1);
      expect(last).toMatchObject({ kind: "notice", level: "error" });
      expect(last?.kind === "notice" && last.text).toContain("This folder is not a git repository");
      expect(openInPane).not.toHaveBeenCalled();
      expect(openCompare).not.toHaveBeenCalled();
    } finally {
      fork.mockRestore();
      useStore.setState(original);
    }
  });
});
