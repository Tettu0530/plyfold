// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from "vitest";

import { defaultUltraForm } from "@/components/pane/ultraForm";
import { api } from "@/lib/api";
import { fromPath } from "@/lib/attachments";
import type { SessionRecord, WorkflowRecord } from "@/lib/types";
import { readComposerDraft } from "./composerDrafts";
import { useStore } from "./store";

const ID = "draft:u";
const GOAL = "Make the parser faster\nand keep its tests green";
const request = { goal: GOAL, profile: "claude" };
const form = { ...defaultUltraForm("claude", GOAL), concurrency: "2" };
const rec = { id: "s1", title: "x", agent: "claude", profile: "claude", repo_path: "/r", status: "starting", chat: false } as unknown as SessionRecord;
const first = useStore.getState();

beforeEach(() => {
  vi.restoreAllMocks();
  useStore.setState(first, true);
  useStore.setState({
    drafts: { [ID]: { profile: "claude", repo: "/r", worktree: false, chat: false, choices: {}, busy: false, error: null } },
    checkGitFolder: async () => true,
  });
});

/** Starting the session: it exists at once, and the agent answers when `ready` settles */
const startsWith = (ready: Promise<unknown>) =>
  vi.spyOn(api, "startSession").mockImplementation(async (_args, created) => {
    created?.(rec);
    await ready;
    return rec;
  });

describe("starting an Ultra Workflow", () => {
  it("is marked on the draft and its session until the workflow is recorded", async () => {
    let ready = () => {};
    startsWith(new Promise<void>((r) => (ready = r)));
    let seen: unknown;
    vi.spyOn(api, "requestUltraWorkflow").mockImplementation(async () => {
      seen = useStore.getState().sessions.s1?.startingUltra;
      return { id: "w1", session_id: "s1", status: "pending", agents: [], audit: [], log: [] } as unknown as WorkflowRecord;
    });
    const started = useStore.getState().startUltraDraft(ID, request, form);
    expect(useStore.getState().drafts[ID].startingUltra).toEqual(request);
    await vi.waitFor(() => expect(useStore.getState().sessions.s1?.startingUltra).toEqual(request));
    ready();
    await started;
    expect(seen).toEqual(request);
    expect(useStore.getState().sessions.s1.startingUltra).toBeUndefined();
    expect(useStore.getState().workflows.w1).toBeDefined();
  });

  it("gives the goal and settings back when the session cannot start", async () => {
    startsWith(Promise.reject(new Error("no agent")));
    await useStore.getState().startUltraDraft(ID, request, form);
    const { drafts, sessions } = useStore.getState();
    expect(drafts[ID]).toMatchObject({ busy: false, ultraForm: form, retryInput: { text: GOAL } });
    expect(drafts[ID].error).toContain("no agent");
    expect(drafts[ID].startingUltra).toBeUndefined();
    expect(sessions.s1.startingUltra).toBeUndefined();
  });

  it("sends the attached files with the goal, and gives both back when either step fails", async () => {
    const file = fromPath("/r/spec.md");
    const ask = vi.spyOn(api, "requestUltraWorkflow").mockRejectedValue(new Error("spec.md is not a file"));
    startsWith(Promise.resolve());
    await useStore.getState().startUltraDraft(ID, request, form, [file]);
    expect(ask).toHaveBeenCalledWith("s1", request, [{ kind: "file", path: "/r/spec.md" }]);
    expect(readComposerDraft("s1")).toMatchObject({ text: GOAL, attachments: [file] });

    useStore.setState({ drafts: { [ID]: { profile: "claude", repo: "/r", worktree: false, chat: false, choices: {}, busy: false, error: null } } });
    startsWith(Promise.reject(new Error("no agent")));
    await useStore.getState().startUltraDraft(ID, request, form, [file]);
    expect(useStore.getState().drafts[ID].retryInput).toMatchObject({ text: GOAL, attachments: [file] });
  });

  it("shows the session itself when the workflow cannot be asked for", async () => {
    startsWith(Promise.resolve());
    vi.spyOn(api, "requestUltraWorkflow").mockRejectedValue(new Error("refused"));
    await useStore.getState().startUltraDraft(ID, request, form);
    expect(useStore.getState().sessions.s1.startingUltra).toBeUndefined();
    expect(JSON.stringify(useStore.getState().sessions.s1.transcript.items)).toContain("refused");
  });
});
