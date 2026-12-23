import { describe, expect, it, vi } from "vitest";
import { api } from "@/lib/api";
import type { SessionRecord } from "@/lib/types";
import { readComposerDraft } from "./composerDrafts";
import { REWIND_CONTEXT_TAG, rewindPoint } from "./rewind";
import { reduceEvent, useStore } from "./store";
import { fromHistory, type TranscriptItem } from "./transcript";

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

describe("rewindPoint", () => {
  it("takes the exchanges before the message and the folder before its turn", () => {
    expect(rewindPoint(items, 4)).toEqual({
      text: "second",
      turns: [{ user: "first", agent: "done first" }],
      // The second turn changed nothing: the folder before it is the one the next change started from
      tree: tree("c"),
    });
    expect(rewindPoint(items, 0)).toEqual({ text: "first", turns: [], tree: tree("a") });
    expect(rewindPoint(items, 7)?.turns.map((turn) => turn.user)).toEqual(["first", "second"]);
  });

  it("has no tree when no turn changed files since, and no point on an answer", () => {
    expect(rewindPoint(items.slice(0, 7), 4)?.tree).toBeNull();
    expect(rewindPoint(items, 1)).toBeNull();
    expect(rewindPoint(items, 99)).toBeNull();
  });
});

it("leaves the carried context out of the rewound session's first message", () => {
  const prompt = {
    jsonrpc: "2.0",
    id: 3,
    method: "session/prompt",
    params: {
      sessionId: "acp-2",
      prompt: [
        { type: "text", text: `<${REWIND_CONTEXT_TAG}>\nsummary\n</${REWIND_CONTEXT_TAG}>` },
        { type: "text", text: "try again" },
      ],
    },
  };
  const t = fromHistory([{ id: 1, session_id: "s2", ts: 1, kind: "frame_out", payload: JSON.stringify(prompt) }]);
  expect(t.items).toEqual([expect.objectContaining({ kind: "user", text: "try again" })]);
});

describe("rewindSession", () => {
  const setUp = () => {
    const original = useStore.getState();
    const sessions = reduceEvent({}, { type: "session_created", session: record });
    sessions.s1 = { ...sessions.s1, transcript: { ...sessions.s1.transcript, items }, historyLoaded: true };
    const openInPane = vi.fn().mockResolvedValue(undefined);
    useStore.setState({ sessions, openInPane });
    return { original, openInPane };
  };

  it("starts the new session from the message and puts the message back in its input", async () => {
    const { original, openInPane } = setUp();
    const rewound: SessionRecord = { ...record, id: "s2", title: "Rewind of Fix the parser", worktree_path: "/w/s2", rewound_from: "s1" };
    const rewind = vi.spyOn(api, "rewindSession").mockResolvedValue(rewound);
    try {
      await useStore.getState().rewindSession("s1", 4, true);
      expect(rewind).toHaveBeenCalledExactlyOnceWith("s1", [{ user: "first", agent: "done first" }], tree("c"), true);
      expect(readComposerDraft("s2")?.text).toBe("second");
      expect(useStore.getState().sessions.s2.record.rewound_from).toBe("s1");
      expect(useStore.getState().sessions.s2.historyLoaded).toBe(false);
      expect(openInPane).toHaveBeenCalledExactlyOnceWith("s2", undefined, "session:s1");
      // The source is left as it was
      expect(useStore.getState().sessions.s1.transcript.items).toBe(items);
    } finally {
      rewind.mockRestore();
      useStore.setState(original);
    }
  });

  it("notes a failure on the source session and opens nothing", async () => {
    const { original, openInPane } = setUp();
    const rewind = vi.spyOn(api, "rewindSession").mockRejectedValue("Files can only be rewound in a worktree session");
    try {
      await useStore.getState().rewindSession("s1", 7, false);
      expect(rewind).toHaveBeenCalledExactlyOnceWith("s1", expect.any(Array), tree("c"), false);
      const last = useStore.getState().sessions.s1.transcript.items.at(-1);
      expect(last).toMatchObject({ kind: "notice", level: "error" });
      expect(last?.kind === "notice" && last.text).toContain("Files can only be rewound in a worktree session");
      expect(openInPane).not.toHaveBeenCalled();
      // Not a message: nothing is sent
      await useStore.getState().rewindSession("s1", 1, false);
      expect(rewind).toHaveBeenCalledTimes(1);
    } finally {
      rewind.mockRestore();
      useStore.setState(original);
    }
  });
});
