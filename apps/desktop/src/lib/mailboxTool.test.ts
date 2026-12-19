import { describe, expect, it } from "vitest";
import { mailboxTool } from "./mailboxTool";

const tool = (title: string, toolName: string | null = null) => ({ title, toolName });

describe("mailboxTool", () => {
  it("names the mailbox tool in each form agents send", () => {
    expect(mailboxTool(tool("plyfold-mailbox: run_workflow", "mcp__plyfold-mailbox__run_workflow"))).toBe("run_workflow");
    expect(mailboxTool(tool("mcp__plyfold-mailbox__send_message"))).toBe("send_message");
    expect(mailboxTool(tool("plyfold-mailbox_send_message"))).toBe("send_message");
    expect(mailboxTool(tool("plyfold-mailbox: delegate"))).toBe("delegate");
  });

  it("ignores commands and searches that only mention one", () => {
    expect(mailboxTool(tool('grep -n "mcp__plyfold-mailbox__run_workflow" lib.rs'))).toBeNull();
    expect(mailboxTool(tool("Search for 'list_profiles|run_workflow|mcp__plyfold.mailbox' in src"))).toBeNull();
    expect(mailboxTool(tool("python3 - <<'EOF' plyfold-mailbox: send_message"))).toBeNull();
    expect(mailboxTool(tool("Read file", "Read"))).toBeNull();
  });
});
