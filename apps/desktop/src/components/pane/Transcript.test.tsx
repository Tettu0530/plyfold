import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { quoteBlock } from "@/lib/quote";
import { applyUpdate, beginTurn, emptyTranscript, endTurn, recordFormRequested, recordFormResolved, type TranscriptItem } from "@/state/transcript";
import { Transcript } from "./Transcript";

it("groups only consecutive tool calls, keeping each group where it happened, and shows actions only on the final answer", () => {
  const message = (text: string) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
  const tool = (id: string) => ({ sessionUpdate: "tool_call", toolCallId: id, status: "completed" });
  let turn = beginTurn(emptyTranscript(), "Question");
  turn = applyUpdate(turn, tool("first"));
  turn = applyUpdate(turn, message("Progress update"));
  turn = applyUpdate(turn, tool("second"));
  turn = applyUpdate(turn, message("Final answer"));

  const quote = { label: "Quote this answer", run: () => {} };
  const working = renderToStaticMarkup(<Transcript items={turn.items} info={null} streaming busy onQuote={quote} />);
  expect(working).toContain("Progress update");
  expect(working).not.toContain("Quote this answer");

  const finished = endTurn(turn, null, "end_turn", null);
  const html = renderToStaticMarkup(<Transcript items={finished.items} info={null} streaming={false} onQuote={quote} />);
  // One group before the progress message and one after it, in order
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
  expect(html.indexOf("aria-expanded")).toBeLessThan(html.indexOf("Progress update"));
  expect(html.lastIndexOf("aria-expanded")).toBeGreaterThan(html.indexOf("Progress update"));
  expect(html.lastIndexOf("aria-expanded")).toBeLessThan(html.indexOf("Final answer"));
  expect(html.indexOf("Quote this answer")).toBeGreaterThan(html.indexOf("Final answer"));
  expect(html.match(/aria-label="Quote this answer"/g)).toHaveLength(1);
});

it("shows background results as collapsed tool rows with their status", () => {
  let t = applyUpdate(emptyTranscript(), { sessionUpdate: "async_task_spawned", asyncTaskId: "watch-1", taskType: "monitor", name: "Watch build logs" });
  t = applyUpdate(t, { sessionUpdate: "async_task_state_update", asyncTaskId: "watch-1", state: "failed", summary: "The connection closed" });
  const html = renderToStaticMarkup(<Transcript items={t.items} info={null} streaming={false} />);
  expect(html).toContain('aria-expanded="false"');
  expect(html).toContain("Watch build logs");
  expect(html).toContain("lucide-circle-x");
  expect(html).not.toContain("The connection closed");
});

it("renders user questions as independent collapsed tool cards separate from tool groups", () => {
  const tool = (id: string) => ({ sessionUpdate: "tool_call", toolCallId: id, status: "completed" });
  let t = applyUpdate(emptyTranscript(), tool("before"));
  t = recordFormRequested(t, {
    id: "form-1",
    message: "Choose a deployment target",
    schema: {
      properties: {
        target: { type: "string", title: "Target", oneOf: [{ const: "staging", title: "Staging" }] },
      },
    },
  });
  t = recordFormResolved(t, "form-1", { action: "accept", content: { target: "staging" } });
  t = applyUpdate(t, tool("after"));
  const html = renderToStaticMarkup(<Transcript items={t.items} info={null} streaming={false} />);
  // Two collapsed tool groups plus one collapsed question card
  expect(html.match(/aria-expanded="false"/g)).toHaveLength(3);
  expect(html).toContain("Choose a deployment target");
  expect(html).toContain("lucide-message-circle-question-mark");
  // Collapsed by default: the selected answer stays hidden until clicked
  expect(html).not.toContain("Staging");
});

it("shows a message to another session with its mention where it was written, or at the start when the text has none", () => {
  const recipient = { id: "s-nowaki", title: "Nowaki" };
  const item = (text: string) => ({ kind: "user" as const, text, attachments: [], at: 0, recipient });
  const inline = renderToStaticMarkup(<Transcript items={[item("Ship it. Tell @Nowaki if anything breaks")]} info={null} streaming={false} />);
  expect(inline.match(/data-session-mention="/g)).toHaveLength(1);
  expect(inline.indexOf('data-session-mention="')).toBeGreaterThan(inline.indexOf("Ship it."));
  expect(inline).not.toContain("Tell @Nowaki");

  const leading = renderToStaticMarkup(<Transcript items={[item("Ship it")]} info={null} streaming={false} />);
  expect(leading.match(/data-session-mention="/g)).toHaveLength(1);
  expect(leading.indexOf('data-session-mention="')).toBeLessThan(leading.indexOf("Ship it"));
});

it("folds a message from another session, and marks a slash command and a quoted answer in the person's own", () => {
  const received: TranscriptItem = { kind: "session_received", sender: { id: "s2", title: "Other" }, reply: false, text: "Please look", at: null };
  const html = renderToStaticMarkup(
    <Transcript
      items={[received, { kind: "user", text: "/review now" }, { kind: "user", text: `${quoteBlock("An answer")}Why?` }]}
      info={null}
      streaming={false}
      commands={[{ name: "review", description: "", hint: null }]}
    />,
  );
  expect(html).toContain('data-session-event="request"');
  expect(html).toContain('<span class="text-command">/review</span> now');
  expect(html).toMatch(/line-clamp-3">An answer<\/span>/);
  expect(html).toContain("Why?");
});

it("draws the files and skills named with @ in a sent message as blocks", () => {
  const attachments = [
    { kind: "file" as const, name: "auth.ts", path: "/repo/src/auth.ts" },
    { kind: "file" as const, name: "SKILL.md", path: "/home/me/.claude/skills/review/SKILL.md" },
  ];
  const text = "Fix @src/auth.ts with @review";
  const html = renderToStaticMarkup(<Transcript items={[{ kind: "user", text, attachments }]} info={null} streaming={false} />);
  expect(html.match(/data-mention="/g)).toHaveLength(2);
  expect(html).toContain("lucide-file-text");
  expect(html).toContain("lucide-book-open");
});
