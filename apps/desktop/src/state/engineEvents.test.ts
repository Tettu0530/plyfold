import { expect, it, vi } from "vitest";

import { api, onArtifactEvent, onEngineEvent, thisWindow, type ArtifactEvent } from "@/lib/api";
import { notify } from "@/lib/notify";
import type { EngineEvent, PendingMail, SessionRecord, WorkflowRecord } from "@/lib/types";
import { useStore } from "./store";

vi.mock("./store/links", async (importOriginal) => ({ ...(await importOriginal<typeof import("./store/links")>()), followLinks: vi.fn() }));
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  inTauri: true,
  onEngineEvent: vi.fn(),
  onArtifactEvent: vi.fn(),
}));
vi.mock("@/lib/notify", () => ({ notify: vi.fn() }));

const record = (id: string, patch: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  title: `Title ${id}`,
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
  ...patch,
});

it("takes engine events into the store: buffered text first, then the event, its notices and what waits for it", async () => {
  vi.stubGlobal("document", { hasFocus: () => false });
  const get = useStore.getState;
  let emit!: (e: EngineEvent) => void;
  let emitArtifact!: (e: ArtifactEvent) => void;
  vi.mocked(onEngineEvent).mockImplementation(async (handler) => {
    emit = handler;
    return () => {};
  });
  vi.mocked(onArtifactEvent).mockImplementation(async (handler) => {
    emitArtifact = handler;
    return () => {};
  });
  const mail = (id: string) => ({ id, from: { id: "b", title: "B" }, text: "Hi", reply: false }) as PendingMail;
  vi.spyOn(api, "listSessions").mockResolvedValue([record("a"), record("b", { delegate_of: "a" })]);
  vi.spyOn(api, "listProfiles").mockResolvedValue([]);
  vi.spyOn(api, "getSettings").mockResolvedValue({ settings: { ...get().settings, language: "en" }, config_path: "", state_dir: "" });
  vi.spyOn(api, "setUiLang").mockResolvedValue(undefined);
  vi.spyOn(api, "listRepos").mockResolvedValue([]);
  vi.spyOn(api, "scheduledResumes").mockResolvedValue([["a", 5]]);
  vi.spyOn(api, "waitingMail").mockResolvedValue([["a", mail("m1")]]);
  vi.spyOn(api, "listTasks").mockResolvedValue([]);
  const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);

  await get().init();
  await get().init();
  expect(onEngineEvent).toHaveBeenCalledTimes(1);
  await vi.waitFor(() => expect(get().mail.a).toHaveLength(1));
  expect(get()).toMatchObject({ ready: true, resumes: { a: 5 } });

  emit({ type: "mail_waiting", session_id: "a", mail: mail("m2") });
  emit({ type: "mail_resolved", session_id: "a", mail_id: "m1" });
  expect(get().mail.a.map((m) => m.id)).toEqual(["m2"]);
  emit({ type: "resume_scheduled", session_id: "a", at: null } as EngineEvent);
  expect(get().resumes).toEqual({});

  const workflow = { id: "w", session_id: "a", title: "Flow", status: "running", agents: [], finished_at: null } as unknown as WorkflowRecord;
  emit({ type: "workflow", workflow });
  emit({ type: "workflow", workflow: { ...workflow, status: "failed", finished_at: 9 } });
  expect(get()).toMatchObject({ workflowsBySession: { a: ["w"] }, failedWorkflows: { w: 9 } });
  expect(notify).toHaveBeenCalledTimes(1);

  emitArtifact({ kind: "enqueue_prompt", session: "a", text: "From the page" } as ArtifactEvent);
  expect(prompt).toHaveBeenCalledWith("a", "From the page", []);
  get().enqueue("a", "Next", []);
  emit({ type: "update", session_id: "a", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } } });
  emit({ type: "turn_ended", session_id: "a", stop_reason: "end_turn", error: null, limited: false } as EngineEvent);
  expect(get().sessions.a.transcript.items.map((i) => i.kind)).toEqual(["user", "agent", "stats"]);
  expect(get().unread.a).toMatchObject({ error: false });
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Title a", session: "a", quiet: true }));
  expect(prompt).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  expect(prompt).toHaveBeenLastCalledWith("a", "Next", []);

  // The engine tells every window about a prompt: the one it was sent from has it already, another computer's shows it
  const users = () => get().sessions.a.transcript.items.filter((i) => i.kind === "user").length;
  const before = users();
  const sent = (sender: string) => ({ sessionUpdate: "plyfold_mailbox_turn", text: "Next", prompt: [], sender });
  emit({ type: "update", session_id: "a", update: sent(thisWindow) });
  emit({ type: "status", session_id: "a", status: "working" });
  expect(users()).toBe(before);
  emit({ type: "update", session_id: "a", update: sent("another") });
  emit({ type: "status", session_id: "a", status: "working" });
  expect(users()).toBe(before + 1);

  emit({ type: "turn_ended", session_id: "b", stop_reason: null, error: "boom", limited: false } as EngineEvent);
  expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Title b", quiet: false }));

  // An attention notice read in one status comes back once the session leaves it
  emit({ type: "status", session_id: "a", status: "stalled" });
  get().markNotificationsRead([{ kind: "attention", sessionId: "a", status: "stalled", at: 1 }]);
  expect(get().readAttention).toEqual({ a: { status: "stalled", at: 1 } });
  emit({ type: "status", session_id: "a", status: "working" });
  expect(get().readAttention).toEqual({});
  vi.unstubAllGlobals();
});
