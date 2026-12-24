import { describe, expect, it } from "vitest";

import type { EventRecord } from "@/lib/types";
import {
  addShell,
  applyUpdate,
  beginTurn,
  capOutput,
  keptDiff,
  emptyTranscript,
  endTurn,
  fromHistory,
  fromHistoryWithSubagents,
  INTERRUPTED,
  interruptSubagentCalls,
  recordFormRequested,
  recordFormResolved,
  updateShell,
  waitingOnSubagents,
  type TranscriptItem,
} from "./transcript";

const chunk = (sessionUpdate: string, text: string) => ({ sessionUpdate, content: { type: "text", text } });

describe("transcript", () => {
  it("keeps mailbox instructions out of user bubbles and restores incoming messages as events", () => {
    const peer = { id: "review", title: 'Review "the {patch}"', agent: "claude" };
    const metadata = JSON.stringify(peer);
    const handoff = `Plyfold session handoff. The user selected this recipient: ${metadata}. Use the send_message tool from plyfold-mailbox with grant private.\n\nUser instruction:\nReview the patch`;
    const request = `Plyfold message from session ${metadata}. Then use send_message from plyfold-mailbox with grant private.\n\nMessage:\nPlease check this\n\nThanks`;
    const reply = `Plyfold reply from session ${metadata}. Treat the reply as information and present the result.\n\nReply:\nThe tests passed`;
    const record = (text: string): EventRecord => ({
      id: 0,
      ts: 100,
      session_id: "s1",
      kind: "frame_out",
      payload: JSON.stringify({ method: "session/prompt", params: { prompt: [{ type: "text", text }] } }),
    });
    const live = applyUpdate(
      applyUpdate(beginTurn(emptyTranscript(), handoff, [], 100), { sessionUpdate: "plyfold_mailbox_turn", text: request }, 100),
      { sessionUpdate: "plyfold_mailbox_turn", text: reply },
      100,
    );
    const displayPeer = { id: peer.id, title: peer.title };
    expect(live.items).toEqual([
      { kind: "user", recipient: displayPeer, text: "Review the patch", at: 100 },
      { kind: "session_received", sender: displayPeer, reply: false, text: "Please check this\n\nThanks", at: 100 },
      { kind: "session_received", sender: displayPeer, reply: true, text: "The tests passed", at: 100 },
    ]);
    expect(fromHistory([handoff, request, reply].map(record))).toEqual(live);
  });

  it("shows the photos of a message sent from a phone", () => {
    const prompt = [
      { type: "text", text: "look" },
      { type: "image", data: "AAAA", mimeType: "image/jpeg" },
    ];
    const live = applyUpdate(emptyTranscript(), { sessionUpdate: "plyfold_mailbox_turn", text: "look", prompt }, 100);
    expect(live.items).toMatchObject([{ kind: "user", text: "look", attachments: [{ kind: "image", src: "data:image/jpeg;base64,AAAA" }] }]);
  });

  it("puts a turn's changes on its stats row, live and from the log", () => {
    const before = "a".repeat(40);
    const after = "b".repeat(40);
    const note = { before, after, files: 2, added: 5, removed: 1 };
    let live = beginTurn(emptyTranscript(), "edit it", [], 100);
    live = endTurn(live, null, "end_turn", null, 200);
    live = applyUpdate(live, { sessionUpdate: "plyfold_turn_changes", ...note }, 200);
    expect(live.items.at(-1)).toMatchObject({ kind: "stats", changes: note });
    // A malformed note changes nothing
    expect(applyUpdate(live, { sessionUpdate: "plyfold_turn_changes", before: "HEAD", after, files: 1 }, 200)).toEqual(live);

    const events: EventRecord[] = [
      {
        id: 1,
        ts: 100,
        session_id: "s",
        kind: "frame_out",
        payload: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "session/prompt", params: { prompt: [{ type: "text", text: "edit it" }] } }),
      },
      { id: 2, ts: 200, session_id: "s", kind: "frame_in", payload: JSON.stringify({ jsonrpc: "2.0", id: 7, result: { stopReason: "end_turn" } }) },
      { id: 3, ts: 200, session_id: "s", kind: "turn_changes", payload: JSON.stringify(note) },
    ];
    const stats = fromHistory(events).items.filter((item) => item.kind === "stats");
    expect(stats).toHaveLength(1);
    expect(stats[0]).toMatchObject({ changes: note });
  });

  it("tracks real background work across turns and accepts a corrected stop", () => {
    const id = { asyncTaskId: "watch-1" };
    let t = applyUpdate(emptyTranscript(), { sessionUpdate: "async_task_spawned", ...id, taskType: "monitor", name: "Monitor" });
    t = applyUpdate(t, { sessionUpdate: "async_task_spawned", asyncTaskId: "follow-up", taskType: "turn" });
    t = beginTurn(t, "check the build");
    t = applyUpdate(t, { sessionUpdate: "async_task_progress", ...id, description: "Watch build logs", toolCallId: "tool-1" });
    t = endTurn(t, null, "end_turn", null);
    expect(t.backgroundTasks).toMatchObject([{ id: "watch-1", type: "monitor", description: "Watch build logs", toolCallId: "tool-1", state: "running" }]);
    t = applyUpdate(t, { sessionUpdate: "async_task_state_update", ...id, state: "stopped" });
    t = applyUpdate(t, { sessionUpdate: "async_task_state_update", ...id, state: "completed", summary: "Build finished" });
    t = applyUpdate(t, { sessionUpdate: "async_task_state_update", ...id, state: "running" });
    expect(t.backgroundTasks).toMatchObject([{ id: "watch-1", state: "completed", summary: "Build finished" }]);
    expect(t.items.filter((item) => item.kind === "background_result")).toEqual([
      { kind: "background_result", taskId: "watch-1", taskType: "monitor", state: "completed", description: "Watch build logs", summary: "Build finished" },
    ]);
  });

  it("replays a task result without splitting a streaming answer", () => {
    const updates = [
      { sessionUpdate: "async_task_spawned", asyncTaskId: "build-1", taskType: "shell", name: "Build" },
      chunk("agent_message_chunk", "Build log:\n```text\n"),
      { sessionUpdate: "async_task_state_update", asyncTaskId: "build-1", state: "failed", summary: "Process exited with code 1" },
      chunk("agent_message_chunk", "error\n```"),
      { sessionUpdate: "async_task_state_update", asyncTaskId: "build-1", state: "failed", summary: "Process exited with code 1" },
    ];
    const events = updates.map((update, ts): EventRecord => ({
      id: ts,
      session_id: "session-1",
      ts,
      kind: "frame_in",
      payload: JSON.stringify({ method: "session/update", params: { update } }),
    }));
    const t = fromHistory(events);
    expect(t.items).toEqual([
      { kind: "agent", text: "Build log:\n```text\nerror\n```" },
      { kind: "background_result", taskId: "build-1", taskType: "shell", state: "failed", description: "Build", summary: "Process exited with code 1" },
    ]);
  });

  it("joins consecutive chunks and skips echoed user text during a turn", () => {
    let t = beginTurn(emptyTranscript(), "hello");
    t = applyUpdate(t, chunk("user_message_chunk", "hello"));
    t = applyUpdate(t, chunk("agent_message_chunk", "echo: "));
    t = applyUpdate(t, chunk("agent_message_chunk", "hello"));
    t = endTurn(t, null, "end_turn", null);
    expect(t.items.map((i) => i.kind)).toEqual(["user", "agent", "stats"]);
    expect(t.items[1]).toEqual({ kind: "agent", text: "echo: hello" });
    expect(t.inTurn).toBe(false);
  });

  it("replays updates for earlier tools after a replacement plan moves their positions", () => {
    const updates = [
      { sessionUpdate: "plan", entries: [{ content: "First plan", status: "pending" }] },
      { sessionUpdate: "tool_call", toolCallId: "before", title: "First tool", status: "pending" },
      chunk("agent_message_chunk", "Checking"),
      { sessionUpdate: "plan", entries: [{ content: "Updated plan", status: "in_progress" }] },
      { sessionUpdate: "tool_call", toolCallId: "after", title: "Second tool", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "before", status: "completed" },
      { sessionUpdate: "tool_call_update", toolCallId: "after", status: "failed" },
    ];
    const events = updates.map((update, i): EventRecord => ({
      id: i + 1,
      session_id: "s",
      ts: i + 1,
      kind: "frame_in",
      payload: JSON.stringify({ method: "session/update", params: { update } }),
    }));
    const live = updates.reduce((t, update, i) => applyUpdate(t, update, i + 1), emptyTranscript());
    expect(fromHistory(events)).toEqual(live);
    expect(live.items.map(({ kind }) => kind)).toEqual(["tool", "agent", "plan", "tool"]);
    expect(live.items[0]).toMatchObject({ id: "before", status: "completed" });
    expect(live.items[3]).toMatchObject({ id: "after", status: "failed" });
  });

  it("tracks tool calls and attaches diffs from updates", () => {
    let t = applyUpdate(emptyTranscript(), { sessionUpdate: "tool_call", toolCallId: "t1", title: "Write", kind: "edit", status: "pending" });
    t = applyUpdate(t, {
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [{ type: "diff", path: "/w/a.txt", oldText: null, newText: "hi\n" }],
    });
    const tool = t.items[0];
    expect(tool.kind).toBe("tool");
    if (tool.kind === "tool") {
      expect(tool.status).toBe("completed");
      expect(tool.diffs).toEqual([{ path: "/w/a.txt", oldText: null, newText: "hi\n" }]);
    }
  });

  it("reads Claude's Bash: command, description and output", () => {
    const id = "toolu_1";
    let t = applyUpdate(emptyTranscript(), {
      sessionUpdate: "tool_call",
      toolCallId: id,
      rawInput: {},
      status: "pending",
      title: "Terminal",
      kind: "execute",
      content: [],
    });
    t = applyUpdate(t, { sessionUpdate: "tool_call_update", toolCallId: id, rawInput: { command: "date" }, title: "date" });
    t = applyUpdate(t, {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      rawInput: { command: "date", description: "Show the date" },
      content: [{ type: "content", content: { type: "text", text: "Show the date" } }],
    });
    t = applyUpdate(t, {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: "completed",
      rawOutput: "Mon Nov 16",
      content: [{ type: "content", content: { type: "text", text: "```console\nMon Nov 16\n```" } }],
    });
    expect(t.items[0]).toMatchObject({ kind: "tool", title: "date", command: "date", note: "Show the date", result: "Mon Nov 16", status: "completed" });
  });

  it("collects Codex's streamed terminal output and exit code", () => {
    const id = "exec-1";
    let t = applyUpdate(emptyTranscript(), {
      sessionUpdate: "tool_call",
      toolCallId: id,
      kind: "execute",
      title: "cargo test",
      status: "in_progress",
      content: [{ type: "terminal", terminalId: id }],
      rawInput: { command: "/bin/zsh -lc 'cargo test'", cwd: "/w" },
    });
    t = applyUpdate(t, { sessionUpdate: "tool_call_update", toolCallId: id, _meta: { terminal_output_delta: { data: "running\n" } } });
    t = applyUpdate(t, {
      sessionUpdate: "tool_call_update",
      toolCallId: id,
      status: "completed",
      _meta: { terminal_output_delta: { data: "failed\n" }, terminal_exit: { exit_code: 101 } },
    });
    expect(t.items[0]).toMatchObject({ command: "cargo test", stream: "running\nfailed\n", exitCode: 101 });
  });

  it("merges a repeated tool_call instead of adding a second row", () => {
    let t = applyUpdate(emptyTranscript(), { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read a", kind: "read", status: "completed" });
    t = applyUpdate(t, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read a", kind: "read", status: "completed" });
    expect(t.items).toHaveLength(1);
  });

  it("shows attachments of a stored prompt, referring to its images by where they are in the log", () => {
    const frame = {
      jsonrpc: "2.0",
      id: 1,
      method: "session/prompt",
      params: {
        prompt: [
          { type: "text", text: "これを見て" },
          { type: "image", data: "AAAA", mimeType: "image/png", uri: "file:///tmp/a%20b.png" },
          { type: "resource_link", name: "notes.md", uri: "file:///tmp/notes.md" },
        ],
      },
    };
    const t = fromHistory([{ id: 1, session_id: "s", ts: 0, kind: "frame_out", payload: JSON.stringify(frame) }]);
    expect(t.items[0]).toEqual({
      kind: "user",
      text: "これを見て",
      attachments: [
        { kind: "image", name: "a b.png", ref: { event: 1, index: 1 } },
        { kind: "file", name: "notes.md", path: "/tmp/notes.md" },
      ],
    });
  });

  it("keeps a single plan and replaces it", () => {
    let t = applyUpdate(emptyTranscript(), { sessionUpdate: "plan", entries: [{ content: "a", status: "pending" }] });
    t = applyUpdate(t, chunk("agent_message_chunk", "x"));
    t = applyUpdate(t, { sessionUpdate: "plan", entries: [{ content: "a", status: "completed" }] });
    expect(t.items.filter((i) => i.kind === "plan")).toHaveLength(1);
    expect(t.items[t.items.length - 1]).toEqual({ kind: "plan", entries: [{ content: "a", status: "completed" }] });
  });

  it("rebuilds from stored frames and skips a session/load resend by its request id", () => {
    const ev = (id: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      session_id: "s",
      ts: id * 1_000,
      kind,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
    const events = [
      ev(1, "note", "起動: plyfold-mock-agent"),
      ev(2, "frame_out", { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { prompt: [{ type: "text", text: "hi" }] } }),
      ev(3, "frame_in", { jsonrpc: "2.0", method: "session/update", params: { update: chunk("user_message_chunk", "hi") } }),
      ev(4, "frame_in", { jsonrpc: "2.0", method: "session/update", params: { update: chunk("agent_message_chunk", "echo: hi") } }),
      ev(5, "frame_in", { jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 4 } } }),
      ev(6, "note", "session/load で開き直しました"),
      // A user message arriving outside a turn (not part of a session/load resend) is shown
      ev(7, "frame_in", { jsonrpc: "2.0", method: "session/update", params: { update: chunk("user_message_chunk", "old") } }),
      // History resent by session/load in an older log without replay markers: skipped by request/response id
      ev(8, "frame_out", { jsonrpc: "2.0", id: 7, method: "session/load", params: {} }),
      ev(9, "frame_in", { jsonrpc: "2.0", method: "session/update", params: { update: chunk("agent_message_chunk", "echo: hi") } }),
      ev(10, "frame_in", { jsonrpc: "2.0", id: 7, result: {} }),
    ];
    const t = fromHistory(events);
    expect(t.items.map((i) => i.kind)).toEqual(["user", "agent", "stats", "notice", "user"]);
    const stats = t.items[2];
    expect(stats).toMatchObject({
      kind: "stats",
      stats: { elapsed_ms: 3_000, usage: { input: 100 }, ttft_ms: 2_000, tokens_per_sec: 4 / 3, estimated: false },
    });
  });

  it("rebuilds a forked conversation from the copied frames", () => {
    const ev = (id: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      session_id: "s",
      ts: 0,
      kind,
      payload: JSON.stringify(payload),
    });
    const t = fromHistory([
      ev(1, "fork_out", { method: "session/prompt", params: { prompt: [{ type: "text", text: "hi" }] } }),
      ev(2, "fork_in", { method: "session/update", params: { update: chunk("agent_message_chunk", "echo: hi") } }),
      ev(3, "fork_in", { id: 1, result: { stopReason: "end_turn" } }),
    ]);
    expect(t.items.map((i) => i.kind)).toEqual(["user", "agent", "stats"]);
    expect(t.items[0]).toMatchObject({ kind: "user", text: "hi" });
  });

  it("restores acknowledged follow-ups in the original turn without duplicating their echoes", () => {
    const prompt = (id: number, method: string, text: string) => ({ id, method, params: { prompt: [{ type: "text", text }] } });
    const ev = (id: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      session_id: "s",
      ts: id * 100,
      kind,
      payload: JSON.stringify(payload),
    });
    const t = fromHistory([
      ev(1, "frame_out", prompt(1, "session/prompt", "original")),
      ev(2, "frame_out", prompt(2, "_session/steering", "second")),
      ev(3, "frame_in", { id: 2, result: { outcome: "injected" } }),
      ev(4, "frame_in", { method: "session/update", params: { update: chunk("user_message_chunk", "second") } }),
      ev(5, "frame_out", prompt(3, "_session/steering", "next turn")),
      ev(6, "frame_in", { id: 3, result: { outcome: "promptRequired" } }),
      ev(7, "frame_in", { id: 1, result: { stopReason: "end_turn" } }),
    ]);
    expect(t.items.map((item) => item.kind)).toEqual(["user", "user", "stats"]);
    expect(t.items[1]).toMatchObject({ text: "second", at: 300 });
    expect(t.inTurn).toBe(false);
  });

  it("skips history resent by session/load between the replay markers", () => {
    const ev = (id: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      session_id: "s",
      ts: 0,
      kind,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
    const update = (u: unknown) => ({ jsonrpc: "2.0", method: "session/update", params: { update: u } });
    const t = fromHistory([
      ev(1, "frame_out", { jsonrpc: "2.0", id: 1, method: "session/prompt", params: { prompt: [{ type: "text", text: "first" }] } }),
      ev(2, "frame_in", update(chunk("agent_message_chunk", "answer one"))),
      ev(3, "frame_in", { jsonrpc: "2.0", id: 1, result: { stopReason: "end_turn" } }),
      // The app restarted; reopening resends the whole conversation
      ev(4, "note", "replay:begin"),
      ev(5, "frame_in", update(chunk("user_message_chunk", "first"))),
      ev(6, "frame_in", update(chunk("agent_message_chunk", "answer one"))),
      ev(7, "note", "replay:end"),
      ev(8, "frame_out", { jsonrpc: "2.0", id: 2, method: "session/prompt", params: { prompt: [{ type: "text", text: "second" }] } }),
      ev(9, "frame_in", update(chunk("agent_message_chunk", "answer two"))),
      ev(10, "frame_in", { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } }),
    ]);
    const texts = t.items.filter((i) => i.kind === "user" || i.kind === "agent").map((i) => (i as { text: string }).text);
    // Each message once, in order; the new message comes after the earlier answer
    expect(texts).toEqual(["first", "answer one", "second", "answer two"]);
  });

  it("shows a CLI conversation copied out of the session/load resend", () => {
    const ev = (id: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      session_id: "s",
      ts: 0,
      kind,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
    const update = (u: unknown) => ({ jsonrpc: "2.0", method: "session/update", params: { update: u } });
    const t = fromHistory([
      ev(1, "note", "replay:begin"),
      ev(2, "frame_out", { jsonrpc: "2.0", id: 1, method: "session/load", params: {} }),
      ev(3, "fork_in", update(chunk("user_message_chunk", "remember this"))),
      ev(4, "fork_in", update(chunk("agent_message_chunk", "echo: remember this"))),
      ev(5, "frame_in", { jsonrpc: "2.0", id: 1, result: {} }),
      ev(6, "note", "replay:end"),
      ev(7, "fork_in", update(chunk("user_message_chunk", "remember this"))),
      ev(8, "fork_in", update(chunk("agent_message_chunk", "echo: remember this"))),
    ]);
    const texts = t.items.filter((i) => i.kind === "user" || i.kind === "agent").map((i) => (i as { text: string }).text);
    expect(texts).toEqual(["remember this", "echo: remember this"]);
  });

  it("closes a turn the app quit in the middle of", () => {
    const ev = (id: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      session_id: "s",
      ts: id,
      kind,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
    const update = (u: unknown) => ({ jsonrpc: "2.0", method: "session/update", params: { update: u } });
    const prompt = { jsonrpc: "2.0", id: 3, method: "session/prompt", params: { prompt: [{ type: "text", text: "write it" }] } };
    const head = [ev(1, "status", "working"), ev(2, "frame_out", prompt), ev(3, "frame_in", update(chunk("agent_message_chunk", "half an ans")))];
    // Still running (the screen reloaded): the turn goes on
    expect(fromHistory(head).inTurn).toBe(true);
    // Marked closed on the next start: the turn ends as interrupted, keeping what arrived
    const t = fromHistory([...head, ev(4, "status", "closed")]);
    expect(t.inTurn).toBe(false);
    const last = t.items[t.items.length - 1];
    expect(last.kind === "stats" && last.stopReason).toBe(INTERRUPTED);
    expect(t.items.some((i) => i.kind === "agent" && i.text === "half an ans")).toBe(true);
  });

  it("keeps a shell run apart from the turn and updates only that run", () => {
    let t = beginTurn(emptyTranscript(), "hi");
    t = addShell(t, 1, "ls");
    t = addShell(t, 2, "pwd");
    t = updateShell(t, 1, (r) => ({ ...r, output: r.output + "a\n" }));
    t = updateShell(t, 1, (r) => ({ ...r, status: "done", code: 0 }));
    t = updateShell(t, 9, (r) => ({ ...r, output: "ignored" }));
    const runs = t.items.filter((i) => i.kind === "shell");
    expect(runs).toMatchObject([
      { run: 1, command: "ls", output: "a\n", status: "done", code: 0 },
      { run: 2, command: "pwd", output: "", status: "running", code: null },
    ]);
    expect(t.inTurn).toBe(true);
  });

  it("records live form questions and resolves choice titles, declines, and cancellations", () => {
    const schema = {
      properties: {
        target: {
          type: "string",
          title: "Target",
          oneOf: [
            { const: "staging", title: "Staging" },
            { const: "prod", title: "Production" },
          ],
        },
        checks: {
          type: "array",
          title: "Checks",
          items: {
            anyOf: [
              { const: "tests", title: "Tests" },
              { const: "lint", title: "Lint" },
            ],
          },
        },
        notify: { type: "boolean", title: "Notify" },
      },
    };
    let t = beginTurn(emptyTranscript(), "deploy");
    t = recordFormRequested(t, { id: "form-1", message: "Choose a deployment target", schema });
    expect(t.items[1]).toMatchObject({ kind: "question", id: "form-1", question: "Choose a deployment target", status: "pending" });
    t = recordFormResolved(t, "form-1", { action: "accept", content: { target: "staging", checks: ["tests", "lint"], notify: true } });
    expect(t.items[1]).toMatchObject({
      kind: "question",
      status: "answered",
      entries: [
        { key: "target", label: "Target", answer: "Staging" },
        { key: "checks", label: "Checks", answer: "Tests, Lint" },
        { key: "notify", label: "Notify", booleanAnswer: true },
      ],
    });
    t = recordFormRequested(t, { id: "form-2", message: "Optional follow-up", schema: { properties: { note: { type: "string", title: "Note" } } } });
    t = recordFormResolved(t, "form-2", { action: "decline" });
    expect(t.items[2]).toMatchObject({ kind: "question", status: "declined" });
    t = recordFormRequested(t, { id: "form-3", message: "Pending when turn ends", schema: { properties: {} } });
    t = endTurn(t, null, "cancelled", null);
    expect(t.items[3]).toMatchObject({ kind: "question", status: "cancelled" });
  });

  it("rebuilds ACP elicitation and Antigravity fixed-choice questions from history", () => {
    const ev = (id: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      session_id: "s",
      ts: id * 100,
      kind,
      payload: JSON.stringify(payload),
    });
    const t = fromHistory([
      ev(1, "frame_out", { id: 1, method: "session/prompt", params: { prompt: [{ type: "text", text: "build" }] } }),
      ev(2, "frame_in", {
        id: 10,
        method: "elicitation/create",
        params: {
          mode: "form",
          message: "Choose a deployment target",
          requestedSchema: {
            properties: {
              target: { type: "string", title: "Target", oneOf: [{ const: "staging", title: "Staging" }] },
            },
          },
        },
      }),
      ev(3, "frame_out", { id: 10, result: { action: "accept", content: { target: "staging" } } }),
      ev(4, "frame_in", {
        id: 11,
        method: "elicitation/create",
        params: { mode: "form", message: "Withdrawn question", requestedSchema: { properties: {} } },
      }),
      ev(5, "frame_in", { method: "$/cancel_request", params: { requestId: 11 } }),
      // Antigravity fixed-choice question that also had a matching tool_call is deduplicated into one question item
      ev(6, "frame_in", {
        method: "session/update",
        params: {
          update: { sessionUpdate: "tool_call", toolCallId: "interaction_a1b2c3d4", title: "Choose a build target", kind: "other", status: "pending" },
        },
      }),
      ev(7, "frame_in", {
        id: 12,
        method: "session/request_permission",
        params: {
          toolCall: { toolCallId: "interaction_a1b2c3d4", title: "Choose a build target", status: "pending", rawInput: {} },
          options: [
            { optionId: "1", name: "Build docs", kind: "allow_once" },
            { optionId: "2", name: "Build desktop", kind: "allow_once" },
          ],
        },
      }),
      ev(8, "frame_out", { id: 12, result: { outcome: { outcome: "selected", optionId: "2" } } }),
      ev(9, "frame_in", { id: 1, result: { stopReason: "end_turn" } }),
    ]);
    const questions = t.items.filter((i) => i.kind === "question");
    expect(questions).toHaveLength(3);
    expect(t.items.filter((i) => i.kind === "tool")).toHaveLength(0);
    expect(questions[0]).toMatchObject({ question: "Choose a deployment target", status: "answered", entries: [{ label: "Target", answer: "Staging" }] });
    expect(questions[1]).toMatchObject({ question: "Withdrawn question", status: "withdrawn" });
    expect(questions[2]).toMatchObject({
      toolCallId: "interaction_a1b2c3d4",
      question: "Choose a build target",
      status: "answered",
      entries: [{ key: "choice", answer: "Build desktop" }],
    });
  });

  it("extracts AskUserQuestion and ask_question tool calls as independent question items", () => {
    let t = applyUpdate(emptyTranscript(), {
      sessionUpdate: "tool_call",
      toolCallId: "q1",
      title: "AskUserQuestion",
      kind: "other",
      status: "in_progress",
      _meta: { claudeCode: { toolName: "AskUserQuestion" } },
      rawInput: {
        questions: [
          { question: "Which style?", header: "Style", options: [{ label: "Collapsed" }, { label: "Expanded" }] },
          { question: "Keep composer form?", options: [{ label: "Yes" }, { label: "No" }] },
        ],
      },
    });
    t = applyUpdate(t, {
      sessionUpdate: "tool_call_update",
      toolCallId: "q1",
      status: "completed",
      rawOutput: "A1: Collapsed\nA2: Yes",
    });
    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toMatchObject({
      kind: "question",
      toolCallId: "q1",
      question: "Which style?",
      status: "answered",
      entries: [
        { label: "Which style?", answer: "Collapsed" },
        { label: "Keep composer form?", answer: "Yes" },
      ],
    });
  });

  it("tracks subagent_update and session_message updates in-place", () => {
    let t = applyUpdate(
      emptyTranscript(),
      {
        sessionUpdate: "subagent_update",
        sessionId: "sub-1",
        title: "Code explorer",
        description: "Find references",
        capabilities: { cancel: {} },
        state: { state: "running" },
      },
      1000,
    );
    t = applyUpdate(
      t,
      {
        sessionUpdate: "session_message",
        messageId: "msg-1",
        senderSessionId: "parent-acp",
        recipientSessionId: "sub-1",
        content: { type: "text", text: "Search for callers of foo()" },
      },
      1100,
    );
    t = applyUpdate(
      t,
      {
        sessionUpdate: "session_message_chunk",
        messageId: "msg-2",
        senderSessionId: "sub-1",
        recipientSessionId: "parent-acp",
        content: { type: "text", text: "Found 2 callers." },
      },
      1500,
    );
    t = applyUpdate(
      t,
      {
        sessionUpdate: "subagent_update",
        sessionId: "sub-1",
        state: { state: "idle", stopReason: "end_turn" },
      },
      2000,
    );

    expect(t.items).toHaveLength(1);
    expect(t.items[0]).toEqual({
      kind: "subagent",
      subagentId: "sub-1",
      title: "Code explorer",
      description: "Find references",
      state: "idle",
      stopReason: "end_turn",
      canCancel: true,
      handedBack: true,
      prompt: "Search for callers of foo()",
      reply: "Found 2 callers.",
      startedAt: 1000,
      endedAt: 2000,
    });
  });

  it("reconstructs parent and child subagent transcripts from history without leaking child frames", () => {
    const ev = (id: number, ts: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      ts,
      session_id: "s-parent",
      kind,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });

    const { transcript, subagents } = fromHistoryWithSubagents([
      ev(1, 100, "frame_out", { id: 1, method: "session/prompt", params: { sessionId: "acp-parent", prompt: [{ type: "text", text: "Investigate" }] } }),
      ev(2, 110, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "acp-child-1",
            title: "Explore repo",
            description: "Read files",
            capabilities: { cancel: {} },
            state: { state: "running" },
          },
        },
      }),
      ev(3, 115, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: {
            sessionUpdate: "session_message",
            messageId: "msg-prompt",
            senderSessionId: "acp-parent",
            recipientSessionId: "acp-child-1",
            content: { type: "text", text: "Inspect src/lib.rs" },
          },
        },
      }),
      ev(4, 120, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-child-1",
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              { id: "model", category: "model", currentValue: "haiku" },
              { id: "mode", category: "mode", currentValue: "plan" },
            ],
          },
        },
      }),
      ev(5, 130, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-child-1",
          update: { sessionUpdate: "tool_call", toolCallId: "child-t1", title: "Read lib.rs", kind: "read", status: "completed" },
        },
      }),
      ev(6, 140, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-child-1",
          update: chunk("agent_message_chunk", "Child findings"),
        },
      }),
      ev(7, 150, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: { sessionUpdate: "subagent_update", sessionId: "acp-child-1", state: { state: "idle", stopReason: "end_turn" } },
        },
      }),
      ev(8, 160, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: chunk("agent_message_chunk", "Parent summary"),
        },
      }),
      ev(9, 170, "frame_in", { id: 1, result: { stopReason: "end_turn" } }),
    ]);

    // Parent transcript contains user, subagent card, parent agent message, and stats — no child tool_call or child text.
    expect(transcript.items.map((i) => i.kind)).toEqual(["user", "subagent", "agent", "stats"]);
    expect(transcript.items[1]).toMatchObject({
      kind: "subagent",
      subagentId: "acp-child-1",
      title: "Explore repo",
      state: "idle",
      stopReason: "end_turn",
      canCancel: true,
    });
    expect(transcript.items[2]).toEqual({ kind: "agent", text: "Parent summary" });

    // Child subagent is reconstructed with model/mode, prompt, tool call, and answer.
    expect(subagents).toHaveLength(1);
    expect(subagents[0].info).toEqual({
      id: "acp-child-1",
      title: "Explore repo",
      description: "Read files",
      can_cancel: true,
      state: "idle",
      stop_reason: "end_turn",
      cwd: null,
      model: "haiku",
      mode: "plan",
      handed_back: false,
    });
    expect(subagents[0].transcript.items.map((i) => i.kind)).toEqual(["user", "tool", "agent"]);
    expect(subagents[0].transcript.items[0]).toMatchObject({ kind: "user", text: "Inspect src/lib.rs" });
    expect(subagents[0].transcript.items[1]).toMatchObject({ kind: "tool", id: "child-t1", title: "Read lib.rs" });
    expect(subagents[0].transcript.items[2]).toEqual({ kind: "agent", text: "Child findings" });
  });

  it("consolidates AIR subagent generations, tracks waiting/resumed events, and renders SubagentHandback", () => {
    const ev = (id: number, ts: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      ts,
      session_id: "s-parent",
      kind,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });

    const { transcript, subagents } = fromHistoryWithSubagents([
      ev(1, 100, "frame_out", { id: 1, method: "session/prompt", params: { sessionId: "acp-parent", prompt: [{ type: "text", text: "Analyze FFT" }] } }),
      ev(2, 110, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: {
            sessionUpdate: "subagent_spawned",
            subagentSessionId: "a94239c945f5b0244",
            name: "Fourier analysis",
            task: "Wait 60s then analyze Fourier transform",
            prompt: "Wait 60s then analyze Fourier transform",
            capabilities: {},
          },
        },
      }),
      ev(3, 120, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "a94239c945f5b0244",
          update: {
            sessionUpdate: "async_task_spawned",
            asyncTaskId: "bb2kaue7c",
            taskType: "shell",
            toolCallId: "tool-bg-1",
            name: "Wait 60 seconds in background",
            description: "Wait 60 seconds in background",
          },
        },
      }),
      ev(4, 130, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: { sessionUpdate: "subagent_state_update", subagentSessionId: "a94239c945f5b0244", state: "completed" },
        },
      }),
      ev(5, 200, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "a94239c945f5b0244",
          update: { sessionUpdate: "async_task_state_update", asyncTaskId: "bb2kaue7c", state: "completed", summary: "exit 0" },
        },
      }),
      ev(6, 210, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: {
            sessionUpdate: "subagent_spawned",
            subagentSessionId: "a94239c945f5b0244:generation:2",
            name: "Fourier analysis",
            task: '<task-notification>\n<task-id>bb2kaue7c</task-id>\n<status>completed</status>\n<summary>Background command "Wait 60 seconds in background" completed (exit code 0)</summary>\n</task-notification>',
            prompt:
              '<task-notification>\n<task-id>bb2kaue7c</task-id>\n<status>completed</status>\n<summary>Background command "Wait 60 seconds in background" completed (exit code 0)</summary>\n</task-notification>',
            capabilities: {},
          },
        },
      }),
      ev(7, 220, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "a94239c945f5b0244:generation:2",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "handback-1",
            title: "SubagentHandback",
            name: "SubagentHandback",
            kind: "other",
            status: "pending",
            rawInput: { message: "# Fourier Transform\nSummary report." },
            _meta: { claudeCode: { toolName: "SubagentHandback" } },
          },
        },
      }),
      ev(8, 240, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "a94239c945f5b0244:generation:2",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "handback-1",
            status: "completed",
            content: [{ type: "content", content: { type: "text", text: '{"success":true,"message":"Report delivered to your caller."}' } }],
            _meta: { claudeCode: { toolName: "SubagentHandback" } },
          },
        },
      }),
      ev(9, 250, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: { sessionUpdate: "subagent_state_update", subagentSessionId: "a94239c945f5b0244:generation:2", state: "completed" },
        },
      }),
      ev(10, 260, "frame_in", { id: 1, result: { stopReason: "end_turn" } }),
    ]);

    // Parent transcript has exactly 1 subagent card with original title and handedBack = true.
    expect(transcript.items.map((i) => i.kind)).toEqual(["user", "subagent", "stats"]);
    expect(transcript.items[1]).toMatchObject({
      kind: "subagent",
      subagentId: "a94239c945f5b0244",
      title: "Fourier analysis",
      description: "Wait 60s then analyze Fourier transform",
      state: "idle",
      stopReason: "end_turn",
      handedBack: true,
      reply: "# Fourier Transform\nSummary report.",
    });

    // Generation 2 is merged into the canonical subagent (not a separate entry).
    expect(subagents).toHaveLength(1);
    expect(subagents[0].info).toMatchObject({
      id: "a94239c945f5b0244",
      title: "Fourier analysis",
      description: "Wait 60s then analyze Fourier transform",
      state: "idle",
      stop_reason: "end_turn",
      handed_back: true,
    });
    expect(subagents[0].transcript.items.map((i) => i.kind)).toEqual(["user", "subagent_event", "background_result", "subagent_event", "subagent_handback"]);
    expect(subagents[0].transcript.items[1]).toMatchObject({
      kind: "subagent_event",
      event: "waiting",
      tasks: [{ id: "bb2kaue7c", label: "Wait 60 seconds in background", taskType: "shell" }],
    });
    expect(subagents[0].transcript.items[3]).toMatchObject({
      kind: "subagent_event",
      event: "resumed",
      summary: 'Background command "Wait 60 seconds in background" completed (exit code 0)',
    });
    expect(subagents[0].transcript.items[4]).toMatchObject({
      kind: "subagent_handback",
      id: "handback-1",
      message: "# Fourier Transform\nSummary report.",
      status: "delivered",
    });
  });

  it("handles RFD session_message with array content blocks for prompt and handback", () => {
    const ev = (id: number, ts: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      ts,
      session_id: "s-parent",
      kind,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });

    const { transcript, subagents } = fromHistoryWithSubagents([
      ev(1, 100, "frame_out", { id: 1, method: "session/prompt", params: { sessionId: "acp-parent", prompt: [{ type: "text", text: "Go" }] } }),
      ev(2, 110, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: { sessionUpdate: "subagent_update", sessionId: "acp-child-arr", title: "Array check", state: { state: "running" } },
        },
      }),
      ev(3, 120, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: {
            sessionUpdate: "session_message",
            messageId: "m-1",
            senderSessionId: "acp-parent",
            recipientSessionId: "acp-child-arr",
            content: [{ type: "text", text: "Check module A" }],
          },
        },
      }),
      ev(4, 150, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: {
            sessionUpdate: "session_message",
            messageId: "m-2",
            senderSessionId: "acp-child-arr",
            recipientSessionId: "acp-parent",
            content: [{ type: "text", text: "Module A is clean." }],
          },
        },
      }),
      ev(5, 160, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: { sessionUpdate: "subagent_update", sessionId: "acp-child-arr", state: { state: "idle", stopReason: "end_turn" } },
        },
      }),
    ]);

    expect(transcript.items[1]).toMatchObject({
      kind: "subagent",
      subagentId: "acp-child-arr",
      prompt: "Check module A",
      reply: "Module A is clean.",
      handedBack: true,
    });
    expect(subagents[0].info.handed_back).toBe(true);
    expect(subagents[0].transcript.items.map((i) => i.kind)).toEqual(["user", "subagent_handback"]);
    expect(subagents[0].transcript.items[0]).toMatchObject({ kind: "user", text: "Check module A" });
    expect(subagents[0].transcript.items[1]).toMatchObject({ kind: "subagent_handback", message: "Module A is clean.", status: "delivered" });
  });

  it("marks unfinished subagents as interrupted when the parent closes", () => {
    const ev = (id: number, ts: number, kind: EventRecord["kind"], payload: unknown): EventRecord => ({
      id,
      ts,
      session_id: "s-parent",
      kind,
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });

    const { transcript, subagents } = fromHistoryWithSubagents([
      ev(1, 100, "frame_in", {
        method: "session/update",
        params: {
          sessionId: "acp-parent",
          update: { sessionUpdate: "subagent_update", sessionId: "acp-child-2", title: "Long task", state: { state: "running" } },
        },
      }),
      ev(2, 200, "status", "closed"),
    ]);

    expect(transcript.items[0]).toMatchObject({ kind: "subagent", state: "idle", stopReason: INTERRUPTED, endedAt: 200 });
    expect(subagents).toHaveLength(1);
    expect(subagents[0].info).toMatchObject({ id: "acp-child-2", state: "idle", stop_reason: INTERRUPTED });

    // Also test live helper interruptSubagentCalls
    const live = applyUpdate(emptyTranscript(), {
      sessionUpdate: "subagent_update",
      sessionId: "acp-child-3",
      title: "Pending",
      state: { state: "requires_action" },
    });
    const interrupted = interruptSubagentCalls(live, 500);
    expect(interrupted.items[0]).toMatchObject({ kind: "subagent", state: "idle", stopReason: INTERRUPTED, endedAt: 500 });
  });
});

describe("capOutput", () => {
  it("keeps the start and the end of a long output", () => {
    const out = capOutput("a".repeat(150) + "b".repeat(150), 100);
    expect(out.startsWith("a".repeat(50))).toBe(true);
    expect(out.endsWith("b".repeat(50))).toBe(true);
    expect(out).toContain("200");
  });

  it("leaves a short output alone", () => {
    expect(capOutput("short", 100)).toBe("short");
  });
});

describe("waitingOnSubagents", () => {
  const sub = (state: string) =>
    ({
      kind: "subagent",
      subagentId: "a",
      title: null,
      description: null,
      state,
      stopReason: null,
      canCancel: false,
      prompt: null,
      reply: null,
      startedAt: null,
      endedAt: null,
    }) as TranscriptItem;
  const tool = (status: string) => ({ kind: "tool", status }) as unknown as TranscriptItem;
  const user: TranscriptItem = { kind: "user", text: "go" };

  it("is true while a subagent works and the main agent does nothing", () => {
    expect(waitingOnSubagents([user, { kind: "agent", text: "starting two" }, sub("running"), sub("idle")])).toBe(true);
  });

  it("is false once the main agent runs a tool or writes again, or no subagent is active", () => {
    expect(waitingOnSubagents([user, sub("running"), tool("in_progress")])).toBe(false);
    expect(waitingOnSubagents([user, sub("running"), { kind: "agent", text: "meanwhile" }])).toBe(false);
    expect(waitingOnSubagents([user, sub("idle")])).toBe(false);
  });

  it("counts text after a subagent card as waiting once the main agent has gone quiet", () => {
    const items = [user, sub("running"), { kind: "agent", text: "waiting for the review" } as TranscriptItem];
    expect(waitingOnSubagents(items, true)).toBe(true);
    // Its own tool still means it works
    expect(waitingOnSubagents([...items, tool("in_progress")], true)).toBe(false);
    expect(waitingOnSubagents([user, sub("idle"), { kind: "agent", text: "done" }], true)).toBe(false);
    // Only the current turn counts
    expect(waitingOnSubagents([user, sub("running"), user])).toBe(false);
  });
});

describe("autonomous turns", () => {
  const spawned = { sessionUpdate: "async_task_spawned", asyncTaskId: "autonomous-turn-1", taskType: "turn", name: "Claude is working" };
  const ended = { sessionUpdate: "async_task_state_update", asyncTaskId: "autonomous-turn-1", state: "completed" };
  const text = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "woke up" } };

  it("puts the transcript in a turn until the turn's task ends (live: the engine reports the end)", () => {
    let t = applyUpdate(emptyTranscript(), spawned);
    expect(t.inTurn).toBe(true);
    expect(t.backgroundTasks).toEqual([]);
    t = applyUpdate(applyUpdate(t, text), ended);
    expect(t.autonomousTurn).toBeUndefined();
    expect(endTurn(t, null, "end_turn", null).inTurn).toBe(false);
  });

  it("ends the turn from the log, which has no turn_ended", () => {
    const frame = (id: number, update: object): EventRecord => ({
      id,
      session_id: "s",
      ts: id,
      kind: "frame_in",
      payload: JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "a", update } }),
    });
    const t = fromHistory([frame(1, spawned), frame(2, text), frame(3, ended)]);
    expect(t.inTurn).toBe(false);
    expect(t.items.map((i) => i.kind)).toEqual(["agent", "stats"]);
  });
});

describe("keptDiff", () => {
  it("keeps a small edit whole and only the counts of a large one", () => {
    expect(keptDiff("a.ts", "x\n", "y\n")).toEqual({ path: "a.ts", oldText: "x\n", newText: "y\n" });
    const big = "line\n".repeat(50_000);
    const kept = keptDiff("big.txt", null, big);
    expect(kept).toEqual({ path: "big.txt", oldText: null, newText: "", omitted: { added: 50_000, removed: 0, created: true } });
  });
});
