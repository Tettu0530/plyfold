// The @-mentions of a message: the one being typed, and those in it. The window and the phone's page both use them
import { UNSPACED } from "./sessionAddress";

const TYPED = new RegExp(`(^|[\\s(（${UNSPACED}])@("(?:[^"\\r\\n]|"")*"?|[^\\s@"]*)$`, "u");
const UNSPACED_START = new RegExp(`^[${UNSPACED}]`, "u");

/** The "@query" being typed right before the caret, or null */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = TYPED.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[2].length - 1, query: m[2] };
}

/** The @token still being written at the caret: not one that names a path already picked (the caret back after a
 * quoted path, for example), which is finished */
export function activeMention(text: string, caret: number, picked?: readonly string[], addresses?: readonly string[]): { start: number; query: string } | null {
  const at = mentionAt(text, caret);
  if (!at) return null;
  // A quoted path whose closing quote is typed is finished, picked or not
  if (closedQuote(at.query)) return null;
  const path = queryPath(at.query);
  // A picked path, or one with text typed straight after it (Japanese often goes on without a space)
  if (picked?.some((p) => path === p || (path.startsWith(p) && !p.endsWith("/")))) return null;
  // The address of a recipient already picked, also with text straight after it ("@Codex-work" is still another one)
  if (addresses?.some((a) => path === a || (path.startsWith(a) && UNSPACED_START.test(path.slice(a.length))))) return null;
  return at;
}

/** Whether a quoted query ends with its closing quote (a doubled quote inside is a literal one) */
function closedQuote(query: string): boolean {
  if (!query.startsWith('"') || query.length < 2) return false;
  const inner = query.slice(1);
  // Strip escaped pairs, then a lone quote left at the end closes it
  return /^(?:[^"]|"")*"$/.test(inner);
}

// Quote paths with spaces or token delimiters. A doubled quote represents a literal quote.
export const mentionToken = (path: string) => (/[\s@"]/.test(path) ? `@"${path.replaceAll('"', '""')}"` : `@${path}`);

export function queryPath(query: string): string {
  return query.startsWith('"') ? query.slice(1).replace(/"$/, "").replaceAll('""', '"') : query;
}

export const explicitPath = (query: string) => /^(?:["/\\]|[a-z]:|~[/\\]|\.{1,2}[/\\])/i.test(query);

/** Replace "@query" (from start to caret) with "@path" plus a space, and return the new text and the caret after the space */
export function insertMention(text: string, start: number, caret: number, path: string): { text: string; caret: number } {
  const rest = text.slice(caret);
  // Add a space after the path unless one already follows
  const mention = mentionToken(path);
  const token = /^\s/.test(rest) ? mention : `${mention} `;
  const caretAt = start + token.length + (token.endsWith(" ") ? 0 : 1);
  return { text: text.slice(0, start) + token + rest, caret: caretAt };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
/** "@path" as a whole token: whitespace, the ends of the text or a script written without spaces around it */
const mentionRe = (path: string, flags = "") => new RegExp(`(^|[\\s(（${UNSPACED}])${escapeRe(mentionToken(path))}(?=[\\s${UNSPACED}]|$)`, `${flags}u`);

/** Whether the text still mentions this path */
export function hasMention(text: string, path: string): boolean {
  return mentionRe(path).test(text);
}

/** Delete every "@path" token (and the space after it) from the text */
export function removeMention(text: string, path: string): string {
  const out = text
    .replace(mentionRe(path, "g"), "$1")
    .replace(/(^|\s) (?=\s|$)/g, "$1")
    .replace(/ {2,}/g, " ");
  // A mention at the very start leaves a leading space behind
  return /^\s/.test(text) ? out : out.replace(/^ +/, "");
}

/** Put `@address` where the `@query` being typed is: a session mentioned anywhere in the message is one it goes to */
export function placeRecipient(text: string, token: { start: number }, caret: number, address: string): { text: string; caret: number } {
  const head = text.slice(0, token.start);
  const rest = text.slice(caret);
  const tail = /^\s/.test(rest) ? "" : " ";
  const inserted = `@${address}${tail}`;
  return { text: head + inserted + rest, caret: head.length + inserted.length };
}
