import { describe, expect, it } from "vitest";

import { markFor } from "./computerMark";
import { hasExportableContent, markdownFilename, transcriptToMarkdown, type ExportSessionMeta } from "./exportMarkdown";
import type { TranscriptItem } from "@/state/transcript";

const baseMeta: ExportSessionMeta = {
  title: "Fix login timeout",
  profile: "claude",
  agent: "claude",
  repo_path: "/home/user/app",
  branch: "fix/login-timeout",
  chat: false,
};

describe("markdownFilename", () => {
  it("sanitizes unsafe characters and appends .md once", () => {
    expect(markdownFilename("Fix login timeout")).toBe("Fix login timeout.md");
    expect(markdownFilename("notes.md")).toBe("notes.md");
    expect(markdownFilename("NOTES.MD")).toBe("NOTES.md");
    expect(markdownFilename("../../etc/passwd")).toBe("etc-passwd.md");
    expect(markdownFilename('a:b*c?d"e<f>g|h')).toBe("a-b-c-d-e-f-g-h.md");
    expect(markdownFilename("日本語のセッション")).toBe("日本語のセッション.md");
    expect(markdownFilename("   ...---   ")).toBe("session.md");
    expect(markdownFilename("")).toBe("session.md");
  });

  it("caps long titles", () => {
    const name = markdownFilename("a".repeat(120));
    expect(name).toBe(`${"a".repeat(80)}.md`);
  });
});

describe("transcriptToMarkdown", () => {
  it("renders metadata without computer marks and includes user and assistant turns", () => {
    const pc = "00112233445566aa";
    const meta: ExportSessionMeta = {
      title: "Linked session\nsecond line",
      profile: markFor(pc, "claude"),
      agent: "claude",
      repo_path: markFor(pc, "/srv/repo"),
      branch: "main",
      chat: false,
    };
    const items: TranscriptItem[] = [
      { kind: "user", text: "Please check `src/auth.ts`.", attachments: [{ name: "trace.log", kind: "file" }] },
      { kind: "thought", text: "Inspecting auth timeout logic." },
      { kind: "agent", text: "Found a missing timeout on the retry loop." },
      { kind: "stats", stats: null, stopReason: "end_turn", error: null, endedAt: 1000 },
    ];

    const md = transcriptToMarkdown(meta, items);
    expect(md).toContain("# Linked session second line");
    expect(md).toContain("- **Profile**: claude");
    expect(md).toContain("- **Repository**: `/srv/repo`");
    expect(md).not.toContain(pc);
    expect(md).toContain("- Attachment: `trace.log`");
    expect(md).toContain("## User\n\n- Attachment: `trace.log`\n\nPlease check `src/auth.ts`.");
    expect(md).toContain("## Assistant\n\nFound a missing timeout on the retry loop.");
    expect(md).not.toContain("Inspecting auth timeout logic.");
    expect(md.endsWith("\n")).toBe(true);
  });

  it("optionally includes thoughts when requested", () => {
    const items: TranscriptItem[] = [{ kind: "thought", text: "Thinking carefully." }];
    expect(hasExportableContent(items)).toBe(false);
    expect(hasExportableContent(items, { includeThoughts: true })).toBe(true);
    const md = transcriptToMarkdown(baseMeta, items, { includeThoughts: true });
    expect(md).toContain("<summary>Thinking</summary>");
    expect(md).toContain("Thinking carefully.");
  });

  it("omits tool and shell output by default while keeping commands, and includes output when requested", () => {
    const items: TranscriptItem[] = [
      {
        kind: "tool",
        id: "t1",
        title: "Run <script>",
        toolKind: "execute",
        status: "completed",
        diffs: [{ path: "src/a.ts", oldText: null, newText: "", omitted: { added: 12, removed: 3, created: false } }],
        command: "cat README.md",
        path: "README.md",
        note: null,
        stream: "",
        result: "```ts\nconsole.log('SECRET_RESULT');\n```",
        exitCode: 0,
        toolName: "Bash",
        background: false,
        refs: [],
        startedAt: null,
        endedAt: null,
      },
      {
        kind: "tool",
        id: "t2",
        title: "Stream logs",
        toolKind: "execute",
        status: "completed",
        diffs: [],
        command: "env",
        path: null,
        note: null,
        stream: "STREAM_SECRET=1",
        result: "",
        exitCode: 0,
        toolName: "Bash",
        background: false,
        refs: [],
        startedAt: null,
        endedAt: null,
      },
      {
        kind: "shell",
        run: 1,
        command: "npm test",
        output: "````\nSHELL_SECRET_FAILURE\n````",
        status: "done",
        code: 1,
        truncated: false,
      },
    ];

    const safe = transcriptToMarkdown(baseMeta, items);
    expect(safe).toContain("<summary>Tool: Run &lt;script&gt; (completed)</summary>");
    expect(safe).toContain("```sh\ncat README.md\n```");
    expect(safe).toContain("```sh\nenv\n```");
    expect(safe).toContain("- `src/a.ts` (+12 / -3)");
    expect(safe).toContain("### Shell: `npm test`");
    expect(safe).toContain("Exit code: 1");
    expect(safe).not.toContain("SECRET_RESULT");
    expect(safe).not.toContain("STREAM_SECRET");
    expect(safe).not.toContain("SHELL_SECRET_FAILURE");

    const full = transcriptToMarkdown(baseMeta, items, { includeCommandOutput: true });
    expect(full).toContain("````\n```ts\nconsole.log('SECRET_RESULT');\n```\n````");
    expect(full).toContain("```\nSTREAM_SECRET=1\n```");
    expect(full).toContain("`````\n````\nSHELL_SECRET_FAILURE\n````\n`````");
    expect(full).toContain("Exit code: 1");
  });

  it("renders plans, questions, subagents, resets, notices, errors, and session messages", () => {
    const items: TranscriptItem[] = [
      {
        kind: "plan",
        entries: [
          { content: "Inspect tests", status: "completed" },
          { content: "Patch bug", status: "pending" },
        ],
      },
      {
        kind: "question",
        id: "q1",
        question: "Which target?",
        entries: [{ key: "target", label: "Target", answer: "staging" }],
        status: "answered",
      },
      {
        kind: "subagent",
        subagentId: "sa-1",
        title: "Reviewer",
        description: null,
        state: "idle",
        stopReason: null,
        canCancel: false,
        prompt: "Review auth diff",
        reply: "Looks good",
        startedAt: null,
        endedAt: null,
      },
      { kind: "subagent_handback", id: "hb-1", message: "Checks passed", status: "delivered", startedAt: null, endedAt: null },
      { kind: "subagent_event", event: "waiting", at: 1 },
      { kind: "session_received", sender: { id: "s2", title: "Backend" }, reply: false, text: "API is ready", at: 2 },
      { kind: "background_result", taskId: "bg-1", taskType: "bash", state: "completed", description: "Build", summary: "OK" },
      { kind: "reset", note: "Continue from phase 2" },
      { kind: "notice", text: "Switched branch" },
      { kind: "stats", stats: null, stopReason: null, error: "Rate limit exceeded", endedAt: 3 },
    ];

    const md = transcriptToMarkdown(baseMeta, items);
    expect(md).toContain("- [x] Inspect tests\n- [ ] Patch bug");
    expect(md).toContain("- **Target**: staging");
    expect(md).toContain("<summary>Subagent: Reviewer (idle)</summary>");
    expect(md).toContain("### Subagent report\n\nChecks passed");
    expect(md).toContain("## Message from Backend\n\nAPI is ready");
    expect(md).toContain("### Background task: Build (completed)\n\nOK");
    expect(md).toContain("---\n\n> Context reset: Continue from phase 2");
    expect(md).toContain("> Switched branch");
    expect(md).toContain("> Error: Rate limit exceeded");
  });
});
