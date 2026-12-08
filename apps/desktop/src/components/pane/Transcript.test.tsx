import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { applyUpdate, beginTurn, emptyTranscript, endTurn, recordFormRequested, recordFormResolved } from "@/state/transcript";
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
