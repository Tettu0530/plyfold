import { plainOf } from "./computerMark";
import type { SessionRecord } from "./types";
import type { TranscriptItem } from "@/state/transcript";

export type ExportSessionMeta = Pick<SessionRecord, "title" | "profile" | "agent" | "repo_path" | "branch" | "chat">;

export interface ExportMarkdownOptions {
  /** Include collapsed agent thinking blocks (omitted by default to keep exported notes concise) */
  includeThoughts?: boolean;
  /** Include raw tool and shell command output (omitted by default, as output can contain secrets) */
  includeCommandOutput?: boolean;
}

const singleLine = (text: string) => text.replace(/\s+/g, " ").trim();

const escapeSummary = (text: string) => singleLine(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function fenceFor(text: string): string {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  return "`".repeat(Math.max(3, longest + 1));
}

function inlineCode(text: string): string {
  let longest = 0;
  for (const match of text.matchAll(/`+/g)) {
    if (match[0].length > longest) longest = match[0].length;
  }
  const tick = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") || text.startsWith(" ") || text.endsWith(" ") ? " " : "";
  return `${tick}${pad}${text}${pad}${tick}`;
}

function codeBlock(text: string, lang = ""): string {
  const body = text.replace(/\r\n/g, "\n").trimEnd();
  const fence = fenceFor(body);
  return `${fence}${lang}\n${body}\n${fence}`;
}

function blockquote(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => (line.length > 0 ? `> ${line}` : ">"))
    .join("\n");
}

/** Turn a session title into a safe default filename ending in `.md` */
export function markdownFilename(title: string): string {
  const trimmed = title.trim().replace(/\.md$/i, "");
  let out = "";
  let prevDash = false;
  for (const ch of trimmed) {
    const code = ch.codePointAt(0) ?? 0;
    const invalid = code < 0x20 || code === 0x7f || '/\\:*?"<>|'.includes(ch);
    if (invalid) {
      if (!prevDash && out.length > 0) {
        out += "-";
        prevDash = true;
      }
    } else {
      out += ch;
      prevDash = false;
    }
    if (out.length >= 80) break;
  }
  const cleaned = out.replace(/^[\s.-]+|[\s.-]+$/g, "");
  return cleaned.length > 0 ? `${cleaned}.md` : "session.md";
}

function formatItem(item: TranscriptItem, options: ExportMarkdownOptions): string | null {
  switch (item.kind) {
    case "user": {
      const parts: string[] = ["## User"];
      if (item.recipient) {
        parts.push(`> To: ${singleLine(item.recipient.title || item.recipient.id)}`);
      }
      if (item.attachments && item.attachments.length > 0) {
        parts.push(item.attachments.map((a) => `- Attachment: ${inlineCode(singleLine(a.name))}`).join("\n"));
      }
      const body = item.text.trim();
      if (body) parts.push(body);
      return parts.length > 1 ? parts.join("\n\n") : null;
    }
    case "session_received": {
      const body = item.text.trim();
      if (!body) return null;
      const from = singleLine(item.sender.title || item.sender.id) || "Session";
      return `## Message from ${from}\n\n${body}`;
    }
    case "agent": {
      const body = item.text.trim();
      return body ? `## Assistant\n\n${body}` : null;
    }
    case "thought": {
      if (!options.includeThoughts) return null;
      const body = item.text.trim();
      return body ? `<details>\n<summary>Thinking</summary>\n\n${body}\n\n</details>` : null;
    }
    case "tool": {
      const label = singleLine(item.title || item.toolName || item.toolKind || "Tool");
      const status = singleLine(item.status);
      const summary = status ? `Tool: ${label} (${status})` : `Tool: ${label}`;
      const body: string[] = [];
      if (item.note?.trim()) body.push(item.note.trim());
      if (item.path?.trim()) body.push(`Path: ${inlineCode(plainOf(item.path.trim()))}`);
      if (item.command?.trim()) body.push(codeBlock(item.command.trim(), "sh"));
      if (item.mail) {
        const header = item.mail.to ? `Message to ${inlineCode(singleLine(item.mail.to))}:` : "Message:";
        body.push(`${header}\n\n${blockquote(item.mail.text.trim())}`);
      }
      if (item.diffs.length > 0) {
        const lines = item.diffs.map((d) => {
          const p = inlineCode(plainOf(d.path));
          if (d.omitted) return `- ${p} (+${d.omitted.added} / -${d.omitted.removed})`;
          return `- ${p}`;
        });
        body.push(`Files changed:\n${lines.join("\n")}`);
      }
      const output = options.includeCommandOutput ? (item.result || item.stream).trim() : "";
      if (output) body.push(codeBlock(output));
      if (item.exitCode != null && item.exitCode !== 0) body.push(`Exit code: ${item.exitCode}`);
      return body.length > 0
        ? `<details>\n<summary>${escapeSummary(summary)}</summary>\n\n${body.join("\n\n")}\n\n</details>`
        : `<details>\n<summary>${escapeSummary(summary)}</summary>\n</details>`;
    }
    case "question": {
      const parts: string[] = ["### Question"];
      if (item.question.trim()) parts.push(item.question.trim());
      const answers = item.entries
        .map((e) => {
          const val = e.answer ?? (e.booleanAnswer !== undefined ? String(e.booleanAnswer) : null);
          return val !== null ? `- **${singleLine(e.label)}**: ${singleLine(val)}` : null;
        })
        .filter((v): v is string => v !== null);
      if (answers.length > 0) {
        parts.push(answers.join("\n"));
      } else if (item.status !== "pending") {
        parts.push(`Status: ${item.status}`);
      }
      return parts.length > 1 ? parts.join("\n\n") : null;
    }
    case "subagent": {
      const label = singleLine(item.title || item.description || item.subagentId);
      const summary = `Subagent: ${label} (${item.state})`;
      const body: string[] = [];
      if (item.prompt?.trim()) body.push(`**Prompt**\n\n${item.prompt.trim()}`);
      if (item.reply?.trim()) body.push(`**Reply**\n\n${item.reply.trim()}`);
      return body.length > 0
        ? `<details>\n<summary>${escapeSummary(summary)}</summary>\n\n${body.join("\n\n")}\n\n</details>`
        : `<details>\n<summary>${escapeSummary(summary)}</summary>\n</details>`;
    }
    case "subagent_handback": {
      const body = item.message.trim();
      return body ? `### Subagent report\n\n${body}` : null;
    }
    case "subagent_event":
      return null;
    case "plan": {
      if (item.entries.length === 0) return null;
      const lines = item.entries.map((e) => `- [${e.status === "completed" ? "x" : " "}] ${singleLine(e.content)}`);
      return `### Plan\n\n${lines.join("\n")}`;
    }
    case "stats": {
      const err = item.error?.trim();
      return err ? blockquote(`Error: ${err}`) : null;
    }
    case "notice": {
      const text = item.text.trim();
      return text ? blockquote(text) : null;
    }
    case "reset": {
      const note = item.note?.trim();
      return note ? `---\n\n${blockquote(`Context reset: ${note}`)}` : "---";
    }
    case "background_result": {
      const label = singleLine(item.description || item.taskId);
      const header = `### Background task: ${label} (${item.state})`;
      const summary = item.summary.trim();
      return summary ? `${header}\n\n${summary}` : header;
    }
    case "shell": {
      const parts: string[] = [`### Shell: ${inlineCode(singleLine(item.command))}`];
      const output = options.includeCommandOutput ? item.output.trim() : "";
      if (output) parts.push(codeBlock(output));
      if (item.code != null && item.code !== 0) parts.push(`Exit code: ${item.code}`);
      return parts.join("\n\n");
    }
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

/** Whether a transcript contains any content that would appear in the exported Markdown */
export function hasExportableContent(items: readonly TranscriptItem[], options: ExportMarkdownOptions = {}): boolean {
  return items.some((item) => formatItem(item, options) !== null);
}

/** Format a session's metadata and transcript items as standalone Markdown */
export function transcriptToMarkdown(record: ExportSessionMeta, items: readonly TranscriptItem[], options: ExportMarkdownOptions = {}): string {
  const sections: string[] = [`# ${singleLine(record.title) || "Session"}`];

  const meta: string[] = [];
  if (record.profile) meta.push(`- **Profile**: ${plainOf(record.profile)}`);
  if (record.agent) meta.push(`- **Agent**: ${record.agent}`);
  if (record.repo_path) meta.push(`- **Repository**: ${inlineCode(plainOf(record.repo_path))}`);
  if (record.branch) meta.push(`- **Branch**: ${inlineCode(record.branch)}`);
  if (meta.length > 0) sections.push(meta.join("\n"));

  for (const item of items) {
    const formatted = formatItem(item, options);
    if (formatted) sections.push(formatted);
  }

  return `${sections.join("\n\n")}\n`;
}
