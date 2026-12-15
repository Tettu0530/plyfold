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

/**
 * The addresses at the start of the message, one after another ("@a @b message"). Only the given recipients count; an
 * address that is not one of them ends the chain. `end` is where the last one ends, so the message follows it.
 */
export function recipientsRange(
  text: string,
  recipients: readonly SessionRecipient[],
): { start: number; end: number; tokens: { start: number; end: number; address: string }[] } | null {
  const tokens: { start: number; end: number; address: string }[] = [];
  let at = text.length - text.trimStart().length;
  for (;;) {
    const found = recipients.find((r) => !tokens.some((t) => t.address === r.address) && addressRange(text.slice(at), r.address));
    if (!found) break;
    const end = at + 1 + found.address.length;
    tokens.push({ start: at, end, address: found.address });
    at = end + (text.slice(end).length - text.slice(end).trimStart().length);
  }
  return tokens.length ? { start: tokens[0].start, end: tokens[tokens.length - 1].end, tokens } : null;
}

/**
 * Where the recipients are mentioned, anywhere in the message ("ask @docs about this" addresses @docs as well).
 * `tokens` are every mention in text order; `leadEnd` is where the addresses leading the message end (0 if none),
 * since those are taken off what is sent while mentions in the middle stay as written. `all` tells whether each
 * recipient is still mentioned.
 */
export function recipientMentions(
  text: string,
  recipients: readonly SessionRecipient[],
): { tokens: { start: number; end: number; address: string }[]; leadEnd: number; all: boolean } | null {
  const tokens: { start: number; end: number; address: string }[] = [];
  for (const r of recipients) {
    const token = `@${r.address}`;
    for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
      const end = at + token.length;
      const before = at === 0 || /\s/.test(text[at - 1]);
      const after = end === text.length || /[\s,.!?;:)、。，！？：；）]/.test(text[end]);
      if (before && after && !tokens.some((t) => t.start < end && at < t.end)) tokens.push({ start: at, end, address: r.address });
    }
  }
  if (tokens.length === 0) return null;
  tokens.sort((a, b) => a.start - b.start);
  return {
    tokens,
    leadEnd: recipientsRange(text, recipients)?.end ?? 0,
    all: recipients.every((r) => tokens.some((t) => t.address === r.address)),
  };
}
