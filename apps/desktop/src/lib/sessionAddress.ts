import { markFor, plainOf } from "@/lib/computerMark";
import type { ProfileSummary, SessionRecord } from "@/lib/types";

export type SessionPeer = Pick<SessionRecord, "id" | "title">;

/**
 * Who a message is addressed to, and the `@address` that names it in the text: a session (by its id), or a profile that
 * is to do the work in a session of its own (`profile:<name>`)
 */
export type SessionRecipient = { id: string; address: string };

/** Letters of the scripts that go on without spaces: "@Codexに頼む" names Codex, and "テストは@Codex" does too */
export const UNSPACED = "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}";
const MENTION_BEFORE = new RegExp(`[\\s(（${UNSPACED}]`, "u");
const MENTION_AFTER = new RegExp(`[\\s,.!?;:)、。，！？：；）${UNSPACED}]`, "u");

const PROFILE = "profile:";
export const profileRecipientId = (name: string) => PROFILE + name;
/** The profile a recipient stands for; null for a session */
export const recipientProfile = (r: SessionRecipient): string | null => (r.id.startsWith(PROFILE) ? r.id.slice(PROFILE.length) : null);

const addressOf = (title: string) =>
  title
    .trim()
    .replace(/[^\p{L}\p{N}_-]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

export function sessionAddress(record: SessionPeer): string {
  return addressOf(record.title) || record.id.slice(0, 8);
}

/** Each profile with its `@address`: its title, or its name (always unique) when another profile has the same title */
export function profileAddresses<P extends Pick<ProfileSummary, "name">>(
  profiles: readonly P[],
  title: (p: P) => string,
  name: (p: P) => string = (p) => p.name,
): { profile: P; address: string }[] {
  const wanted = profiles.map((p) => addressOf(title(p)) || name(p));
  return profiles.map((profile, i) => ({
    profile,
    address: wanted.some((w, j) => j !== i && w === wanted[i]) ? addressOf(name(profile)) || name(profile) : wanted[i],
  }));
}

/** The `@address` of a computer */
export const computerAddress = (name: string) => addressOf(name) || name;

/** Who works when only a computer is named: the profile there called as `own`, else one with the same agent, else the first */
export function profileThere<P extends Pick<ProfileSummary, "name" | "agent">>(
  there: readonly P[],
  own: Pick<ProfileSummary, "name" | "agent"> | undefined,
): P {
  return (own && (there.find((p) => plainOf(p.name) === plainOf(own.name)) ?? there.find((p) => p.agent === own.agent))) || there[0];
}

/** What the agent is told when profiles are named: the message with the profiles that lead it still in place */
export function profileInstruction(text: string, recipients: readonly SessionRecipient[], body: string): string {
  const profiles = recipients.filter((r) => recipientProfile(r) !== null);
  const lead = (recipientsRange(text, recipients)?.tokens ?? []).filter((t) => profiles.some((p) => p.address === t.address));
  return [...lead.map((t) => `@${t.address}`), body].join(" ");
}

/** A handle for work on another computer starts with that computer (grant_errand in errand.rs) */
const handleComputer = (handle: unknown, name: string) => (typeof handle === "string" ? markFor(handle.split(".")[0], name) : name);

/** The profiles and the text of a prompt that hands work to them (prepare_profile_task in mailbox.rs) */
export function profilePrompt(prompt: string): { profiles: SessionRecipient[]; text: string } | null {
  const match =
    /^Plyfold profile handoff\. The user selected these profiles: (\[[^\n]*?\])\. Use the delegate tool from plyfold-mailbox [^\n]*\n\nUser instruction:\n/.exec(
      prompt,
    );
  if (!match) return null;
  try {
    const named = JSON.parse(match[1]) as { name?: unknown; address?: unknown; computer?: unknown }[];
    const profiles = named.flatMap((p) =>
      typeof p.name === "string" && typeof p.address === "string" ? [{ id: profileRecipientId(handleComputer(p.computer, p.name)), address: p.address }] : [],
    );
    return profiles.length ? { profiles, text: prompt.slice(match[0].length) } : null;
  } catch {
    // A normal user prompt may start with the same words
    return null;
  }
}

/** A queued prompt as it was written: its text with the addresses in it, and who they stand for */
export function writtenMessage(prompt: string): { text: string; recipients: SessionRecipient[] } {
  const profiles = profilePrompt(prompt);
  if (profiles) return { text: profiles.text, recipients: profiles.profiles };
  const message = mailboxPrompt(prompt);
  if (message?.kind !== "handoff") return { text: prompt, recipients: [] };
  // The addresses that led the message were taken off it
  const recipients = [{ id: message.peer.id, address: sessionAddress(message.peer) }];
  return { text: recipientMentions(message.text, recipients) ? message.text : `@${recipients[0].address} ${message.text}`, recipients };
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

/** One mention in a text, and who it stands for */
export type MentionToken = SessionRecipient & { start: number; end: number };

/**
 * Where the recipients are mentioned, anywhere in the message ("ask @docs about this" addresses @docs as well).
 * `tokens` are every mention in text order; `leadEnd` is where the addresses leading the message end (0 if none),
 * since those are taken off what is sent while mentions in the middle stay as written. `all` tells whether each
 * recipient is still mentioned.
 */
export function recipientMentions(text: string, recipients: readonly SessionRecipient[]): { tokens: MentionToken[]; leadEnd: number; all: boolean } | null {
  const tokens: MentionToken[] = [];
  // The longest address first: one may be the start of another
  for (const r of [...recipients].sort((a, b) => b.address.length - a.address.length)) {
    const token = `@${r.address}`;
    for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + 1)) {
      const end = at + token.length;
      const before = at === 0 || MENTION_BEFORE.test(text[at - 1]);
      const after = end === text.length || MENTION_AFTER.test(text[end]);
      if (before && after && !tokens.some((t) => t.start < end && at < t.end)) tokens.push({ start: at, end, id: r.id, address: r.address });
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
