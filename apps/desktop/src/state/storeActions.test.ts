import { afterEach, describe, expect, it, vi } from "vitest";

import { api } from "@/lib/api";
import { fromWire } from "@/lib/attachments";
import type { QueuedTask, SessionInfo, SessionRecord, ShellEvent, WorkflowRecord } from "@/lib/types";
import { leaves, preset } from "./layout";
import { tabsAt } from "./paneTabs";
import { atHome } from "./store/settings";
import { ARTIFACT_LIBRARY_PANE, isArtifact, openTabs, turnDiffPaneOf, useStore, type SessionView } from "./store";
import { nextMode } from "./store/starting";
import { emptyTranscript } from "./transcript";

const record = (id: string, patch: Partial<SessionRecord> = {}): SessionRecord => ({
  id,
  title: id,
  profile: "mock",
  agent: "mock",
  repo_path: "/r",
  worktree_path: null,
  branch: null,
  base_ref: null,
  acp_session_id: null,
  status: "idle",
  created_at: 0,
  updated_at: 0,
  ...patch,
});
const view = (id: string, patch: Partial<SessionRecord> = {}): SessionView => ({
  record: record(id, patch),
  info: null,
  transcript: emptyTranscript(),
  permissions: [],
  forms: [],
  historyLoaded: true,
  lastError: null,
  pending: {},
});

const original = useStore.getState();
const get = useStore.getState;
const only = (...views: SessionView[]) =>
  useStore.setState({ ...original, sessions: Object.fromEntries(views.map((v) => [v.record.id, v])), layout: preset(1), paneCount: 1, panes: [null] }, true);

afterEach(() => {
  vi.restoreAllMocks();
  useStore.setState(original, true);
});

describe("panes and the pages in them", () => {
  it("splits, moves and focuses panes, and keeps the sidebar within its bounds", () => {
    only(view("a"), view("b"));
    const slot = get().splitPane(0, "right", null);
    expect(get()).toMatchObject({ paneCount: 2, focusedPane: 0 });
    get().movePane(slot, 0, "left");
    expect(leaves(get().layout)).toEqual([slot, 0]);
    expect(get().focusedPane).toBe(slot);
    get().focusPane(0);
    expect(get().focusedPane).toBe(0);
    const open = get().sidebarOpen;
    get().toggleSidebar();
    expect(get().sidebarOpen).toBe(!open);
    get().setSidebarWidth(10_000);
    expect(get().sidebarWidth).toBe(420);
  });

  it("opens a page, follows its address, and swaps it with an artifact and back", () => {
    only();
    get().openPreview("https://example.com/", "x");
    const [page] = Object.keys(get().previews);
    expect(openTabs(get())).toEqual([page]);
    get().setPreviewUrl(page, "https://example.com/next");
    expect(get().previews[page].url).toBe("https://example.com/next");

    get().showArtifactIn(page, "http://127.0.0.1:4000/");
    expect(openTabs(get())).toEqual([ARTIFACT_LIBRARY_PANE]);
    expect(get().previews).toEqual({});
    get().setArtifactUrl(ARTIFACT_LIBRARY_PANE, "http://127.0.0.1:4000/a/art_1");
    expect(get().artifacts[ARTIFACT_LIBRARY_PANE]).toMatchObject({ url: "http://127.0.0.1:4000/a/art_1", fromLibrary: true });

    get().showBrowserStart(ARTIFACT_LIBRARY_PANE);
    expect(get().artifacts).toEqual({});
    expect(Object.values(get().previews)).toEqual([{ url: "", anchor: "x" }]);
  });

  it("opens a turn's diff beside its session once, and selects it the next time", () => {
    only(view("a"));
    useStore.setState({ panes: ["a"] });
    get().openTurnDiff("a", "1", "2");
    get().openTurnDiff("a", "1", "2");
    expect(openTabs(get())).toEqual(["a", turnDiffPaneOf("a", "1", "2")]);
    expect(get().paneCount).toBe(2);
  });

  it("shows a file in the session's Files panel, counting each request", () => {
    only(view("a"));
    useStore.setState({ panes: ["a"] });
    get().showInFiles("a", "src/x.ts", 3);
    get().showInFiles("a", "src/x.ts", 3);
    expect(get().fileTargets.a).toEqual({ rel: "src/x.ts", line: 3, seq: 2 });
    expect(get().sidePanels.a).toEqual({ tab: "files" });
    get().closeSidePanel("a");
    expect(get().sidePanels).toEqual({});
  });
});

describe("find", () => {
  it("toggles per session, restarts on a new query, and wraps around", () => {
    get().toggleFind("a");
    get().setFindQuery("hello");
    get().stepFind(-1, 3);
    expect(get().find).toMatchObject({ sessionId: "a", query: "hello", active: 2 });
    get().stepFind(1, 3);
    expect(get().find?.active).toBe(0);
    get().showFind("b", "x", 4);
    expect(get().find).toMatchObject({ sessionId: "b", active: 4 });
    get().toggleFind("b");
    expect(get().find).toBeNull();
    get().showFind("b", "x", 0);
    get().closeFind();
    expect(get().find).toBeNull();
  });
});

describe("app screens and settings", () => {
  it("shows one screen over the panes at a time", () => {
    get().openProfiles();
    get().openSettings();
    expect(get()).toMatchObject({ profilesView: null, settingsView: { closing: false }, pluginsView: false });
    get().openRepos("/r");
    expect(get()).toMatchObject({ settingsView: null, reposView: { repo: "/r" } });
    get().openRepos();
    expect(get().reposView).toEqual({ repo: null });
    get().openRemote();
    expect(get()).toMatchObject({ reposView: null, remoteView: true });
    get().goHome();
    expect(get().remoteView).toBe(false);
    get().openSettings();
    get().openPlugins();
    expect(get()).toMatchObject({ settingsView: null, pluginsView: true });
    get().openProfiles();
    get().goHome();
    expect(get()).toMatchObject({ profilesView: null, pluginsView: false });
  });

  it("goes Home when something is opened in a pane", () => {
    get().openSettings();
    get().newDraft();
    expect(atHome(get())).toBe(true);
    get().openRemote();
    get().splitFocused("right");
    expect(atHome(get())).toBe(true);
  });

  it("stays on the screen when an agent opens an artifact", () => {
    get().openRepos("/r");
    get().applyArtifactEvent({ kind: "open_artifact", url: "http://127.0.0.1:1/a/x" } as Parameters<ReturnType<typeof get>["applyArtifactEvent"]>[0]);
    expect(get().reposView).toEqual({ repo: "/r" });
    expect(openTabs(get()).some(isArtifact)).toBe(true);
  });

  it("puts the settings back when they could not be saved", async () => {
    vi.spyOn(api, "saveSettings").mockResolvedValueOnce(undefined).mockRejectedValueOnce("disk full");
    await get().saveSettings({ stall_seconds: 60 });
    expect(get().settings.stall_seconds).toBe(60);
    const saving = get().saveSettings({ stall_seconds: 30 });
    expect(get().settings.stall_seconds).toBe(30);
    await expect(saving).rejects.toBe("disk full");
    expect(get().settings.stall_seconds).toBe(60);
  });
});

describe("handoff and context reset", () => {
  it("keeps the note until it is used, and drops one cancelled while it was written", async () => {
    only(view("a"));
    let write: (note: string) => void = () => {};
    vi.spyOn(api, "writeHandoff").mockImplementation(() => new Promise((resolve) => (write = resolve)));
    const first = get().writeHandoff("a");
    expect(get().handoffs).toEqual({ a: null });
    write("Goal");
    await first;
    expect(get().handoffs).toEqual({ a: "Goal" });
    get().dropHandoff("a");
    const second = get().writeHandoff("a");
    get().dropHandoff("a");
    write("Late");
    await second;
    expect(get().handoffs).toEqual({});
  });

  it("reads the log again after a reset, also when the reset failed", async () => {
    only(view("a"));
    useStore.setState({ handoffs: { a: "Goal" } });
    vi.spyOn(api, "transcriptPages").mockResolvedValue(null);
    const history = vi.spyOn(api, "sessionHistory").mockResolvedValue({
      events: [{ id: 1, session_id: "a", ts: 1, kind: "note", payload: "context:reset\nGoal" }],
      upto: 1,
      next: null,
    });
    const reset = vi.spyOn(api, "resetContext").mockResolvedValueOnce(record("a")).mockRejectedValueOnce("gone");
    await get().resetContext("a", " Goal ");
    expect(reset).toHaveBeenLastCalledWith("a", "Goal");
    expect(get().handoffs).toEqual({});
    expect(get().sessions.a.transcript.items).toEqual([{ kind: "reset", note: "Goal" }]);
    await expect(get().resetContext("a")).rejects.toBe("gone");
    await get().showEarlier("a");
    expect(history).toHaveBeenCalledTimes(3);
    expect(history).toHaveBeenLastCalledWith("a", null, true);
    expect(get().sessions.a.whole).toBe(true);
  });
});

describe("shell runs", () => {
  it("buffers output in order, also what came before the run id, and sends the run on", async () => {
    only(view("a"));
    let emit: (e: ShellEvent) => void = () => {};
    vi.spyOn(api, "startShell").mockImplementation(async (_id, _command, on) => {
      emit = on;
      on({ kind: "output", data: "one\n" });
      return 7;
    });
    await get().runShell("a", "ls");
    emit({ kind: "output", data: "two\n" });
    emit({ kind: "exit", code: 1, truncated: false });
    expect(get().sessions.a.transcript.items).toMatchObject([{ kind: "shell", run: 7, command: "ls", output: "one\ntwo\n", status: "done", code: 1 }]);
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    get().sendShellOn("a", 7);
    expect(prompt.mock.calls[0][1]).toBe("I ran a command in the session folder (exit 1):\n\n~~~~\n$ ls\none\ntwo\n~~~~");
  });
});

describe("switching the mode", () => {
  const info = {
    config: [{ id: "m", category: "mode", name: "Mode", current: "default", choices: ["default", "plan"].map((value) => ({ value, name: value })) }],
    modes: [],
  } as unknown as SessionInfo;

  it("goes to the agent's next mode and round to the first", async () => {
    only({ ...view("a"), info });
    const set = vi.spyOn(api, "setByCategory").mockResolvedValue(undefined);
    await get().switchMode("a");
    expect(set).toHaveBeenCalledWith("a", "mode", "plan");
    // A stopped session keeps the choice for its next start
    only({ ...view("a", { status: "closed" }), info });
    await get().switchMode("a");
    expect(get().sessions.a.pending.mode).toBe("plan");
    await get().switchMode("a");
    expect(get().sessions.a.pending.mode).toBe("default");
  });

  it("switches a conversation between Ask and Auto", async () => {
    only(view("a", { chat: true }));
    const set = vi.spyOn(api, "setApprovalMode").mockResolvedValue(undefined);
    await get().switchMode("a");
    expect(set).toHaveBeenCalledWith("a", "auto");
  });

  it("is not there without modes to choose from", () => {
    only(view("a"), { ...view("b"), info: { ...info, mode_locked: true } });
    expect([nextMode(get(), "a"), nextMode(get(), "b"), nextMode(get(), "gone"), nextMode(get(), null)]).toEqual([null, null, null, null]);
  });
});

describe("the task queue", () => {
  it("starts tasks up to the limit and puts back one that could not start", async () => {
    only(view("busy", { status: "working" }));
    useStore.setState((s) => ({
      settings: { ...s.settings, max_parallel: 2 },
      drafts: { d: { profile: "mock", repo: "/r", worktree: true, chat: false, choices: {}, busy: false, error: null } },
    }));
    vi.spyOn(api, "saveTasks").mockResolvedValue(undefined);
    const start = vi.spyOn(api, "startSession").mockRejectedValue("no agent");
    await get().queueTask("d", "Fix it\nplease");
    await vi.waitFor(() => expect(get().tasks[0]?.error).toBe("no agent"));
    expect(start).toHaveBeenCalledTimes(1);
    expect(get().tasks[0]).toMatchObject({ title: "Fix it", prompt: "Fix it\nplease", worktree: true });
    // One that failed waits to be started by hand
    await get().pumpTasks();
    expect(start).toHaveBeenCalledTimes(1);
    await get().startTaskNow(get().tasks[0].id);
    expect(start).toHaveBeenCalledTimes(2);
    await get().cancelTask(get().tasks[0].id);
    expect(get().tasks).toEqual([]);
  });

  const draft = {
    profile: "mock",
    repo: "/r",
    worktree: true,
    base: "develop",
    chat: false,
    choices: { model: "big", mode: "plan" },
    busy: false,
    error: null,
  };
  const image = { kind: "image", data: "aGk=", mime: "image/png", name: "shot.png" } as const;
  const file = { kind: "file", path: "/r/a.txt" } as const;

  it("starts a task with the branch, attachments, model and mode of the start screen, also after a restart", async () => {
    only(view("busy", { status: "working" }));
    useStore.setState((s) => ({ settings: { ...s.settings, max_parallel: 1 }, drafts: { d: draft } }));
    const save = vi.spyOn(api, "saveTasks").mockResolvedValue(undefined);
    expect(await get().queueTask("d", "Fix it", [fromWire(image), fromWire(file)])).toBe(true);
    // What the file holds is all that is left after a restart
    const kept = JSON.parse(JSON.stringify(save.mock.calls[0][0])) as QueuedTask[];
    only();
    useStore.setState({ tasks: kept });
    const start = vi.spyOn(api, "startSession").mockResolvedValue(record("new"));
    const choice = (category: "model" | "mode", current: string, other: string) => ({
      id: category,
      category,
      name: category,
      current,
      choices: [current, other].map((value) => ({ value, name: value })),
    });
    vi.spyOn(api, "sessionInfo").mockResolvedValue({ config: [choice("model", "small", "big"), choice("mode", "default", "plan")], modes: [] } as never);
    const set = vi.spyOn(api, "setByCategory").mockResolvedValue(undefined);
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    await get().pumpTasks();
    expect(start.mock.calls[0][0]).toMatchObject({ worktree: true, branch: { base: "develop" } });
    expect(set.mock.calls).toEqual([
      ["new", "model", "big"],
      ["new", "mode", "plan"],
    ]);
    expect(prompt).toHaveBeenCalledWith("new", "Fix it", [image, file]);
    expect(get().tasks).toEqual([]);
  });

  it("starts a task queued by an older version", async () => {
    only();
    useStore.setState({ tasks: [{ id: "t", profile: "mock", repo: "/r", worktree: false, prompt: "Old", title: "Old", created_at: 1 }] });
    vi.spyOn(api, "saveTasks").mockResolvedValue(undefined);
    vi.spyOn(api, "startSession").mockResolvedValue(record("new"));
    vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    await get().pumpTasks();
    expect(prompt).toHaveBeenCalledWith("new", "Old", []);
  });

  it("says on the draft why a task could not be queued", async () => {
    only();
    useStore.setState({ drafts: { d: draft } });
    vi.spyOn(api, "saveTasks").mockRejectedValue("too long");
    expect(await get().queueTask("d", "Fix it")).toBe(false);
    expect(get().tasks).toEqual([]);
    expect(get().drafts.d.error).toBe("too long");
  });
});

describe("side chats", () => {
  it("quotes an answer, and refreshing starts over from the main conversation", async () => {
    only(view("a"));
    const side = (id: string) => record(id, { side_of: "a" });
    const open = vi.spyOn(api, "openSideChat").mockResolvedValueOnce(side("side1")).mockResolvedValueOnce(side("side2"));
    const close = vi.spyOn(api, "closeSideChat").mockResolvedValue(undefined);
    vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    vi.spyOn(api, "getApprovalMode").mockResolvedValue("ask");
    await get().askSideChat("a", " An answer ");
    expect(get().sideChats.a).toMatchObject({ id: "side1", error: null });
    expect(get().quotes).toEqual({ side1: "An answer" });
    expect(get().composerInsert).toMatchObject({ scope: "side1", text: "" });
    get().setQuote("side1", null);
    expect(get().quotes).toEqual({});
    await get().refreshSideChat("a");
    expect(close).toHaveBeenCalledWith("side1");
    expect(open).toHaveBeenCalledTimes(2);
    expect(get().sessions.side1).toBeUndefined();
    expect(get().sideChats.a.id).toBe("side2");
  });
});

describe("workflows, comparisons and kept branches", () => {
  it("indexes loaded workflows by session and dismisses a failed one", async () => {
    const w = { id: "w1", session_id: "a", status: "running" } as WorkflowRecord;
    vi.spyOn(api, "workflows").mockResolvedValueOnce([w]).mockRejectedValueOnce("gone");
    await get().loadWorkflows("a");
    await get().loadWorkflows("a");
    expect(get()).toMatchObject({ workflows: { w1: w }, workflowsBySession: { a: ["w1"] } });
    useStore.setState({ failedWorkflows: { w1: 1, w2: 2 } });
    get().dismissFailedWorkflow("w1");
    expect(get().failedWorkflows).toEqual({ w2: 2 });
  });

  it("remembers a comparison's verdict, and lists each kept branch once", () => {
    get().setVerdict("g", "old", ["x", "y"]);
    get().setVerdict("g", "a", ["y", "x"]);
    expect(get().verdicts).toEqual({ g: "a" });
    expect(get().verdictRuns).toEqual({ a: ["y", "x"] });
    const branch = (repo: string) => ({ branch: "b", repo }) as never;
    get().noteKeptBranches([branch("/1")]);
    get().noteKeptBranches([branch("/2")]);
    expect(get().keptBranches).toEqual([{ branch: "b", repo: "/2" }]);
    get().dismissKeptBranches();
    expect(get().keptBranches).toEqual([]);
  });
});

describe("a session's record", () => {
  it("is replaced when it is renamed, arranged, restored or listed again", async () => {
    only(view("a", { trashed_at: 1 }), view("b"));
    vi.spyOn(api, "renameSession").mockResolvedValue(undefined);
    await get().renameSession("a", "  New name ");
    expect(get().records.a.title).toBe("New name");
    vi.spyOn(api, "restoreSession").mockResolvedValue(record("a", { title: "Restored" }));
    await get().restoreSession("a");
    expect(get().records.a.title).toBe("Restored");
    vi.spyOn(api, "arrangeSession").mockImplementation(async (id) => record(id, { title: `${id} pinned` }));
    await get().arrangeSessions([
      { id: "a", pinned: true, rank: 1 },
      { id: "gone", pinned: true, rank: 2 },
    ]);
    expect(Object.keys(get().sessions)).toEqual(["a", "b"]);
    expect(get().records.a.title).toBe("a pinned");
    vi.spyOn(api, "changeFolder").mockResolvedValueOnce(record("b")).mockRejectedValueOnce("no folder");
    vi.spyOn(api, "listSessions").mockResolvedValue([record("b", { repo_path: "/new" }), record("c")]);
    expect(await get().changeFolder("b", "/new")).toBeNull();
    expect(get().records.b.repo_path).toBe("/new");
    expect(get().sessions.c.historyLoaded).toBe(false);
    expect(await get().changeFolder("b", "/x")).toBe("no folder");
  });
});

describe("continuing elsewhere", () => {
  it("a handover takes the session's place, and a fork opens beside it with its log unread", async () => {
    only(view("a"), view("new"));
    useStore.setState({ panes: ["a"] });
    vi.spyOn(api, "handOver").mockResolvedValue(record("new"));
    await get().handOver("a", "other");
    expect(tabsAt(get(), 0)).toEqual(["new"]);

    vi.spyOn(api, "forkSession").mockResolvedValue(record("fork"));
    vi.spyOn(api, "transcriptPages").mockResolvedValue(null);
    vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    const history = vi.spyOn(api, "sessionHistory").mockResolvedValue({ events: [], upto: 0, next: null });
    await get().forkSession("new", true);
    expect(history).toHaveBeenCalledWith("fork", null, false);
    expect(openTabs(get())).toContain("fork");
  });

  it("a CLI conversation replaces the draft it was picked in, or gives the draft its reason back", async () => {
    only();
    const draft = { profile: "mock", repo: "/r", worktree: false, chat: false, choices: {}, busy: false, error: null };
    useStore.setState({ drafts: { "draft:1": draft }, panes: ["draft:1"] });
    vi.spyOn(api, "transcriptPages").mockResolvedValue(null);
    vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    vi.spyOn(api, "sessionHistory").mockResolvedValue({ events: [], upto: 0, next: null });
    const adopt = vi.spyOn(api, "adoptCliSession").mockImplementationOnce(async (...args) => {
      args[5]?.(record("cli"));
      expect(openTabs(get())).toEqual(["cli"]);
      throw "not found";
    });
    await get().adoptCliSession("draft:1", "acp", "Title");
    expect(openTabs(get())).toEqual(["draft:1"]);
    expect(get().drafts["draft:1"]).toMatchObject({ busy: false, error: "not found" });
    adopt.mockImplementation(async (...args) => {
      args[5]?.(record("cli"));
      return record("cli");
    });
    await get().adoptCliSession("draft:1", "acp", "Title");
    expect(openTabs(get())).toEqual(["cli"]);
    expect(get().drafts).toEqual({});
  });
});
