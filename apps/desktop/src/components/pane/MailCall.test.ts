import { describe, expect, it } from "vitest";

import { isMailCall, mailOutcome } from "./MailCall";

describe("isMailCall", () => {
  it("knows send_message from the Plyfold mailbox, however the agent names it", () => {
    expect(isMailCall({ toolName: "mcp__plyfold-mailbox__send_message", title: "" })).toBe(true);
    expect(isMailCall({ toolName: null, title: "plyfold-mailbox.send_message" })).toBe(true);
    expect(isMailCall({ toolName: "mcp__plyfold-mailbox__list_sessions", title: "" })).toBe(false);
    expect(isMailCall({ toolName: "mcp__slack__send_message", title: "" })).toBe(false);
  });
});

describe("mailOutcome", () => {
  it("reads Plyfold's answer", () => {
    expect(mailOutcome('{"status":"queued","session_id":"s1"}')).toEqual({ status: "queued", session: "s1", error: null });
    expect(mailOutcome('{"status":"declined","note":"…"}').status).toBe("declined");
    expect(mailOutcome('{"error":"This session cannot receive messages right now."}').error).toMatch(/cannot/);
    expect(mailOutcome("")).toEqual({ status: null, session: null, error: null });
  });
});
