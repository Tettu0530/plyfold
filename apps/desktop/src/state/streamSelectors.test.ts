import { describe, expect, it, vi } from "vitest";

import { api, onEngineEvent } from "@/lib/api";
import type { EngineEvent, LiveTurn, SessionInfo, SessionRecord } from "@/lib/types";
import { delegatedChildren, fresherLiveTurn, isAsking, isResting, listedRecords, useStore } from "./store";
import { applyUpdate, beginTurn, emptyTranscript } from "./transcript";

vi.mock("./store/links", async (importOriginal) => ({ ...(await importOriginal<typeof import("./store/links")>()), followLinks: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/api")>();
  return {
    ...original,
    inTauri: true,
    onEngineEvent: vi.fn(),
    onArtifactEvent: vi.fn().mockResolvedValue(() => {}),
  };
});

const parent: SessionRecord = {
  id: "parent",
  title: "Parent",
  profile: "mock",
  agent: "mock",
  repo_path: "/repo",
  worktree_path: null,
  branch: null,
  base_ref: null,
  acp_session_id: null,
  status: "working",
  created_at: 0,
  updated_at: 0,
};
const child: SessionRecord = { ...parent, id: "child", title: "Child", delegate_of: parent.id, status: "idle" };
const live: LiveTurn = { started_at_ms: 1, elapsed_ms: 500, ttft_ms: 100, streamed_chars: 40, est_tokens_per_sec: 20 };
const info: SessionInfo = {
  config: [],
  modes: [],
  current_mode: null,
  context_used: 0,
  context_size: null,
  cost: null,
  reported_model: null,
  last_turn: null,
  total: { input: 0, output: 0, cached_read: 0, cached_write: 0, thought: 0, total: 0 },
  live,
};

it("keeps session and list selectors stable across clock and buffered stream events", async () => {
  const original = useStore.getState();
  let emit!: (event: EngineEvent) => void;
  vi.mocked(onEngineEvent).mockImplementation(async (handler) => {
    emit = handler;
    return () => {};
  });
  vi.spyOn(api, "listSessions").mockResolvedValue([parent, child]);
  vi.spyOn(api, "listProfiles").mockResolvedValue([]);
  vi.spyOn(api, "getSettings").mockResolvedValue({ settings: { ...original.settings, language: "en" }, config_path: "", state_dir: "" });
  vi.spyOn(api, "setUiLang").mockResolvedValue(undefined);
  vi.spyOn(api, "listRepos").mockResolvedValue([]);
  vi.spyOn(api, "scheduledResumes").mockResolvedValue([]);
  vi.spyOn(api, "waitingMail").mockResolvedValue([]);
  vi.spyOn(api, "listTasks").mockResolvedValue([]);
  vi.spyOn(api, "deleteSession").mockResolvedValue(null);
  vi.useFakeTimers();
  try {
    await useStore.getState().init();
    emit({ type: "info", session_id: parent.id, info });
    const { sessions } = useStore.getState();
    const readChildRecord = vi.fn(() => child);
    useStore.setState({
      sessions: {
        ...sessions,
        [child.id]: {
          ...sessions[child.id],
          get record() {
            return readChildRecord();
          },
        },
      },
    });
    readChildRecord.mockClear();
    const before = useStore.getState();
    const choices = listedRecords(before.records);
    const children = delegatedChildren(before.records, parent.id);
    expect(before.liveTurns[parent.id]).toBe(live);
    expect(before.sessions[parent.id].info).not.toHaveProperty("live");

    const tick = { ...live, elapsed_ms: 650 };
    emit({ type: "live_turn", session_id: parent.id, live: tick });
    const afterClock = useStore.getState();
    expect(afterClock.liveTurns[parent.id]).toBe(tick);
    expect(afterClock.sessions).toBe(before.sessions);
    expect(afterClock.records).toBe(before.records);

    const chunk = (text: string) =>
      emit({ type: "update", session_id: parent.id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } });
    chunk("One");
    expect(useStore.getState().sessions).toBe(afterClock.sessions);
    vi.advanceTimersByTime(40);
    const afterChunk = useStore.getState();
    expect(afterChunk.sessions[parent.id].transcript.items).toEqual([{ kind: "agent", text: "One" }]);
    expect(afterChunk.sessions[parent.id].info).toBe(before.sessions[parent.id].info);
    expect(afterChunk.sessions[child.id]).toBe(before.sessions[child.id]);
    expect(afterChunk.records).toBe(before.records);
    expect(listedRecords(afterChunk.records)).toBe(choices);
    expect(delegatedChildren(afterChunk.records, parent.id)).toBe(children);
    expect(isAsking(afterChunk.sessions[parent.id])).toBe(false);
    expect(isResting(afterChunk.sessions[parent.id])).toBe(false);

    chunk(" two");
    emit({ type: "live_turn", session_id: parent.id, live: { ...tick, elapsed_ms: 750 } });
    expect(useStore.getState().sessions[parent.id].transcript.items).toEqual([{ kind: "agent", text: "One two" }]);
    expect(useStore.getState().records).toBe(before.records);
    expect(readChildRecord).not.toHaveBeenCalled();

    emit({ type: "renamed", session_id: child.id, title: "Renamed child" });
    expect(delegatedChildren(useStore.getState().records, parent.id)[0].title).toBe("Renamed child");
    emit({ type: "info", session_id: parent.id, info: { ...info, live: null } });
    expect(useStore.getState().liveTurns[parent.id]).toBeUndefined();
    emit({ type: "live_turn", session_id: parent.id, live: tick });
    await useStore.getState().removeSession(parent.id, false);
    expect(useStore.getState().liveTurns[parent.id]).toBeUndefined();
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    useStore.setState(original);
  }
});

it("reuses resting status for the same items and updates it when the agent starts writing again", () => {
  const transcript = applyUpdate(beginTurn(emptyTranscript(), "Go"), { sessionUpdate: "subagent_spawned", subagentSessionId: "sub" });
  const read = vi.fn(Reflect.get);
  const items = new Proxy<typeof transcript.items>(transcript.items, { get: read });
  const view = { record: parent, transcript: { ...transcript, items } };

  expect(isResting(view)).toBe(true);
  expect(read).toHaveBeenCalled();
  read.mockClear();
  expect(isResting({ ...view, record: { ...parent, title: "New title" } })).toBe(true);
  expect(read).not.toHaveBeenCalled();

  const writing = {
    ...view,
    transcript: applyUpdate(transcript, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Still here" },
    }),
  };
  expect(isResting(writing)).toBe(false);
  expect(isResting({ ...writing, quiet: true })).toBe(true);
});

describe("fresherLiveTurn", () => {
  const turn = (started_at_ms: number, elapsed_ms: number) => ({ started_at_ms, elapsed_ms, ttft_ms: null, streamed_chars: 0, est_tokens_per_sec: null });
  it("keeps a newer clock over an older read", () => {
    expect(fresherLiveTurn(turn(10, 900), turn(10, 300))).toEqual(turn(10, 900));
    expect(fresherLiveTurn(turn(10, 300), turn(10, 900))).toEqual(turn(10, 900));
    expect(fresherLiveTurn(turn(20, 100), turn(10, 900))).toEqual(turn(20, 100));
    expect(fresherLiveTurn(undefined, turn(10, 1))).toEqual(turn(10, 1));
    expect(fresherLiveTurn(turn(10, 1), null)).toEqual(turn(10, 1));
  });
});
