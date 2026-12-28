// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import type { SessionRecord, UltraRun, WorkflowRecord } from "@/lib/types";
import { ultraPaneOf } from "./paneIds";
import { newView } from "./store/sessions";
import { standsForUltra, ultraRunsOf, withRun } from "./store/ultraRuns";
import { openTabs, useStore } from "./store";

const run = (id: string, patch: Partial<UltraRun> = {}): UltraRun => ({
  id,
  session_id: "s1",
  title: id,
  status: "done",
  asks: false,
  created_at: 1,
  finished_at: 2,
  done: 1,
  total: 1,
  own: true,
  ...patch,
});
const record = (patch: object = {}) =>
  ({
    id: "w1",
    session_id: "s1",
    title: "w1",
    status: "done",
    question: null,
    created_at: 1,
    finished_at: 2,
    ultra: { tasks: [{ status: "done" }] },
    ...patch,
  }) as unknown as WorkflowRecord;
const session = (status = "idle") => newView({ id: "s1", title: "x", agent: "claude", profile: "claude", repo_path: "/r", status } as unknown as SessionRecord);
const first = useStore.getState();

beforeEach(() => {
  vi.restoreAllMocks();
  useStore.setState(first, true);
});

describe("the list of Ultra Workflows", () => {
  it("follows records, and stays the same object while a row would not change", () => {
    const runs = { w1: run("w1") };
    expect(withRun(runs, record({ log: ["more"] }))).toBe(runs);
    expect(withRun(runs, record({ status: "running", question: {} })).w1).toMatchObject({ status: "running", asks: true, own: true });
    // One not listed yet has to be asked about, and other workflows are not listed
    expect(withRun({}, record())).toEqual({});
    expect(withRun({}, record({ ultra: null }), true)).toEqual({});
  });

  it("gives a session's latest first, and says whether the session stands for one", () => {
    const runs = { a: run("a"), b: run("b", { created_at: 5, own: false }), c: run("c", { session_id: "s2", own: false }) };
    expect(ultraRunsOf(runs, "s1").map((r) => r.id)).toEqual(["b", "a"]);
    expect([standsForUltra(runs, "s1"), standsForUltra(runs, "s2"), standsForUltra(runs, "s3")]).toEqual([true, false, false]);
  });
});

describe("opening the session of an Ultra Workflow", () => {
  const opened = async (status: string, own: boolean, itself?: boolean) => {
    vi.spyOn(api, "transcriptPages").mockResolvedValue(null);
    vi.spyOn(api, "sessionInfo").mockResolvedValue(null as never);
    vi.spyOn(api, "sessionHistory").mockResolvedValue({ events: [], upto: 0, next: null });
    useStore.setState({ sessions: { s1: session(status) }, ultraRuns: { w1: run("w1", { own }) } });
    await useStore.getState().switchToSession("s1", itself);
    return openTabs(useStore.getState());
  };
  it("shows the workflow", async () => expect(await opened("idle", true)).toEqual([ultraPaneOf("s1", "w1")]));
  it("shows the conversation when asked for", async () => expect(await opened("idle", true, true)).toEqual(["s1"]));
  it("shows the conversation while it waits for an answer", async () => expect(await opened("awaiting_permission", true)).toEqual(["s1"]));
  it("shows a session that only asked for one as it is", async () => expect(await opened("idle", false)).toEqual(["s1"]));
});
