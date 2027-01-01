import { describe, expect, it, vi } from "vitest";
import { captureView } from "./sessionLayouts";
import { singleView } from "./viewTabs";
import { api } from "@/lib/api";
import { fromPath } from "@/lib/attachments";

import type { EngineEvent, PendingMail, SessionInfo, SessionRecord, WorkflowRecord } from "@/lib/types";
import { leaves, preset } from "./layout";
import { tabsAt } from "./paneTabs";
import {
  ARTIFACT_LIBRARY_PANE,
  diffPaneOf,
  diffSessionOf,
  turnDiffPaneOf,
  defaultProfile,
  applyStreamEvents,
  evictInactiveTranscripts,
  keepUnchanged,
  loadSession,
  modeIds,
  reduceEvent,
  restoreLayout,
  scheduleStreamEvent,
  useStore,
  type SessionView,
  openTabs,
} from "./store";

const record: SessionRecord = {
  id: "s1",
  title: "t",
  profile: "mock",
  agent: "mock",
  repo_path: "/r",
  worktree_path: null,
  branch: null,
  base_ref: null,
  acp_session_id: null,
  status: "starting",
  created_at: 0,
  updated_at: 0,
};

const info = (tps: number): SessionInfo => ({
  config: [],
  modes: [],
  current_mode: null,
  context_used: 10,
  context_size: 100,
  cost: null,
  reported_model: null,
  last_turn: { usage: null, elapsed_ms: 1000, ttft_ms: 100, tokens_per_sec: tps, estimated: false },
  total: { input: 0, output: 0, cached_read: 0, cached_write: 0, thought: 0, total: 0 },
  live: null,
});

it("asks the source agent to send to the selected session and rejects a trashed session", async () => {
  const original = useStore.getState();
  const source = { ...record, status: "idle" as const };
  const target = { ...source, id: "s2", title: "Renamed review session", repo_path: "/other", status: "closed" as const };
  const trashed = { ...target, id: "s3", trashed_at: 123 };
  const sessions = [source, target, trashed].reduce((views, session) => reduceEvent(views, { type: "session_created", session }), {});
  const prompt = vi.spyOn(api, "prompt").mockResolvedValue();
  const prepare = vi.spyOn(api, "prepareSessionMessage").mockResolvedValue("Send the review request using the mailbox");
  useStore.setState({ sessions, effort: { profiles: {}, sessions: {} } });
  try {
    const { sendToSession } = useStore.getState();
    const file = fromPath("/r/detail.txt");
    expect(await sendToSession("s1", "s3", "Review this", [file])).toBeTruthy();
    expect(prepare).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    expect(await sendToSession("s1", "s2", "Review this", [file])).toBeNull();
    expect(prepare).toHaveBeenCalledExactlyOnceWith("s1", "s2", "Review this");
    expect(prompt).toHaveBeenCalledExactlyOnceWith("s1", "Send the review request using the mailbox", [file.wire]);
  } finally {
    prompt.mockRestore();
    prepare.mockRestore();
    useStore.setState(original);
  }
});

it("marks selected notifications as read without clearing newer or unrelated notifications", () => {
  const { sessions, unread, backgroundNotices, readAttention } = useStore.getState();
  const current = { ...record, status: "stalled" as const, updated_at: 30 };
  useStore.setState({
    sessions: reduceEvent({}, { type: "session_created", session: current }),
    unread: { s1: { at: 20, error: false }, other: { at: 21, error: false } },
    backgroundNotices: [
      { sessionId: "s1", taskId: "a", at: 22 },
      { sessionId: "s1", taskId: "b", at: 23 },
    ],
    readAttention: {},
  });
  try {
    const { markNotificationsRead } = useStore.getState();
    markNotificationsRead([
      { kind: "turn", sessionId: "s1", at: 19 },
      { kind: "background", sessionId: "s1", taskId: "a", at: 22 },
      { kind: "attention", sessionId: "s1", status: "error", at: 29 },
    ]);
    expect(useStore.getState().unread.s1.at).toBe(20);
    expect(useStore.getState().backgroundNotices.map((notice) => notice.taskId)).toEqual(["b"]);
    expect(useStore.getState().readAttention).toEqual({});

    markNotificationsRead([
      { kind: "turn", sessionId: "s1", at: 20 },
      { kind: "background", sessionId: "s1", taskId: "b", at: 23 },
      { kind: "attention", sessionId: "s1", status: "stalled", at: 30 },
    ]);
    expect(useStore.getState().unread).toEqual({ other: { at: 21, error: false } });
    expect(useStore.getState().backgroundNotices).toEqual([]);
    expect(useStore.getState().readAttention).toEqual({ s1: { status: "stalled", at: 30 } });
    expect(useStore.getState().sessions.s1.record.status).toBe("stalled");
  } finally {
    useStore.setState({ sessions, unread, backgroundNotices, readAttention });
  }
});

it("keeps a read attention notice read until its session leaves that status", () => {
  const original = useStore.getState();
  const failed = { ...record, status: "error" as const, updated_at: 30 };
  useStore.setState({ ready: true, sessions: reduceEvent({}, { type: "session_created", session: failed }), records: { s1: failed }, readAttention: {} });
  try {
    useStore.getState().markNotificationsRead([{ kind: "attention", sessionId: "s1", status: "error", at: 30 }]);
    expect(useStore.getState().readAttention.s1?.status).toBe("error");
    // A rename moves updated_at but not the status: still read
    useStore.setState({ records: { s1: { ...failed, title: "renamed", updated_at: 40 } } });
    expect(useStore.getState().readAttention.s1?.status).toBe("error");
    // Back to idle, the mark goes, so a later error is a new notice
    useStore.setState({ records: { s1: { ...failed, status: "idle", updated_at: 50 } } });
    expect(useStore.getState().readAttention.s1).toBeUndefined();
  } finally {
    useStore.setState(original);
  }
});

describe("reduceEvent", () => {
  it("marks the main agent quiet when its message ends, until it sends more", () => {
    let s: Record<string, SessionView> = reduceEvent({}, { type: "session_created", session: record });
    const update = (u: Record<string, unknown>) => {
      s = reduceEvent(s, { type: "update", session_id: "s1", update: u as never });
    };
    s = reduceEvent(s, { type: "status", session_id: "s1", status: "working" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Waiting for the review" } });
    expect(s.s1.quiet).toBeFalsy();
    update({ sessionUpdate: "usage_update", used: 10, size: 100 });
    expect(s.s1.quiet).toBe(true);
    update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "next" } });
    expect(s.s1.quiet).toBe(false);
    // A new turn starts over
    update({ sessionUpdate: "usage_update", used: 20, size: 100 });
    s = reduceEvent(s, { type: "status", session_id: "s1", status: "idle" });
    expect(s.s1.quiet).toBe(false);
  });

  it("keeps overlapping permissions until each request is resolved", () => {
    let sessions = reduceEvent({}, { type: "session_created", session: record });
    for (const permission_id of ["p1", "p2", "p3"]) {
      sessions = reduceEvent(sessions, {
        type: "permission_requested",
        session_id: "s1",
        permission_id,
        title: "Read",
        tool_call: {},
        options: [],
      });
    }
    expect(sessions.s1.permissions.map((request) => request.permissionId)).toEqual(["p1", "p2", "p3"]);
    sessions = reduceEvent(sessions, { type: "permission_resolved", session_id: "s1", permission_id: "p2", option_id: "allow" });
    sessions = reduceEvent(sessions, { type: "permission_resolved", session_id: "s1", permission_id: "p1", option_id: "allow" });
    expect(sessions.s1.permissions.map((request) => request.permissionId)).toEqual(["p3"]);
  });

  it("runs a whole turn with a permission request", () => {
    let s: Record<string, SessionView> = reduceEvent({}, { type: "session_created", session: record });
    s = reduceEvent(s, { type: "status", session_id: "s1", status: "working" });
    s = reduceEvent(s, {
      type: "permission_requested",
      session_id: "s1",
      permission_id: "p1",
      title: "Write",
      tool_call: {},
      options: [{ option_id: "allow", name: "Allow", kind: "allow_once" }],
    });
    expect(s.s1.permissions[0]?.permissionId).toBe("p1");
    s = reduceEvent(s, { type: "permission_resolved", session_id: "s1", permission_id: "p1", option_id: "allow" });
    expect(s.s1.permissions).toEqual([]);
    s = reduceEvent(s, { type: "update", session_id: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } });
    // Info arrives before the turn ends; the turn-end numbers use it
    s = reduceEvent(s, { type: "info", session_id: "s1", info: info(42) });
    s = reduceEvent(s, { type: "turn_ended", session_id: "s1", stop_reason: "end_turn", error: null });
    const last = s.s1.transcript.items[s.s1.transcript.items.length - 1];
    expect(last.kind).toBe("stats");
    if (last.kind === "stats") expect(last.stats?.tokens_per_sec).toBe(42);
    expect(s.s1.record.status).toBe("working");
  });

  it("ignores events for unknown sessions and hides launch notices", () => {
    const s = reduceEvent({}, { type: "notice", session_id: "nope", message: "x" });
    expect(s).toEqual({});
    let t: Record<string, SessionView> = reduceEvent({}, { type: "session_created", session: record });
    t = reduceEvent(t, { type: "notice", session_id: "s1", message: "起動: npx …" });
    t = reduceEvent(t, { type: "notice", session_id: "s1", message: "120 秒間、エージェントから何も届いていません" });
    expect(t.s1.transcript.items).toEqual([{ kind: "notice", text: "120 秒間、エージェントから何も届いていません" }]);
  });
});

describe("restoreLayout", () => {
  it("keeps sessions that still exist and drops drafts and removed ones", () => {
    const l = restoreLayout({ panes: ["a", "gone", "draft:1", "b"], layout: preset(4), focusedPane: 3 }, (id) => id === "a" || id === "b");
    expect(l?.panes).toEqual(["a", null, null, "b"]);
    expect(l?.layout).toEqual(preset(4));
    expect(l?.focusedPane).toBe(3);
    expect(l?.sidebarOpen).toBe(true);
  });

  it("restores tab order and selection while skipping transient, missing and duplicate tabs", () => {
    const layout = restoreLayout(
      { layout: preset(2), panes: ["b", "draft:1"], paneTabs: { 0: ["a", "b", "missing", "a"], 1: ["draft:1", "b", "c"] }, focusedPane: 1 },
      (id) => id !== "missing",
    );
    expect(layout?.panes.slice(0, 2)).toEqual(["b", "c"]);
    expect(layout?.paneTabs).toEqual({ 0: ["a", "b"] });
    expect(layout?.focusedPane).toBe(1);
  });

  it("reads older saves with a pane count, and rejects broken data", () => {
    const old = restoreLayout({ panes: ["a", "b"], paneCount: 2, focusedPane: 1, sidebarOpen: false, sidebarWidth: 9999 }, () => true);
    expect(old?.layout).toEqual(preset(2));
    expect(old?.sidebarOpen).toBe(false);
    expect(old?.sidebarWidth).toBe(420);
    expect(restoreLayout(null, () => true)).toBeNull();
    expect(restoreLayout({ panes: [], paneCount: 3 }, () => true)).toBeNull();
    // A focused slot that is not shown falls back to the first pane
    expect(restoreLayout({ panes: ["a"], layout: preset(1), focusedPane: 2 }, () => true)?.focusedPane).toBe(0);
  });
});

describe("renamed", () => {
  it("replaces the title when the agent names the session", () => {
    let s: Record<string, SessionView> = reduceEvent({}, { type: "session_created", session: record });
    s = reduceEvent(s, { type: "renamed", session_id: "s1", title: "リポジトリの概要" });
    expect(s.s1.record.title).toBe("リポジトリの概要");
  });
});

describe("defaultProfile", () => {
  const profiles = [
    { name: "claude", agent: "claude", label: "Claude Code", isolate: false, keyed: false, custom_provider: false },
    { name: "work", agent: "claude", label: "Claude Code", isolate: true, keyed: true, custom_provider: false },
    { name: "codex", agent: "codex", label: "Codex", isolate: false, keyed: false, custom_provider: false },
  ] as Parameters<typeof defaultProfile>[0];

  it("prefers the setting, then the last used profile, then the first named one", () => {
    expect(defaultProfile(profiles, "codex", "work")).toBe("codex");
    expect(defaultProfile(profiles, "", "codex")).toBe("codex");
    expect(defaultProfile(profiles, "", null)).toBe("work");
    // Profiles that no longer exist are skipped
    expect(defaultProfile(profiles, "gone", "gone-too")).toBe("work");
    expect(defaultProfile([], "", null)).toBeNull();
  });
});

describe("queue", () => {
  function idleQueue() {
    const view = reduceEvent({}, { type: "session_created", session: { ...record, status: "idle" } }).s1;
    useStore.setState({ sessions: { s1: view }, queues: { s1: [] } });
    return useStore.getState();
  }

  /** A running turn. By default the agent has just got a tool result back, which is where a follow-up can go in */
  function currentTurn(supportsSteering = true, atToolBoundary = true) {
    idleQueue();
    useStore.setState((s) => {
      const view = s.sessions.s1;
      return {
        sessions: {
          s1: { ...view, info: { ...info(0), supports_steering: supportsSteering }, transcript: { ...view.transcript, inTurn: true } },
        },
      };
    });
    if (atToolBoundary) {
      event({ type: "update", session_id: "s1", update: { sessionUpdate: "tool_call", toolCallId: "earlier", status: "in_progress" } });
      event({ type: "update", session_id: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "earlier", status: "completed" } });
    }
    return useStore.getState();
  }

  function event(event: EngineEvent) {
    useStore.setState((s) => ({ sessions: reduceEvent(s.sessions, event) }));
  }

  it("holds back a message being edited, and sends only that one once saved", () => {
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    try {
      const st = idleQueue();
      const firstFile = fromPath("/r/first.txt");
      const secondFile = fromPath("/r/second.txt");
      st.enqueue("s1", "first", [firstFile]);
      st.enqueue("s1", "second", [secondFile]);
      const [first] = useStore.getState().queues.s1;
      st.editQueued("s1", first.key, true);
      st.sendQueued("s1");
      expect(prompt).not.toHaveBeenCalled();
      expect(useStore.getState().queues.s1.map((item) => item.text)).toEqual(["first", "second"]);

      st.saveQueued("s1", first.key, "first, edited");
      expect(prompt).toHaveBeenCalledExactlyOnceWith("s1", "first, edited", [firstFile.wire]);
      expect(useStore.getState().queues.s1).toMatchObject([{ text: "second", attachments: [secondFile] }]);
    } finally {
      prompt.mockRestore();
    }
  });

  it("sends an edited message to the profiles and sessions it now names, with the files it still has", async () => {
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    const session = vi.spyOn(api, "prepareSessionMessage").mockImplementation(async (_from, to, text) => `to ${to}: ${text}`);
    const profile = vi.spyOn(api, "prepareProfileTask").mockImplementation(async (_from, named, text) => `to ${named.map((p) => p.name).join()}: ${text}`);
    try {
      const st = idleQueue();
      event({ type: "session_created", session: { ...record, id: "s2", title: "Docs", status: "idle" } });
      useStore.setState((s) => ({ sessions: { ...s.sessions, s1: { ...s.sessions.s1, transcript: { ...s.sessions.s1.transcript, inTurn: true } } } }));
      const file = fromPath("/r/a.txt");
      st.enqueue("s1", "first", []);
      st.enqueue("s1", "second", []);
      const [first] = useStore.getState().queues.s1;
      const recipients = [
        { id: "profile:codex", address: "Codex" },
        { id: "s2", address: "Docs" },
      ];
      profile.mockRejectedValueOnce("No such profile");
      st.editQueued("s1", first.key, true);
      expect(await st.saveQueued("s1", first.key, "@Codex @Docs check", { attachments: [file], recipients })).toBe("No such profile");
      expect(useStore.getState().queues.s1[0]).toMatchObject({ text: "first", editing: true });
      expect(await st.saveQueued("s1", first.key, "@Codex @Docs check", { attachments: [file], recipients })).toBeNull();
      expect(useStore.getState().queues.s1).toMatchObject([
        { text: "to s2: check", ownTurn: true, editing: false, attachments: [file] },
        { text: "to codex: @Codex check", ownTurn: true, attachments: [file] },
        { text: "second" },
      ]);
      // With nobody named any more it is an ordinary message again
      await st.saveQueued("s1", first.key, "check", { attachments: [], recipients: [] });
      expect(useStore.getState().queues.s1[0]).toMatchObject({ text: "check", ownTurn: false, attachments: [] });
    } finally {
      for (const spy of [prompt, session, profile]) spy.mockRestore();
    }
  });

  it("sends queued messages one at a time, in order", () => {
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    try {
      const st = idleQueue();
      for (const text of ["first", "second", "/compact", "third"]) st.enqueue("s1", text, []);
      st.sendQueued("s1");
      expect(prompt).toHaveBeenCalledExactlyOnceWith("s1", "first", []);
      expect(useStore.getState().queues.s1.map((item) => item.text)).toEqual(["second", "/compact", "third"]);
      for (const text of ["second", "/compact", "third"]) {
        event({ type: "turn_ended", session_id: "s1", stop_reason: "end_turn", error: null });
        st.sendQueued("s1");
        expect(prompt).toHaveBeenLastCalledWith("s1", text, []);
      }
      expect(prompt).toHaveBeenCalledTimes(4);
    } finally {
      prompt.mockRestore();
    }
  });

  it("restores a message that failed ahead of messages added in flight", async () => {
    const prompt = vi.spyOn(api, "prompt").mockRejectedValue(new Error("Unavailable"));
    try {
      const st = idleQueue();
      st.enqueue("s1", "first", []);
      st.enqueue("s1", "second", []);
      const original = useStore.getState().queues.s1;
      st.sendQueued("s1");
      st.enqueue("s1", "third", []);
      await vi.waitFor(() => {
        const queue = useStore.getState().queues.s1;
        expect(queue.slice(0, 2)).toEqual(original);
        expect(queue.map((item) => item.text)).toEqual(["first", "second", "third"]);
      });
    } finally {
      prompt.mockRestore();
    }
  });

  it("holds follow-ups during foreground tools and sends each on its own, one after the other, when they finish", async () => {
    const steer = vi.spyOn(api, "steerPrompt").mockImplementation(async (_id, text) => {
      event({ type: "update", session_id: "s1", update: { sessionUpdate: "plyfold_prompt_injected", prompt: [{ type: "text", text }] } });
      return true;
    });
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    try {
      const st = currentTurn();
      const file = fromPath("/r/detail.txt");
      event({ type: "update", session_id: "s1", update: { sessionUpdate: "tool_call", toolCallId: "read", status: "in_progress" } });
      st.submitPrompt("s1", "first");
      st.submitPrompt("s1", "second", [file]);
      await Promise.resolve();
      expect(steer).not.toHaveBeenCalled();
      event({ type: "update", session_id: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" } });
      st.sendQueued("s1", true);
      await vi.waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
      expect(steer.mock.calls).toEqual([
        ["s1", "first", []],
        ["s1", "second", [file.wire]],
      ]);
      expect(useStore.getState().sessions.s1.transcript.items.flatMap((i) => (i.kind === "user" ? [i.text] : []))).toEqual(["first", "second"]);
      expect(prompt).not.toHaveBeenCalled();
      expect(useStore.getState().sessions.s1.transcript.inTurn).toBe(true);
      await Promise.resolve();
    } finally {
      steer.mockRestore();
      prompt.mockRestore();
    }
  });

  it("holds a follow-up while the agent is writing and sends it after the next tool call", async () => {
    const steer = vi.spyOn(api, "steerPrompt").mockResolvedValue(true);
    try {
      const st = currentTurn(true, false);
      event({ type: "update", session_id: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Let me look." } } });
      st.submitPrompt("s1", "also check the tests");
      await Promise.resolve();
      expect(steer).not.toHaveBeenCalled();
      event({ type: "update", session_id: "s1", update: { sessionUpdate: "tool_call", toolCallId: "read", status: "in_progress" } });
      event({ type: "update", session_id: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" } });
      st.sendQueued("s1", true);
      expect(steer).toHaveBeenCalledExactlyOnceWith("s1", "also check the tests", []);
      await Promise.resolve();
    } finally {
      steer.mockRestore();
    }
  });

  it("does not interrupt text written after a tool call", async () => {
    const steer = vi.spyOn(api, "steerPrompt").mockResolvedValue(true);
    try {
      const st = currentTurn();
      event({ type: "update", session_id: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Found it." } } });
      st.submitPrompt("s1", "and the docs");
      await Promise.resolve();
      expect(steer).not.toHaveBeenCalled();
      expect(useStore.getState().queues.s1.map((item) => item.text)).toEqual(["and the docs"]);
    } finally {
      steer.mockRestore();
    }
  });

  it.each(["setting", "capability"])("uses the next turn when the %s disallows steering", async (reason) => {
    const steer = vi.spyOn(api, "steerPrompt");
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    const { settings } = useStore.getState();
    try {
      const st = currentTurn(reason !== "capability");
      useStore.setState({ settings: { ...settings, steer_while_working: reason !== "setting" } });
      st.submitPrompt("s1", "follow-up");
      await Promise.resolve();
      expect(steer).not.toHaveBeenCalled();
      event({ type: "turn_ended", session_id: "s1", stop_reason: "end_turn", error: null });
      st.sendQueued("s1");
      expect(prompt).toHaveBeenCalledExactlyOnceWith("s1", "follow-up", []);
    } finally {
      useStore.setState({ settings });
      steer.mockRestore();
      prompt.mockRestore();
    }
  });

  it.each([false, true])("only retries after a turn-end race if steering did not consume the input (%s)", async (delivered) => {
    let acknowledge!: (value: boolean) => void;
    const acknowledgement = new Promise<boolean>((resolve) => {
      acknowledge = resolve;
    });
    const steer = vi.spyOn(api, "steerPrompt").mockReturnValue(acknowledgement);
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    try {
      const st = currentTurn();
      st.submitPrompt("s1", "follow-up");
      await Promise.resolve();
      expect(steer).toHaveBeenCalledExactlyOnceWith("s1", "follow-up", []);
      event({ type: "turn_ended", session_id: "s1", stop_reason: "end_turn", error: null });
      st.sendQueued("s1");
      expect(prompt).not.toHaveBeenCalled();
      acknowledge(delivered);
      await Promise.resolve();
      if (delivered) expect(prompt).not.toHaveBeenCalled();
      else expect(prompt).toHaveBeenCalledExactlyOnceWith("s1", "follow-up", []);
    } finally {
      steer.mockRestore();
      prompt.mockRestore();
    }
  });

  it("keeps a follow-up for review after an unconfirmed delivery", async () => {
    const steer = vi.spyOn(api, "steerPrompt").mockRejectedValue(new Error("Timed out"));
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    try {
      const st = currentTurn();
      st.submitPrompt("s1", "follow-up");
      await vi.waitFor(() => expect(useStore.getState().queues.s1[0]).toMatchObject({ text: "follow-up", deliveryUncertain: true }));
      event({ type: "turn_ended", session_id: "s1", stop_reason: "end_turn", error: null });
      st.sendQueued("s1");
      expect(prompt).not.toHaveBeenCalled();
    } finally {
      steer.mockRestore();
      prompt.mockRestore();
    }
  });

  it("honors an explicit send-now choice when an earlier follow-up comes back to the queue", async () => {
    let acknowledge!: (value: boolean) => void;
    const acknowledgement = new Promise<boolean>((resolve) => {
      acknowledge = resolve;
    });
    const steer = vi.spyOn(api, "steerPrompt").mockReturnValue(acknowledgement);
    const cancel = vi.spyOn(api, "cancel").mockResolvedValue(undefined);
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue(undefined);
    try {
      const st = currentTurn();
      st.submitPrompt("s1", "earlier follow-up");
      await Promise.resolve();
      st.submitPrompt("s1", "send this now");
      await st.sendQueuedNow("s1", useStore.getState().queues.s1[0].key);
      event({ type: "turn_ended", session_id: "s1", stop_reason: "cancelled", error: null });
      st.sendQueued("s1");
      acknowledge(false);
      await Promise.resolve();
      expect(prompt).toHaveBeenCalledExactlyOnceWith("s1", "send this now", []);
      expect(useStore.getState().queues.s1.map((item) => item.text)).toEqual(["earlier follow-up"]);
    } finally {
      steer.mockRestore();
      cancel.mockRestore();
      prompt.mockRestore();
    }
  });
});

describe("side chat", () => {
  it("keeps the conversation when hidden and reopens it", async () => {
    const sideRecord = { ...record, id: "side", side_of: "main", review: false, status: "idle" as const };
    const side = reduceEvent({}, { type: "session_created", session: sideRecord }).side;
    side.transcript = { ...side.transcript, items: [{ kind: "user", text: "question" }] };
    useStore.setState({ sessions: { side }, sideChats: { main: { id: "side", openedAt: 1, error: null } }, queues: {} });
    const open = vi.spyOn(api, "openSideChat");
    const close = vi.spyOn(api, "closeSideChat");
    const info = vi.spyOn(api, "sessionInfo").mockResolvedValue(null);

    await useStore.getState().closeSideChat("main");
    expect(useStore.getState().sessions.side.transcript.items).toHaveLength(1);
    expect(close).not.toHaveBeenCalled();
    await useStore.getState().openSideChat("main");
    expect(useStore.getState().sideChats.main.id).toBe("side");
    expect(useStore.getState().sessions.side.transcript.items).toHaveLength(1);
    expect(open).not.toHaveBeenCalled();

    open.mockRestore();
    close.mockRestore();
    info.mockRestore();
  });
});

describe("saved effort", () => {
  it("keeps a session's choice when another session changes the profile default", async () => {
    const saved = useStore.getState().effort;
    const session = { ...record, status: "idle" as const };
    const other = { ...session, id: "s2" };
    useStore.setState({
      sessions: reduceEvent(reduceEvent({}, { type: "session_created", session }), { type: "session_created", session: other }),
      effort: { profiles: {}, sessions: {} },
    });
    const change = vi.spyOn(api, "setByCategory").mockResolvedValue();
    const reopen = vi.spyOn(api, "reopenSession").mockResolvedValue();
    const sessionInfo = vi.spyOn(api, "sessionInfo").mockResolvedValue({
      ...info(0),
      config: [{ id: "effort", category: "thought_level", name: "Effort", current: "low", choices: [{ value: "high", name: "High" }] }],
    });
    try {
      const store = useStore.getState();
      await store.setCategory("s1", "thought_level", "high");
      await store.setCategory("s2", "thought_level", "low");
      expect(useStore.getState().effort.profiles.mock).toBe("low");
      change.mockClear();
      await store.reopen("s1");
      expect(change).toHaveBeenCalledWith("s1", "thought_level", "high");
    } finally {
      change.mockRestore();
      reopen.mockRestore();
      sessionInfo.mockRestore();
      useStore.setState({ effort: saved });
    }
  });

  it("syncs model and effort from info events onto the session record", () => {
    const initial = reduceEvent({}, { type: "session_created", session: { ...record, status: "idle" } });
    const updated = reduceEvent(initial, {
      type: "info",
      session_id: "s1",
      info: {
        ...info(0),
        config: [
          { id: "model", category: "model", name: "Model", current: "sonnet", choices: [{ value: "sonnet", name: "Sonnet" }] },
          { id: "effort", category: "thought_level", name: "Effort", current: "medium", choices: [{ value: "medium", name: "Medium" }] },
        ],
      },
    });
    expect(updated.s1.record.model).toBe("sonnet");
    expect(updated.s1.record.effort).toBe("medium");
  });

  it("reopens a suspended session before sending to it", async () => {
    const suspended = { ...record, status: "suspended" as const };
    useStore.setState({ sessions: reduceEvent({}, { type: "session_created", session: suspended }) });
    const order: string[] = [];
    const reopen = vi.spyOn(api, "reopenSession").mockImplementation(async () => {
      order.push("reopen");
    });
    const sessionInfo = vi.spyOn(api, "sessionInfo").mockResolvedValue(info(0));
    const prompt = vi.spyOn(api, "prompt").mockImplementation(async () => {
      order.push("prompt");
    });
    try {
      await useStore.getState().sendPrompt("s1", "hello");
      expect(order).toEqual(["reopen", "prompt"]);
    } finally {
      reopen.mockRestore();
      sessionInfo.mockRestore();
      prompt.mockRestore();
    }
  });

  it("persists model and effort while stopped and restores them on reopen", async () => {
    const saved = useStore.getState().effort;
    const closed = { ...record, status: "closed" as const, model: "sonnet", effort: "medium" };
    useStore.setState({
      sessions: reduceEvent({}, { type: "session_created", session: closed }),
      effort: { profiles: {}, sessions: {} },
    });
    const change = vi.spyOn(api, "setByCategory").mockResolvedValue();
    const reopen = vi.spyOn(api, "reopenSession").mockResolvedValue();
    const sessionInfo = vi.spyOn(api, "sessionInfo").mockResolvedValue({
      ...info(0),
      config: [
        {
          id: "model",
          category: "model",
          name: "Model",
          current: "opus",
          choices: [
            { value: "opus", name: "Opus" },
            { value: "haiku", name: "Haiku" },
          ],
        },
        {
          id: "effort",
          category: "thought_level",
          name: "Effort",
          current: "low",
          choices: [
            { value: "low", name: "Low" },
            { value: "medium", name: "Medium" },
          ],
        },
      ],
    });
    try {
      const store = useStore.getState();
      await store.setCategory("s1", "model", "haiku");
      await store.setCategory("s1", "mode", "plan");
      expect(useStore.getState().sessions.s1.record.model).toBe("haiku");
      expect(change).toHaveBeenCalledWith("s1", "model", "haiku");
      expect(change).not.toHaveBeenCalledWith("s1", "mode", "plan");

      change.mockClear();
      await store.reopen("s1");
      expect(change).toHaveBeenCalledWith("s1", "model", "haiku");
      expect(change).toHaveBeenCalledWith("s1", "thought_level", "medium");
    } finally {
      change.mockRestore();
      reopen.mockRestore();
      sessionInfo.mockRestore();
      useStore.setState({ effort: saved });
    }
  });
});

it("opens the new session pane while the agent is still starting", async () => {
  const draftId = "draft:early-start";
  const recordStarting = { ...record, id: "early" };
  const original = useStore.getState();
  useStore.setState({
    panes: [draftId, null],
    drafts: { [draftId]: { profile: "mock", repo: "/repo", chat: false, worktree: false, choices: {}, busy: false, error: null } },
    sessions: {},
    effort: { profiles: {}, sessions: {} },
  });
  let finish!: (record: SessionRecord) => void;
  const start = vi.spyOn(api, "startSession").mockImplementation((_args, created) => {
    created?.(recordStarting);
    return new Promise((resolve) => {
      finish = resolve;
    });
  });
  const prompt = vi.spyOn(api, "prompt").mockResolvedValue();
  try {
    const opening = useStore.getState().startDraft(draftId, "Hello");
    expect(useStore.getState().panes[0]).toBe("early");
    expect(useStore.getState().sessions.early.sendingFirstPrompt).toBe(true);
    // The prompt shows at once, ahead of the log the engine has not written yet
    expect(useStore.getState().sessions.early.startingPrompt).toMatchObject({ kind: "user", text: "Hello" });
    expect(useStore.getState().sessions.early.transcript.items).toEqual([]);
    expect(prompt).not.toHaveBeenCalled();
    finish({ ...recordStarting, status: "idle" });
    await opening;
    expect(prompt).toHaveBeenCalledWith("early", "Hello", []);
    expect(useStore.getState().sessions.early.sendingFirstPrompt).toBe(false);
    expect(useStore.getState().sessions.early.startingPrompt).toBeUndefined();
    expect(useStore.getState().sessions.early.transcript.items).toMatchObject([{ kind: "user", text: "Hello" }]);
  } finally {
    prompt.mockRestore();
    start.mockRestore();
    useStore.setState({ panes: original.panes, drafts: original.drafts, sessions: original.sessions, effort: original.effort });
  }
});

it.each([false, true])("shows a pending prompt while reopening and records it once (failure: %s)", async (failure) => {
  const original = useStore.getState();
  const stopped = { ...record, status: "closed" as const };
  useStore.setState({
    sessions: reduceEvent({}, { type: "session_created", session: stopped }),
    effort: { profiles: {}, sessions: {} },
  });
  let finish!: () => void;
  const reopen = new Promise<void>((resolve, reject) => {
    finish = failure ? () => reject(new Error("Could not start")) : resolve;
  });
  const start = vi.spyOn(api, "reopenSession").mockReturnValue(reopen);
  const prompt = vi.spyOn(api, "prompt").mockResolvedValue();
  try {
    const sending = useStore.getState().sendPrompt(stopped.id, "Continue");
    expect(useStore.getState().sessions[stopped.id]).toMatchObject({
      reopening: true,
      startingPrompt: { kind: "user", text: "Continue" },
      transcript: { items: [] },
    });
    expect(prompt).not.toHaveBeenCalled();
    finish();
    await sending;
    const view = useStore.getState().sessions[stopped.id];
    expect(view.reopening).toBe(false);
    expect(view.startingPrompt).toBeUndefined();
    expect(view.transcript.items.filter((item) => item.kind === "user")).toMatchObject([{ kind: "user", text: "Continue" }]);
    if (failure) {
      expect(prompt).not.toHaveBeenCalled();
      expect(view.lastError).toContain("Could not start");
    } else expect(prompt).toHaveBeenCalledExactlyOnceWith(stopped.id, "Continue", []);
  } finally {
    start.mockRestore();
    prompt.mockRestore();
    useStore.setState(original);
  }
});

it("routes the first draft prompt through the new session, one turn for each selected recipient", async () => {
  const original = useStore.getState();
  const draftId = "draft:handoff";
  const source = { ...record, id: "new-source", status: "idle" as const };
  const target = { ...source, id: "review", title: "Renamed review", repo_path: "/other", status: "closed" as const };
  const second = { ...target, id: "docs", title: "Docs" };
  useStore.setState({
    panes: [draftId],
    drafts: { [draftId]: { profile: "mock", repo: "/repo", chat: false, worktree: false, choices: {}, busy: false, error: null } },
    sessions: { ...reduceEvent({}, { type: "session_created", session: target }), ...reduceEvent({}, { type: "session_created", session: second }) },
    queues: {},
    effort: { profiles: {}, sessions: {} },
  });
  const start = vi.spyOn(api, "startSession").mockResolvedValue(source);
  const prepare = vi.spyOn(api, "prepareSessionMessage").mockImplementation(async (_from, to) => `Mailbox handoff to ${to}`);
  const prompt = vi.spyOn(api, "prompt").mockResolvedValue();
  try {
    const { startDraft } = useStore.getState();
    const file = fromPath("/repo/detail.txt");
    await startDraft(draftId, "@Missing Review this", [], [{ id: "missing", address: "Missing" }]);
    expect(start).not.toHaveBeenCalled();
    await startDraft(
      draftId,
      "@Review @Docs Review this",
      [file],
      [
        { id: target.id, address: "Review" },
        { id: second.id, address: "Docs" },
      ],
    );
    expect(start.mock.calls[0]?.[0].title).toBe("Review this");
    expect(prepare.mock.calls.map(([, to, text]) => [to, text])).toEqual([
      [target.id, "Review this"],
      [second.id, "Review this"],
    ]);
    // The first goes out at once; the other waits for its own turn
    expect(prompt).toHaveBeenCalledExactlyOnceWith(source.id, `Mailbox handoff to ${target.id}`, [file.wire]);
    expect(useStore.getState().queues[source.id]).toMatchObject([{ text: `Mailbox handoff to ${second.id}`, ownTurn: true }]);
    expect(useStore.getState().panes[0]).toBe(source.id);
  } finally {
    start.mockRestore();
    prepare.mockRestore();
    prompt.mockRestore();
    useStore.setState(original);
  }
});

it.each([
  { chosen: undefined, accepts: true },
  { chosen: "gemini-4-neon", accepts: false },
])("honors the model shown on a new Antigravity draft ($chosen, accepts: $accepts)", async ({ chosen, accepts }) => {
  const draftId = "draft:antigravity";
  const profile = "antigravity-acp";
  const started = { ...record, id: "agy", agent: profile, profile, status: "idle" as const };
  const neon = "gemini-4-neon";
  const flash = "gemini-3.8-flash";
  const modelInfo = (current: string): SessionInfo => ({
    ...info(0),
    config: [
      {
        id: "model",
        category: "model",
        name: "Model",
        current,
        choices: [
          { value: neon, name: "Gemini 4 Neon" },
          { value: flash, name: "Gemini 3.8 Flash" },
        ],
      },
    ],
  });
  const original = useStore.getState();
  useStore.setState({
    layout: preset(1),
    panes: [draftId],
    paneTabs: {},
    focusedPane: 0,
    drafts: { [draftId]: { profile, repo: "/repo", chat: false, worktree: false, choices: chosen ? { model: chosen } : {}, busy: false, error: null } },
    sessions: {},
    queues: {},
    infoCache: { [profile]: modelInfo(chosen ? flash : neon) },
    effort: { profiles: {}, sessions: {} },
  });
  let current = flash;
  vi.spyOn(api, "startSession").mockImplementation(async () => {
    // The agent's startup event can update the cache before the start command returns.
    useStore.setState({ infoCache: { [profile]: modelInfo(flash) } });
    return started;
  });
  vi.spyOn(api, "sessionInfo").mockImplementation(async () => modelInfo(current));
  const change = vi.spyOn(api, "setByCategory").mockImplementation(async (_id, _category, value) => {
    if (accepts) current = value;
  });
  const prompt = vi.spyOn(api, "prompt").mockResolvedValue();
  try {
    await useStore.getState().startDraft(draftId, "Hello");
    expect(change).toHaveBeenCalledWith("agy", "model", neon);
    const state = useStore.getState();
    expect(state.panes[0]).toBe("agy");
    if (accepts) {
      expect(prompt).toHaveBeenCalledWith("agy", "Hello", []);
      expect(change.mock.invocationCallOrder[0]).toBeLessThan(prompt.mock.invocationCallOrder[0]);
    } else {
      expect(prompt).not.toHaveBeenCalled();
      expect(state.queues.agy[0].text).toBe("Hello");
      expect(state.sessions.agy.transcript.items).toContainEqual(
        expect.objectContaining({ kind: "notice", level: "warning", text: expect.stringContaining("Gemini 4 Neon") }),
      );
    }
  } finally {
    vi.restoreAllMocks();
    useStore.setState(original);
  }
});

it.each([
  { explicit: false, accepts: true },
  { explicit: true, accepts: true },
  { explicit: true, accepts: false },
])("preserves Antigravity's draft permission mode (explicit: $explicit, accepts: $accepts)", async ({ explicit, accepts }) => {
  const draftId = "draft:antigravity-mode";
  const profile = "antigravity-acp";
  const started = { ...record, id: "agy-mode", agent: profile, profile, status: "idle" as const };
  const modeInfo = (mode: string): SessionInfo => ({
    ...info(0),
    current_mode: mode,
    config: [
      {
        id: "mode",
        category: "mode",
        name: "Mode",
        current: mode,
        choices: [
          { value: "default", name: "Default" },
          { value: "yolo", name: "YOLO" },
        ],
      },
      { id: "model", category: "model", name: "Model", current: "initial", choices: [{ value: "initial", name: "Initial" }] },
    ],
  });
  const original = useStore.getState();
  useStore.setState({
    layout: preset(1),
    panes: [draftId],
    paneTabs: {},
    focusedPane: 0,
    drafts: {
      [draftId]: {
        profile,
        repo: "/repo",
        chat: false,
        worktree: false,
        choices: explicit ? { mode: "yolo", model: "chosen" } : {},
        busy: false,
        error: null,
      },
    },
    sessions: {},
    queues: {},
    infoCache: { [profile]: modeInfo(explicit ? "default" : "yolo") },
    effort: { profiles: {}, sessions: {} },
  });
  let currentMode = "default";
  let currentModel = "initial";
  vi.spyOn(api, "startSession").mockImplementation(async () => {
    useStore.setState({ infoCache: { [profile]: modeInfo("default") } });
    return started;
  });
  vi.spyOn(api, "sessionInfo").mockImplementation(async () => {
    const session = modeInfo(currentMode);
    session.config[1].current = currentModel;
    return session;
  });
  const change = vi.spyOn(api, "setByCategory").mockImplementation(async (_id, category, value) => {
    if (category === "model") {
      currentModel = value;
      currentMode = "default";
    } else if (accepts) {
      currentMode = value;
    }
  });
  const prompt = vi.spyOn(api, "prompt").mockResolvedValue();
  try {
    await useStore.getState().startDraft(draftId, "Hello");
    expect(change.mock.calls).toEqual(
      explicit
        ? [
            [started.id, "model", "chosen"],
            [started.id, "mode", "yolo"],
          ]
        : [[started.id, "mode", "yolo"]],
    );
    if (accepts) {
      expect(prompt).toHaveBeenCalledWith(started.id, "Hello", []);
      expect(change.mock.invocationCallOrder.at(-1)).toBeLessThan(prompt.mock.invocationCallOrder[0]);
    } else {
      const state = useStore.getState();
      expect(prompt).not.toHaveBeenCalled();
      expect(state.queues[started.id][0].text).toBe("Hello");
      expect(state.sessions[started.id].transcript.items).toContainEqual(
        expect.objectContaining({ kind: "notice", level: "warning", text: expect.stringContaining("YOLO") }),
      );
    }
  } finally {
    vi.restoreAllMocks();
    useStore.setState(original);
  }
});

describe("rerunSession", () => {
  const source: SessionRecord = { ...record, id: "src", title: "Add a flag", repo_path: "/repo", worktree_path: "/wt/src", status: "idle", run_group: null };

  const setup = (over: Partial<SessionRecord> = {}, items: SessionView["transcript"]["items"] = [{ kind: "user", text: "add a flag" }]) => {
    const original = useStore.getState();
    const view = { ...original.sessions.s1, record: { ...source, ...over }, transcript: { inTurn: false, items }, historyLoaded: true } as SessionView;
    useStore.setState({ sessions: { src: view }, panes: ["src", null], effort: { profiles: {}, sessions: {} } });
    return () => useStore.setState({ panes: original.panes, sessions: original.sessions, effort: original.effort, layout: original.layout });
  };

  it("runs the first instruction again in a new worktree, in a run group with the original", async () => {
    const restore = setup();
    const groups: [string, string | null][] = [];
    vi.spyOn(api, "setRunGroup").mockImplementation(async (id, group) => {
      groups.push([id, group]);
      return { ...source, id, run_group: group };
    });
    const start = vi.spyOn(api, "startSession").mockResolvedValue({ ...source, id: "again", profile: "codex", status: "idle", worktree_path: "/wt/again" });
    vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue();
    try {
      await useStore.getState().rerunSession("src", "codex");
      // From the branch the original started from, with a branch named after the instruction
      expect(start).toHaveBeenCalledWith({
        profile: "codex",
        repo: "/repo",
        title: "Add a flag",
        worktree: true,
        branch: { base: undefined, hint: "add a flag" },
      });
      expect(prompt).toHaveBeenCalledWith("again", "add a flag", []);
      // Both are in the same group, which is what the comparison pane lists
      expect(groups.map(([id]) => id)).toEqual(["src", "again"]);
      expect(groups[0][1]).toBe(groups[1][1]);
      expect(groups[0][1]).toBeTruthy();
      expect(useStore.getState().sessions.src.record.run_group).toBe(groups[0][1]);
      expect(useStore.getState().panes.some((p) => p === `compare:${groups[0][1]}`)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      restore();
    }
  });

  it("joins the run group the session already has", async () => {
    const restore = setup({ run_group: "g" });
    const groups: (string | null)[] = [];
    vi.spyOn(api, "setRunGroup").mockImplementation(async (id, group) => {
      groups.push(group);
      return { ...source, id, run_group: group };
    });
    vi.spyOn(api, "startSession").mockResolvedValue({ ...source, id: "again", status: "idle" });
    vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    vi.spyOn(api, "prompt").mockResolvedValue();
    try {
      await useStore.getState().rerunSession("src", "codex");
      expect(groups).toEqual(["g"]);
    } finally {
      vi.restoreAllMocks();
      restore();
    }
  });

  it("refuses a session without a worktree or a first instruction, starting nothing", async () => {
    const start = vi.spyOn(api, "startSession").mockResolvedValue(source);
    try {
      let restore = setup({ worktree_path: null });
      await expect(useStore.getState().rerunSession("src", "codex")).rejects.toThrow();
      restore();
      restore = setup({}, []);
      await expect(useStore.getState().rerunSession("src", "codex")).rejects.toThrow();
      restore();
      expect(start).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("modeIds", () => {
  it("reads the mode option, else the legacy mode list", () => {
    const choice = (value: string) => ({ value, name: value, description: null });
    const withOption = { config: [{ category: "mode", choices: [choice("plan")] }], modes: [choice("old")] };
    const legacy = { config: [], modes: [choice("default"), choice("plan")] };
    expect(modeIds(withOption as never)).toEqual(["plan"]);
    expect(modeIds(legacy as never)).toEqual(["default", "plan"]);
    expect(modeIds(null)).toEqual([]);
  });
});

describe("closing a pane", () => {
  const view = (id: string): SessionView => ({ ...(reduceEvent({}, { type: "session_created", session: { ...record, id } })[id] as SessionView) });
  const setup = (focused: number) => {
    useStore.setState({
      layout: preset(4),
      panes: ["a", "b", "c", "d"],
      focusedPane: focused,
      paneCount: 4,
      composerInsert: null,
      sessions: { a: view("a"), b: view("b"), c: view("c"), d: view("d") },
      sideChats: {},
      drafts: {},
      previews: {},
    });
  };

  it("moves the focus to the pane before it, and asks for the cursor there", () => {
    setup(2);
    useStore.getState().closePane(2);
    const s = useStore.getState();
    expect(s.panes[s.focusedPane]).toBe("b");
    expect(s.composerInsert).toMatchObject({ scope: "b", text: "" });
  });

  it("falls to the pane after it when it was the first", () => {
    setup(0);
    useStore.getState().removePane(0);
    const s = useStore.getState();
    expect(s.panes[s.focusedPane]).toBe("b");
  });

  it("keeps the focus when another pane closes", () => {
    setup(3);
    useStore.getState().closePane(1);
    const s = useStore.getState();
    expect(s.panes[s.focusedPane]).toBe("d");
    expect(s.composerInsert).toBeNull();
  });
});

describe("pane tabs", () => {
  it("reuses a background tab, moves and reorders individual tabs, and removes a group only when it empties", async () => {
    const original = useStore.getState();
    useStore.setState({ layout: preset(2), panes: ["a", "d"], paneTabs: {}, focusedPane: 0, paneCount: 2, sessions: {}, unread: {} });
    try {
      await useStore.getState().openInPane("b");
      await useStore.getState().openInPane("c");
      const tabs = (slot: number) => tabsAt(useStore.getState(), slot);
      expect(tabs(0)).toEqual(["a", "b", "c"]);

      await useStore.getState().openInPane("a");
      expect(useStore.getState().panes[0]).toBe("a");
      useStore.getState().dropTab("a", 0, 3);
      expect(tabs(0)).toEqual(["b", "c", "a"]);

      useStore.getState().dropTab("b", 1);
      expect(tabs(0)).toEqual(["c", "a"]);
      expect(tabs(1)).toEqual(["d", "b"]);
      expect(useStore.getState().panes.slice(0, 2)).toEqual(["a", "b"]);
      useStore.getState().closeTab(1, "d");
      expect(useStore.getState().focusedPane).toBe(1);

      useStore.getState().dropTab("b", 0, 0);
      expect(tabs(0)).toEqual(["b", "c", "a"]);
      expect(leaves(useStore.getState().layout)).toEqual([0]);
      useStore.getState().dropTab("c", 0, "bottom");
      expect(leaves(useStore.getState().layout)).toEqual([0, 1]);
      expect(tabs(0)).toEqual(["b", "a"]);
      expect(tabs(1)).toEqual(["c"]);
    } finally {
      useStore.setState(original);
    }
  });

  it("selects the adjacent tab without shifting focus to another pane", () => {
    const original = useStore.getState();
    useStore.setState({ layout: preset(2), panes: ["b", "d"], paneTabs: { 0: ["a", "b", "c"] }, focusedPane: 0, paneCount: 2, sessions: {} });
    try {
      useStore.getState().closeTab(0, "b");
      expect(useStore.getState().panes[0]).toBe("a");
      expect(useStore.getState().focusedPane).toBe(0);
      useStore.getState().closeTab(0, "a");
      expect(useStore.getState().panes[0]).toBe("c");
      expect(useStore.getState().focusedPane).toBe(0);
    } finally {
      useStore.setState(original);
    }
  });

  it("closes tabs as a group and keeps the other pane and its tabs", () => {
    const original = useStore.getState();
    useStore.setState({ layout: preset(2), panes: ["b", "d"], paneTabs: { 0: ["a", "b", "c"], 1: ["d", "e"] }, focusedPane: 0, paneCount: 2, sessions: {} });
    try {
      useStore.getState().closeTabs(0, ["a", "b", "d"]);
      expect(tabsAt(useStore.getState(), 0)).toEqual(["c"]);
      expect(tabsAt(useStore.getState(), 1)).toEqual(["d", "e"]);
      useStore.getState().closeTabs(0, ["c"]);
      expect(leaves(useStore.getState().layout)).toEqual([1]);
      expect(useStore.getState().focusedPane).toBe(1);
      useStore.getState().closeTabs(1, ["d", "e"]);
      expect(leaves(useStore.getState().layout)).toEqual([1]);
      expect(tabsAt(useStore.getState(), 1)).toEqual([]);
    } finally {
      useStore.setState(original);
    }
  });
});

describe("a new session", () => {
  it("is brought forward, not opened again, when one is already open", () => {
    useStore.setState({ layout: preset(2), panes: [null, null, null, null], focusedPane: 0, drafts: {}, composerInsert: null, previews: {} });
    useStore.getState().newDraft();
    const first = Object.keys(useStore.getState().drafts);
    expect(first).toHaveLength(1);
    useStore.setState({ panes: [first[0], "git:x", null, null], focusedPane: 1 });
    useStore.getState().newDraft();
    expect(Object.keys(useStore.getState().drafts)).toEqual(first);
    const s = useStore.getState();
    expect(s.panes[s.focusedPane]).toBe(first[0]);
    // An empty pane was split off to be filled, so it gets one of its own
    useStore.setState({ panes: [first[0], null, null, null], focusedPane: 1 });
    useStore.getState().newDraft();
    expect(Object.keys(useStore.getState().drafts)).toHaveLength(2);
    expect(useStore.getState().panes[0]).toBe(first[0]);
  });
});

describe("starting a parallel comparison", () => {
  it("applies each profile's own model and effort to its own session", async () => {
    const original = useStore.getState();
    const draftId = "draft:parallel";
    useStore.setState({
      panes: [draftId, null],
      drafts: {
        [draftId]: {
          profile: "claude",
          repo: "/repo",
          chat: false,
          worktree: true,
          choices: {},
          compare: ["claude", "codex"],
          compareChoices: { claude: { model: "opus" }, codex: { model: "gpt-x", thought_level: "high" } },
          busy: false,
          error: null,
        },
      },
      sessions: {},
      effort: { profiles: {}, sessions: {} },
    });
    vi.spyOn(api, "startSession").mockImplementation(async ({ profile }) => ({
      ...record,
      id: `s-${profile}`,
      profile,
      agent: profile,
      status: "idle",
      worktree_path: `/wt/${profile}`,
    }));
    vi.spyOn(api, "setRunGroup").mockImplementation(async (id) => ({ ...record, id, profile: id.slice(2), agent: id.slice(2), status: "idle" }));
    vi.spyOn(api, "sessionInfo").mockImplementation(async () => ({
      ...info(0),
      config: [
        {
          id: "model",
          category: "model",
          name: "Model",
          current: "default",
          choices: [
            { value: "opus", name: "Opus" },
            { value: "gpt-x", name: "GPT X" },
          ],
        },
        {
          id: "effort",
          category: "thought_level",
          name: "Effort",
          current: "low",
          choices: [
            { value: "high", name: "High" },
            { value: "low", name: "Low" },
          ],
        },
      ],
    }));
    const change = vi.spyOn(api, "setByCategory").mockResolvedValue();
    vi.spyOn(api, "prompt").mockResolvedValue();
    try {
      await useStore.getState().startCompare(draftId, "do it");
      const calls = change.mock.calls.map((c) => c.join(":"));
      expect(calls).toContain("s-claude:model:opus");
      expect(calls).toContain("s-codex:model:gpt-x");
      expect(calls).toContain("s-codex:thought_level:high");
      // The first profile's choice is not copied to the others
      expect(calls).not.toContain("s-codex:model:opus");
      expect(calls).not.toContain("s-claude:thought_level:high");
      // Both sessions are open in panes (the draft is gone)
      const shown = useStore.getState().panes;
      expect(shown).toContain("s-claude");
      expect(shown).toContain("s-codex");
      expect(shown).not.toContain(draftId);
    } finally {
      vi.restoreAllMocks();
      useStore.setState({ panes: original.panes, drafts: original.drafts, sessions: original.sessions, effort: original.effort, layout: original.layout });
    }
  });
});

describe("dedicated artifact panes", () => {
  it("opens separately from browser previews, focuses existing panes, and cleans up on close", () => {
    useStore.setState({
      layout: preset(2),
      panes: [null, null, null, null],
      focusedPane: 0,
      drafts: {},
      previews: {},
      artifacts: {},
    });

    const library = "http://127.0.0.1:4800/";
    const item = "http://127.0.0.1:4800/a/art_0123456789abc";

    useStore.getState().openArtifact(library, "app:artifacts");
    let st = useStore.getState();
    expect(st.panes[0]).toBe(ARTIFACT_LIBRARY_PANE);
    expect(Object.keys(st.previews)).toHaveLength(0);
    expect(st.artifacts[ARTIFACT_LIBRARY_PANE]).toMatchObject({ url: library, libraryUrl: library, fromLibrary: true });

    // Opening a specific artifact adds a tab keyed by artifact id to the focused pane
    useStore.getState().openArtifact(item, "artifact:link");
    st = useStore.getState();
    expect(st.panes[0]).toBe("artifact:art_0123456789abc");
    expect(st.paneTabs[0]).toEqual([ARTIFACT_LIBRARY_PANE, "artifact:art_0123456789abc"]);
    expect(st.focusedPane).toBe(0);
    expect(st.artifacts["artifact:art_0123456789abc"]).toMatchObject({ url: item, libraryUrl: library, fromLibrary: false });

    // Re-opening the library selects the existing library tab rather than opening a duplicate
    useStore.getState().openArtifact(library, "app:artifacts");
    st = useStore.getState();
    expect(st.panes[0]).toBe(ARTIFACT_LIBRARY_PANE);
    expect(st.paneTabs[0]).toHaveLength(2);
    expect(Object.keys(st.artifacts)).toHaveLength(2);

    // Closing the tab cleans up the artifact state
    useStore.getState().closeTab(0, "artifact:art_0123456789abc");
    st = useStore.getState();
    expect(st.artifacts["artifact:art_0123456789abc"]).toBeUndefined();

    // Transient artifact panes are not restored across launches
    const restored = restoreLayout({ layout: preset(2), panes: [ARTIFACT_LIBRARY_PANE, "s1"], focusedPane: 0 }, (id) => id === "s1");
    expect(restored?.panes[0]).toBeNull();
    expect(restored?.panes[1]).toBe("s1");
  });

  it("handles artifact bridge events for host.open, turn_started, enqueue_prompt, and prefilled drafts", () => {
    const base = reduceEvent({}, { type: "session_created", session: { ...record, id: "s-art" } })["s-art"];
    useStore.setState({
      layout: preset(2),
      panes: [null, null, null, null],
      focusedPane: 0,
      drafts: {},
      previews: {},
      artifacts: {},
      queues: {},
      composerInsert: null,
      sessions: { "s-art": { ...base, historyLoaded: true } },
    });

    const url = "http://127.0.0.1:4800/a/art_0123456789abc";
    useStore.getState().applyArtifactEvent({ kind: "open_artifact", url });
    expect(useStore.getState().panes[0]).toBe("artifact:art_0123456789abc");

    useStore.getState().applyArtifactEvent({ kind: "turn_started", session: "s-art", text: "Refine slide 2" });
    const started = useStore.getState().sessions["s-art"];
    expect(started.transcript.inTurn).toBe(true);
    expect(started.transcript.items.at(-1)).toMatchObject({ kind: "user", text: "Refine slide 2" });

    // While inTurn, enqueue_prompt appends to the session queue without sending immediately
    useStore.getState().applyArtifactEvent({ kind: "enqueue_prompt", session: "s-art", text: "Add speaker notes" });
    expect(useStore.getState().queues["s-art"]).toHaveLength(1);
    expect(useStore.getState().queues["s-art"][0].text).toBe("Add speaker notes");

    // newDraft with an initial prompt inserts it into the draft composer
    useStore.getState().newDraft("Work on open-artifact://artifact/art_0123456789abc");
    const draftId = Object.keys(useStore.getState().drafts)[0];
    expect(draftId).toBeTruthy();
    expect(useStore.getState().composerInsert).toMatchObject({
      scope: draftId,
      text: "Work on open-artifact://artifact/art_0123456789abc",
    });
  });
});

describe("approval modes", () => {
  it("switches approval mode and reverts if the backend rejects", async () => {
    const setSpy = vi.spyOn(api, "setApprovalMode").mockResolvedValueOnce();
    const getSpy = vi.spyOn(api, "getApprovalMode").mockResolvedValue("ask");
    try {
      await useStore.getState().setApprovalMode("chat-1", "auto");
      expect(setSpy).toHaveBeenCalledWith("chat-1", "auto");
      expect(useStore.getState().approvalModes["chat-1"]).toBe("auto");

      setSpy.mockRejectedValueOnce(new Error("boom"));
      await useStore.getState().setApprovalMode("chat-1", "auto");
      expect(getSpy).toHaveBeenCalledWith("chat-1");
      expect(useStore.getState().approvalModes["chat-1"]).toBe("ask");
    } finally {
      setSpy.mockRestore();
      getSpy.mockRestore();
      useStore.setState({ approvalModes: {} });
    }
  });

  it("applies approvalMode without sending raw ACP mode when starting a conversation draft", async () => {
    const draftId = "draft:chat-mode";
    const chatRec = { ...record, id: "chat-2", chat: true, status: "idle" as const };
    const original = useStore.getState();
    useStore.setState({
      panes: [draftId, null],
      drafts: {
        [draftId]: { profile: "mock", repo: "", chat: true, approvalMode: "auto", worktree: false, choices: { mode: "plan" }, busy: false, error: null },
      },
      sessions: {},
      approvalModes: {},
      effort: { profiles: {}, sessions: {} },
    });
    const start = vi.spyOn(api, "startChat").mockResolvedValue(chatRec);
    const sessionInfo = vi.spyOn(api, "sessionInfo").mockResolvedValue({
      ...info(0),
      config: [
        {
          id: "mode",
          category: "mode",
          name: "Mode",
          current: "default",
          choices: [
            { value: "default", name: "Default" },
            { value: "plan", name: "Plan" },
          ],
        },
      ],
    });
    const setCat = vi.spyOn(api, "setByCategory").mockResolvedValue();
    const setApproval = vi.spyOn(api, "setApprovalMode").mockResolvedValue();
    const prompt = vi.spyOn(api, "prompt").mockResolvedValue();
    try {
      await useStore.getState().startDraft(draftId, "Let's plan");
      expect(setCat).not.toHaveBeenCalled();
      expect(setApproval).toHaveBeenCalledWith("chat-2", "auto");
      expect(useStore.getState().approvalModes["chat-2"]).toBe("auto");
    } finally {
      start.mockRestore();
      sessionInfo.mockRestore();
      setCat.mockRestore();
      setApproval.mockRestore();
      prompt.mockRestore();
      useStore.setState({
        panes: original.panes,
        drafts: original.drafts,
        sessions: original.sessions,
        approvalModes: original.approvalModes,
        effort: original.effort,
      });
    }
  });
});

describe("shells", () => {
  it("opens each shell as a tab of the focused pane, numbered per session", () => {
    useStore.setState({ layout: preset(2), panes: [null, null, null, null], paneTabs: {}, focusedPane: 1 });
    useStore.getState().openTerminal("s1");
    useStore.getState().openTerminal("s1");
    useStore.getState().openTerminal("s2");
    let st = useStore.getState();
    expect(st.paneTabs[1]).toEqual(["terminal:s1#1", "terminal:s1#2", "terminal:s2#1"]);
    expect(st.panes[0]).toBeNull();
    // A closed number is used again
    useStore.getState().closeTab(1, "terminal:s1#1");
    useStore.getState().openTerminal("s1");
    st = useStore.getState();
    expect(tabsAt(st, 1)).toContain("terminal:s1#1");
  });
});

describe("session side panels", () => {
  it("opens subagents and touched files inside the session side panel", async () => {
    const original = useStore.getState();
    useStore.setState({
      layout: preset(1),
      panes: ["s1"],
      paneTabs: {},
      focusedPane: 0,
      paneCount: 1,
      sessions: { s1: { ...reduceEvent({}, { type: "session_created", session: { ...record, id: "s1" } }).s1, historyLoaded: true } },
      sidePanels: {},
      sideChats: {},
      subagents: {},
      subagentsByParent: {},
    });
    try {
      // openSubagent canonicalizes :generation:<N> and opens inside the parent's right side panel without splitting
      useStore.getState().openSubagent("s1", "child-1:generation:2");
      let st = useStore.getState();
      expect(st.paneCount).toBe(1);
      expect(st.sidePanels.s1).toEqual({ tab: "subagent", subagentId: "child-1" });

      // Switching to touched files updates the same right side panel
      useStore.getState().openFiles("s1");
      st = useStore.getState();
      expect(st.paneCount).toBe(1);
      expect(st.sidePanels.s1).toEqual({ tab: "files" });

      // A tab left from an earlier version's pop-out goes when the subagent is opened from its card
      await useStore.getState().openInPane("subagent:s1:child-1", undefined, "s1:subagent");
      expect(openTabs(useStore.getState())).toContain("subagent:s1:child-1");
      useStore.getState().openSubagent("s1", "child-1:generation:3");
      st = useStore.getState();
      expect(st.sidePanels.s1).toEqual({ tab: "subagent", subagentId: "child-1" });
      expect(openTabs(st)).not.toContain("subagent:s1:child-1");
    } finally {
      useStore.setState(original);
    }
  });

  it("keeps sideChat alive across tab switches and cleans up sidePanels when the session tab closes", async () => {
    const original = useStore.getState();
    const sideRec = { ...record, id: "side-1", side_of: "s1", status: "idle" as const };
    const openSpy = vi.spyOn(api, "openSideChat").mockResolvedValue(sideRec);
    const historySpy = vi.spyOn(api, "sessionHistory").mockResolvedValue({ events: [], upto: 0, next: null });
    const infoSpy = vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    useStore.setState({
      layout: preset(1),
      panes: ["s1"],
      paneTabs: {},
      focusedPane: 0,
      paneCount: 1,
      sessions: { s1: { ...reduceEvent({}, { type: "session_created", session: { ...record, id: "s1" } }).s1, historyLoaded: true } },
      sidePanels: {},
      sideChats: {},
    });
    try {
      useStore.getState().openSidePanel("s1", { tab: "sideChat" });
      await vi.waitFor(() => expect(useStore.getState().sideChats.s1?.id).toBe("side-1"));
      expect(useStore.getState().sidePanels.s1).toEqual({ tab: "sideChat" });

      // Switching to another tab keeps the sideChat session alive
      useStore.getState().openSidePanel("s1", { tab: "files" });
      expect(useStore.getState().sidePanels.s1).toEqual({ tab: "files" });
      expect(useStore.getState().sideChats.s1?.id).toBe("side-1");

      // Closing the session tab cleans up both sidePanels and sideChats
      useStore.getState().closeTab(0, "s1");
      await vi.waitFor(() => expect(useStore.getState().sideChats.s1).toBeUndefined());
      expect(useStore.getState().sidePanels.s1).toBeUndefined();
    } finally {
      openSpy.mockRestore();
      historySpy.mockRestore();
      infoSpy.mockRestore();
      useStore.setState(original);
    }
  });

  it("keeps files, subagents, plan, and shells inside sidePanels", () => {
    const original = useStore.getState();
    useStore.setState({
      layout: preset(2),
      panes: ["s1", "files:s1"],
      paneTabs: {},
      focusedPane: 0,
      paneCount: 2,
      sessions: { s1: { ...reduceEvent({}, { type: "session_created", session: { ...record, id: "s1" } }).s1, historyLoaded: true } },
      sidePanels: {},
    });
    try {
      // Even if a standalone files pane happens to exist, they open inside the session side panel
      useStore.getState().openFiles("s1");
      expect(useStore.getState().sidePanels.s1).toEqual({ tab: "files" });

      useStore.getState().openSubagent("s1", "child-sub:generation:4");
      expect(useStore.getState().sidePanels.s1).toEqual({ tab: "subagent", subagentId: "child-sub" });

      useStore.getState().openSidePanel("s1", { tab: "plan" });
      expect(useStore.getState().sidePanels.s1).toEqual({ tab: "plan" });

      useStore.getState().openSidePanel("s1", { tab: "shells" });
      expect(useStore.getState().sidePanels.s1).toEqual({ tab: "shells" });
    } finally {
      useStore.setState(original);
    }
  });

  it("evicts oldest closed inactive transcripts beyond the limit while keeping open and active sessions", () => {
    const original = useStore.getState();
    const makeLoaded = (id: string, status: SessionRecord["status"] = "closed"): SessionView => ({
      ...reduceEvent({}, { type: "session_created", session: { ...record, id, status } })[id],
      historyLoaded: true,
      transcript: { items: [{ kind: "agent", text: `hello ${id}` }], backgroundTasks: [], inTurn: false, toolsVersion: 0 },
    });
    const sessions: Record<string, SessionView> = {
      open: makeLoaded("open"),
      working: makeLoaded("working", "working"),
      old1: makeLoaded("old1"),
      old2: makeLoaded("old2"),
      recent: makeLoaded("recent"),
    };
    useStore.setState({
      layout: preset(1),
      panes: ["open"],
      paneTabs: {},
      focusedPane: 0,
      paneCount: 1,
      sessions,
      sideChats: {},
      sidePanels: {},
      queues: {},
      find: null,
    });
    try {
      evictInactiveTranscripts(1);
      const st = useStore.getState();
      // Open tab and active working session are never evicted
      expect(st.sessions.open.historyLoaded).toBe(true);
      expect(st.sessions.open.transcript.items).toHaveLength(1);
      expect(st.sessions.working.historyLoaded).toBe(true);
      expect(st.sessions.working.transcript.items).toHaveLength(1);
      // Only 1 of the 3 closed inactive sessions remains loaded
      const loadedInactive = ["old1", "old2", "recent"].filter((id) => st.sessions[id].historyLoaded);
      expect(loadedInactive).toHaveLength(1);
      for (const id of ["old1", "old2", "recent"]) {
        if (!st.sessions[id].historyLoaded) expect(st.sessions[id].transcript.items).toHaveLength(0);
      }
    } finally {
      useStore.setState(original);
    }
  });

  it("evicts off-screen sessions even when their side panel preference is still recorded", () => {
    const original = useStore.getState();
    const makeLoaded = (id: string): SessionView => ({
      ...reduceEvent({}, { type: "session_created", session: { ...record, id, status: "closed" } })[id],
      historyLoaded: true,
      transcript: { items: [{ kind: "agent", text: `hello ${id}` }], backgroundTasks: [], inTurn: false, toolsVersion: 0 },
    });
    const sessions: Record<string, SessionView> = {};
    const sidePanels: Record<string, { tab: "files" }> = {};
    for (let i = 0; i < 8; i++) {
      const id = `sp${i}`;
      sessions[id] = makeLoaded(id);
      sidePanels[id] = { tab: "files" };
    }
    useStore.setState({
      layout: preset(1),
      panes: ["sp0"],
      paneTabs: {},
      focusedPane: 0,
      paneCount: 1,
      sessions,
      sideChats: {},
      sidePanels,
      queues: {},
      find: null,
    });
    try {
      evictInactiveTranscripts(2);
      const st = useStore.getState();
      // Open tab plus at most 2 inactive sessions stay loaded; the rest are evicted while preserving sidePanels
      expect(st.sessions.sp0.historyLoaded).toBe(true);
      const loadedCount = Object.values(st.sessions).filter((s) => s.historyLoaded).length;
      expect(loadedCount).toBe(3);
      expect(st.sidePanels.sp7).toEqual({ tab: "files" });
    } finally {
      useStore.setState(original);
    }
  });

  it("drops the finished workflow records of evicted sessions and keeps those still running", () => {
    const original = useStore.getState();
    const makeLoaded = (id: string): SessionView => ({
      ...reduceEvent({}, { type: "session_created", session: { ...record, id, status: "closed" } })[id],
      historyLoaded: true,
      transcript: { items: [{ kind: "agent", text: `hello ${id}` }], backgroundTasks: [], inTurn: false, toolsVersion: 0 },
    });
    const wf = (id: string, session_id: string, status: string) => ({ id, session_id, status }) as unknown as WorkflowRecord;
    useStore.setState({
      layout: preset(1),
      panes: [null],
      paneTabs: {},
      focusedPane: 0,
      paneCount: 1,
      sessions: { a: makeLoaded("a") },
      sideChats: {},
      sidePanels: {},
      queues: {},
      find: null,
      workflows: { w1: wf("w1", "a", "done"), w2: wf("w2", "a", "running") },
      workflowsBySession: { a: ["w1", "w2"] },
    });
    try {
      evictInactiveTranscripts(0);
      const st = useStore.getState();
      expect(st.sessions.a.historyLoaded).toBe(false);
      expect(Object.keys(st.workflows)).toEqual(["w2"]);
      expect(st.workflowsBySession.a).toEqual(["w2"]);
    } finally {
      useStore.setState(original);
    }
  });

  it("keeps finished workflow records pinned while an Ultra Workflow tab is open", () => {
    const original = useStore.getState();
    const makeLoaded = (id: string): SessionView => ({
      ...reduceEvent({}, { type: "session_created", session: { ...record, id, status: "closed" } })[id],
      historyLoaded: true,
      transcript: { items: [{ kind: "agent", text: `hello ${id}` }], backgroundTasks: [], inTurn: false, toolsVersion: 0 },
    });
    const wf = (id: string, session_id: string, status: string) => ({ id, session_id, status }) as unknown as WorkflowRecord;
    useStore.setState({
      layout: preset(1),
      panes: ["ultra:a:w1"],
      paneTabs: { 0: ["ultra:a:w1"] },
      focusedPane: 0,
      paneCount: 1,
      sessions: { a: makeLoaded("a") },
      sideChats: {},
      sidePanels: {},
      queues: {},
      find: null,
      workflows: { w1: wf("w1", "a", "done") },
      workflowsBySession: { a: ["w1"] },
    });
    try {
      evictInactiveTranscripts(0);
      const st = useStore.getState();
      expect(st.sessions.a.historyLoaded).toBe(true);
      expect(Object.keys(st.workflows)).toEqual(["w1"]);
    } finally {
      useStore.setState(original);
    }
  });

  it("releases transcripts on trash and cleans up auxiliary maps on delete", async () => {
    const original = useStore.getState();
    const s1View: SessionView = {
      ...reduceEvent({}, { type: "session_created", session: { ...record, id: "s1", status: "closed" } }).s1,
      historyLoaded: true,
      transcript: { items: [{ kind: "agent", text: "cached" }], backgroundTasks: [], inTurn: false, toolsVersion: 0 },
    };
    const trashSpy = vi.spyOn(api, "trashSession").mockResolvedValue({ ...s1View.record, trashed_at: 999 });
    const delSpy = vi.spyOn(api, "deleteSession").mockResolvedValue(null);
    useStore.setState({
      layout: preset(1),
      panes: [null],
      paneTabs: {},
      sessions: { s1: s1View },
      queues: { s1: [{ key: "q1", text: "queued", attachments: [] }] },
      resumes: { s1: 12345 },
      sidePanels: { s1: { tab: "files" } },
      effort: { profiles: {}, sessions: { s1: "high" } },
      find: { sessionId: "s1", query: "cached", active: 0, token: 1 },
    });
    try {
      await useStore.getState().trashSession("s1");
      let st = useStore.getState();
      expect(st.sessions.s1.historyLoaded).toBe(false);
      expect(st.sessions.s1.transcript.items).toHaveLength(0);
      expect(st.find).toBeNull();

      await useStore.getState().removeSession("s1", false);
      st = useStore.getState();
      expect(st.sessions.s1).toBeUndefined();
      expect(st.queues.s1).toBeUndefined();
      expect(st.resumes.s1).toBeUndefined();
      expect(st.sidePanels.s1).toBeUndefined();
      expect(st.effort.sessions.s1).toBeUndefined();
    } finally {
      trashSpy.mockRestore();
      delSpy.mockRestore();
      useStore.setState(original);
    }
  });

  const perSessionState = (ids: string[]) => {
    const sessions: Record<string, SessionView> = {};
    for (const id of ids) sessions[id] = reduceEvent({}, { type: "session_created", session: { ...record, id, status: "closed" } })[id];
    sessions.side = reduceEvent({}, { type: "session_created", session: { ...record, id: "side", side_of: "s1", status: "closed" } }).side;
    sessions.reviewer = reduceEvent({}, { type: "session_created", session: { ...record, id: "reviewer", side_of: "s1", status: "closed" } }).reviewer;
    const workflow = (id: string, session: string) => ({ id, session_id: session }) as unknown as WorkflowRecord;
    const mail = { id: "m", text: "hi" } as unknown as PendingMail;
    const each = <T>(value: T) => Object.fromEntries(ids.map((id) => [id, value]));
    return {
      layout: preset(1),
      panes: [null],
      paneTabs: {},
      sessions,
      subagents: { "subagent:s1:a": { paneId: "subagent:s1:a" } as never, "subagent:s2:a": { paneId: "subagent:s2:a" } as never },
      subagentsByParent: { s1: ["subagent:s1:a"], s2: ["subagent:s2:a"] },
      workflows: { w1: workflow("w1", "s1"), w2: workflow("w2", "s2") },
      workflowsBySession: { s1: ["w1"], s2: ["w2"] },
      sideChats: { s1: { id: "side" } as never, s2: { id: null } as never },
      quotes: { side: "quote", s2: "quote" },
      sidePanels: each({ tab: "files" } as const),
      unread: each({ at: 1, error: false }),
      readAttention: each({ status: "closed" as const, at: 1 }),
      approvalModes: { ...each("auto" as const), side: "auto" as const },
      queues: each([{ key: "q", text: "x", attachments: [] }]),
      resumes: each(1),
      mail: { ...each([mail]), side: [mail] },
      backgroundNotices: ids.map((sessionId) => ({ sessionId, taskId: "t", at: 1 })),
      effort: { profiles: {}, sessions: each("high") },
      find: { sessionId: "s1", query: "x", active: 0, token: 1 },
    };
  };

  const expectOnlyS2Left = () => {
    const st = useStore.getState();
    expect(Object.keys(st.sessions)).toEqual(["s2"]);
    expect(Object.keys(st.subagents)).toEqual(["subagent:s2:a"]);
    expect(st.subagentsByParent).toEqual({ s2: ["subagent:s2:a"] });
    expect(Object.keys(st.workflows)).toEqual(["w2"]);
    expect(st.workflowsBySession).toEqual({ s2: ["w2"] });
    expect(Object.keys(st.sideChats)).toEqual(["s2"]);
    for (const map of [st.quotes, st.sidePanels, st.unread, st.readAttention, st.approvalModes, st.queues, st.resumes, st.mail, st.effort.sessions]) {
      expect(Object.keys(map)).toEqual(["s2"]);
    }
    expect(st.backgroundNotices.map((n) => n.sessionId)).toEqual(["s2"]);
    expect(st.find).toBeNull();
  };

  it("deleting a session drops its per-session state, with its side chat and reviewer", async () => {
    const original = useStore.getState();
    const del = vi.spyOn(api, "deleteSession").mockResolvedValue(null);
    useStore.setState(perSessionState(["s1", "s2"]));
    try {
      await useStore.getState().removeSession("s1", false);
      expectOnlyS2Left();
    } finally {
      del.mockRestore();
      useStore.setState(original);
    }
  });

  it("emptying the trash drops the same per-session state", async () => {
    const original = useStore.getState();
    const empty = vi.spyOn(api, "emptyTrash").mockResolvedValue({ deleted: ["s1", "s3"], kept: [] });
    useStore.setState(perSessionState(["s1", "s2", "s3"]));
    try {
      await useStore.getState().emptyTrash(false);
      expectOnlyS2Left();
    } finally {
      empty.mockRestore();
      useStore.setState(original);
    }
  });

  it("evicts idle transcripts once a background task finishes, but not ones whose tasks still run", () => {
    vi.useFakeTimers();
    const original = useStore.getState();
    const task = { id: "task", type: "shell", toolCallId: null, name: "", description: "", summary: "", state: "running" as const };
    const loaded = (id: string, running: boolean): SessionView => ({
      ...reduceEvent({}, { type: "session_created", session: { ...record, id, status: "closed" } })[id],
      historyLoaded: true,
      transcript: { items: [{ kind: "agent", text: id }], backgroundTasks: running ? [task] : [], inTurn: false, toolsVersion: 0 },
    });
    // a and b keep running tasks; g's task is the one that finishes
    const ids = ["a", "b", "c", "d", "e", "f", "g"];
    useStore.setState({
      layout: preset(1),
      panes: [null],
      paneTabs: {},
      sessions: Object.fromEntries(ids.map((id) => [id, loaded(id, id === "a" || id === "b" || id === "g")])),
      sideChats: {},
      sidePanels: {},
      queues: {},
      find: null,
      backgroundNotices: [],
    });
    try {
      scheduleStreamEvent({
        type: "update",
        session_id: "g",
        update: { sessionUpdate: "async_task_state_update", asyncTaskId: "task", state: "completed" },
      } as EngineEvent & { type: "update" });
      vi.runAllTimers();
      const st = useStore.getState();
      // The notice was raised from g's own card before anything was dropped
      expect(st.backgroundNotices).toHaveLength(1);
      expect(st.backgroundNotices[0].sessionId).toBe("g");
      // c..g are candidates (five, one over the limit): the oldest goes; sessions with running tasks stay
      expect(ids.filter((id) => st.sessions[id].historyLoaded)).toEqual(["a", "b", "d", "e", "f", "g"]);
    } finally {
      vi.useRealTimers();
      useStore.setState(original);
    }
  });
});

describe("saved transcripts", () => {
  const closedView = (historyLoaded: boolean) => ({
    ...reduceEvent({}, { type: "session_created", session: { ...record, id: "saved", status: "closed" } }).saved,
    historyLoaded,
  });

  it("asks for a session's details and approval mode while its log is still loading", async () => {
    const original = useStore.getState();
    let release: (pages: null) => void = () => {};
    const pagesSpy = vi.spyOn(api, "transcriptPages").mockReturnValue(new Promise((resolve) => (release = resolve)));
    const historySpy = vi.spyOn(api, "sessionHistory").mockResolvedValue({ events: [], upto: 0, next: null });
    const infoSpy = vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    const modeSpy = vi.spyOn(api, "getApprovalMode").mockResolvedValue("auto");
    const view = closedView(false);
    useStore.setState({ sessions: { saved: { ...view, record: { ...view.record, chat: true } } } });
    try {
      const load = loadSession("saved");
      await vi.waitFor(() => expect(useStore.getState().approvalModes.saved).toBe("auto"));
      expect(infoSpy).toHaveBeenCalledWith("saved");
      expect(useStore.getState().sessions.saved.historyLoaded).toBe(false);
      release(null);
      await load;
      expect(useStore.getState().sessions.saved.historyLoaded).toBe(true);
    } finally {
      pagesSpy.mockRestore();
      historySpy.mockRestore();
      infoSpy.mockRestore();
      modeSpy.mockRestore();
      useStore.setState(original);
    }
  });

  it("opens a session from its saved pages without reading the log", async () => {
    const original = useStore.getState();
    const meta = { transcript: { backgroundTasks: [], inTurn: false, toolsVersion: 0 }, subagents: [], commands: [] };
    const pagesSpy = vi
      .spyOn(api, "transcriptPages")
      .mockResolvedValueOnce({ pages: [meta, [{ kind: "agent", text: "part one" }]], next: 2 })
      .mockResolvedValueOnce({ pages: [[{ kind: "agent", text: "part two" }]], next: null });
    const historySpy = vi.spyOn(api, "sessionHistory").mockResolvedValue({ events: [], upto: 0, next: null });
    const infoSpy = vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    useStore.setState({ sessions: { saved: closedView(false) } });
    try {
      await loadSession("saved");
      expect(pagesSpy.mock.calls).toEqual([
        ["saved", expect.any(Number), 0],
        ["saved", expect.any(Number), 2],
      ]);
      expect(useStore.getState().sessions.saved.transcript.items).toEqual([
        { kind: "agent", text: "part one" },
        { kind: "agent", text: "part two" },
      ]);
      expect(historySpy).not.toHaveBeenCalled();
    } finally {
      pagesSpy.mockRestore();
      historySpy.mockRestore();
      infoSpy.mockRestore();
      useStore.setState(original);
    }
  });

  it("builds a closed session from its log and saves the result", async () => {
    const original = useStore.getState();
    const pagesSpy = vi.spyOn(api, "transcriptPages").mockResolvedValue(null);
    const historySpy = vi.spyOn(api, "sessionHistory").mockResolvedValue({ events: [], upto: 42, next: null });
    const saveSpy = vi.spyOn(api, "saveTranscriptPages").mockResolvedValue(true);
    const infoSpy = vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    useStore.setState({ sessions: { saved: closedView(false) } });
    try {
      await loadSession("saved");
      expect(historySpy).toHaveBeenCalledWith("saved", null, false);
      expect(saveSpy).toHaveBeenCalledWith("saved", expect.any(Number), 42, expect.any(Array));
      expect(useStore.getState().sessions.saved.historyLoaded).toBe(true);
    } finally {
      pagesSpy.mockRestore();
      historySpy.mockRestore();
      saveSpy.mockRestore();
      infoSpy.mockRestore();
      useStore.setState(original);
    }
  });

  it("reads a long log part by part until its end", async () => {
    const original = useStore.getState();
    const say = (id: number, update: object) => ({
      id,
      session_id: "saved",
      ts: id,
      kind: "frame_in" as const,
      payload: JSON.stringify({ method: "session/update", params: { sessionId: "a", update } }),
    });
    const chunk = (id: number, text: string) => say(id, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    const next = { after: 2, replaying: false };
    const pagesSpy = vi.spyOn(api, "transcriptPages").mockResolvedValue(null);
    const historySpy = vi
      .spyOn(api, "sessionHistory")
      .mockResolvedValueOnce({
        events: [say(1, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review" }] }), chunk(2, "one ")],
        upto: 2,
        next,
      })
      .mockResolvedValueOnce({ events: [chunk(3, "two")], upto: 3, next: null });
    const saveSpy = vi.spyOn(api, "saveTranscriptPages").mockResolvedValue(true);
    const infoSpy = vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    useStore.setState({ sessions: { saved: closedView(false) } });
    try {
      await loadSession("saved");
      expect(historySpy.mock.calls).toEqual([
        ["saved", null, false],
        ["saved", next, false],
      ]);
      const view = useStore.getState().sessions.saved;
      expect(view.transcript.items).toMatchObject([{ kind: "agent", text: "one two" }]);
      expect(view.commands?.map((c) => c.name)).toEqual(["review"]);
      expect(saveSpy).toHaveBeenCalledWith("saved", expect.any(Number), 3, expect.any(Array));
    } finally {
      pagesSpy.mockRestore();
      historySpy.mockRestore();
      saveSpy.mockRestore();
      infoSpy.mockRestore();
      useStore.setState(original);
    }
  });
});

describe("live turn and info events", () => {
  const base = (commands: { name: string; description: string; hint: string | null }[]) => ({ ...info(1), commands });

  it("keeps the arrays the transcript compares when an info event repeats them", () => {
    const prev = base([{ name: "review", description: "", hint: null }]);
    const next = keepUnchanged(prev, { ...base([{ name: "review", description: "", hint: null }]), context_used: 50 });
    expect(next.commands).toBe(prev.commands);
    expect(next.config).toBe(prev.config);
    expect(next.context_used).toBe(50);
    const changed = keepUnchanged(prev, base([{ name: "other", description: "", hint: null }]));
    expect(changed.commands).not.toBe(prev.commands);
  });
});

describe("diffSessionOf", () => {
  it("finds the session of every kind of diff pane", () => {
    expect(diffSessionOf(diffPaneOf("s1a2"))).toBe("s1a2");
    expect(diffSessionOf(diffPaneOf("s1a2", "session"))).toBe("s1a2");
    expect(diffSessionOf(turnDiffPaneOf("s1a2", "0a1b", "2c3d"))).toBe("s1a2");
  });
});

describe("per-session views", () => {
  it("opens each session in the view that holds it", async () => {
    const original = useStore.getState();
    const info = vi.spyOn(api, "sessionInfo").mockResolvedValue(null);
    const loaded = (id: string) => {
      const views = reduceEvent({}, { type: "session_created", session: { ...record, id, title: id, status: "idle" } });
      return { ...views[id], historyLoaded: true } as SessionView;
    };
    useStore.setState({
      sessions: { a: loaded("a"), b: loaded("b") },
      sessionLayouts: {},
      viewOwner: null,
      layout: preset(2),
      panes: ["a", "git:a", null, null],
      paneTabs: {},
      focusedPane: 0,
    });
    try {
      useStore.setState({ viewTabs: [{ id: "v1", view: null }] });
      const store = () => useStore.getState();
      const shown = () => leaves(store().layout).map((slot) => store().panes[slot]);

      // b asked for in a new view: a's stays as it was
      await store().openInNewView("b");
      expect(shown()).toEqual(["b"]);
      expect(store().viewTabs.map((v) => v.view?.panes.slice(0, 2) ?? null)).toEqual([["a", "git:a"], null]);

      // Opening a leads back to its view
      await store().switchToSession("a");
      expect(shown()).toEqual(["a", "git:a"]);
      expect(store().viewTabs).toHaveLength(2);

      // b moves into a's view: its own is left empty and goes
      await store().switchToSession("b");
      store().moveToView("b", "v1");
      expect(shown().sort()).toEqual(["a", "b", "git:a"]);
      expect(store().viewTabs).toEqual([{ id: "v1", view: null }]);

      // Either session leads to the shared view, whichever had the focus on leaving
      useStore.setState({ viewTabs: [...store().viewTabs, { id: "v2", view: captureView(singleView(["compare:x"]), null, {}, 0) }] });
      for (const id of ["a", "b"]) {
        store().showView("v2");
        expect(shown()).toEqual(["compare:x"]);
        await store().switchToSession(id);
        expect(shown().sort()).toEqual(["a", "b", "git:a"]);
        expect(store().panes[store().focusedPane]).toBe(id);
      }

      // Closed and opened again in a view of its own from either, the view comes back whole
      store().closeView("v1");
      expect(shown()).toEqual(["compare:x"]);
      expect(store().viewTabs).toEqual([{ id: "v2", view: null }]);
      await store().openInNewView("b");
      expect(shown().sort()).toEqual(["a", "b", "git:a"]);
      expect(store().sessionLayouts).toEqual({});
    } finally {
      info.mockRestore();
      useStore.setState(original);
    }
  });
});

describe("applyStreamEvents batching", () => {
  it("batches multiple updates for the same session without mutating the prior snapshot", () => {
    const base = reduceEvent({}, { type: "session_created", session: { ...record, id: "s1", status: "working" } });
    const snapshotItems = base.s1.transcript.items;
    const events = [
      { type: "update" as const, session_id: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } } },
      { type: "update" as const, session_id: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } } },
      {
        type: "update" as const,
        session_id: "s1",
        update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", kind: "read", status: "in_progress" },
      },
      { type: "update" as const, session_id: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } },
    ];
    const applied = applyStreamEvents(base, {}, {}, [], events);
    expect(snapshotItems).toEqual([]);
    expect(applied.sessions.s1.transcript.items).not.toBe(snapshotItems);
    expect(applied.sessions.s1.transcript.items).toMatchObject([
      { kind: "agent", text: "Hello world" },
      { kind: "tool", id: "t1", status: "completed" },
    ]);
  });

  it("keeps pending decoupled from transcript chunks and syncs it on permission/form changes", () => {
    const original = useStore.getState();
    try {
      const s1 = reduceEvent({}, { type: "session_created", session: { ...record, id: "s1", status: "working" } }).s1;
      useStore.setState({ sessions: { s1 } });
      expect(useStore.getState().pending).toEqual({});

      // Adding a form populates s.pending
      const withForm = reduceEvent(useStore.getState().sessions, {
        type: "form_requested",
        session_id: "s1",
        form_id: "f1",
        message: "Choose",
        schema: { properties: {} },
      });
      useStore.setState({ sessions: withForm });
      const pendingBeforeStream = useStore.getState().pending;
      expect(pendingBeforeStream.s1?.forms).toHaveLength(1);

      // Streaming updates keep the exact same s.pending reference
      const applied = applyStreamEvents(
        useStore.getState().sessions,
        {},
        {},
        [],
        [{ type: "update", session_id: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "streaming" } } }],
      );
      useStore.setState((s) => ({ sessions: applied.sessions, records: s.records, pending: s.pending }));
      expect(useStore.getState().pending).toBe(pendingBeforeStream);

      // Resolving the form removes s1 from s.pending
      const resolved = reduceEvent(useStore.getState().sessions, { type: "form_resolved", session_id: "s1", form_id: "f1" });
      useStore.setState({ sessions: resolved });
      expect(useStore.getState().pending).toEqual({});
    } finally {
      useStore.setState(original);
    }
  });
});
