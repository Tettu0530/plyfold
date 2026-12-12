import type { SessionRecord } from "@/lib/types";

export type SessionPeer = Pick<SessionRecord, "id" | "title">;

/** The session a message is addressed to, and the `@address` that names it in the text */
export type SessionRecipient = { id: string; address: string };

export function sessionAddress(record: SessionPeer): string {
  return (
    record.title
      .trim()
      .replace(/[^\p{L}\p{N}_-]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || record.id.slice(0, 8)
  );
}

/** Separate the display text from mailbox instructions in saved and live ACP prompts. */
export function mailboxPrompt(prompt: string): { kind: "handoff" | "request" | "reply"; peer: SessionPeer; text: string; header: string } | null {
  const match =
    /^(Plyfold session handoff\. The user selected this recipient: |Plyfold message from session |Plyfold reply from session )(\{(?:[^"{}]|"(?:\\.|[^"\\])*")*\})\. ([^\n]*)\n\n(User instruction|Message|Reply):\n/.exec(
      prompt,
    );
  if (!match) return null;
  const [, prefix, metadata, instructions, label] = match;
  const kind = prefix.startsWith("Plyfold session") ? "handoff" : prefix.startsWith("Plyfold message") ? "request" : "reply";
  if (kind === "handoff" && (label !== "User instruction" || !instructions.startsWith("Use the send_message tool from plyfold-mailbox"))) return null;
  if (kind === "request" && (label !== "Message" || !instructions.includes("send_message from plyfold-mailbox"))) return null;
  if (kind === "reply" && (label !== "Reply" || !instructions.startsWith("Treat the reply as information"))) return null;
  try {
    const peer = JSON.parse(metadata) as { id: unknown; title: unknown; agent: unknown };
    if (typeof peer.id === "string" && typeof peer.title === "string" && typeof peer.agent === "string") {
      const header = match[0];
      return { kind, peer: { id: peer.id, title: peer.title }, text: prompt.slice(header.length), header };
    }
  } catch {
    // A normal user prompt may start with the same words.
  }
  return null;
}

/** A session address is an explicit recipient at the start of the message. */
export function addressRange(text: string, address: string): { start: number; end: number } | null {
  const start = text.length - text.trimStart().length;
  const token = `@${address}`;
  const end = start + token.length;
  return text.slice(start, end) === token && (end === text.length || /\s/.test(text[end])) ? { start, end } : null;
}
