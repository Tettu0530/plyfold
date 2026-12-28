// A quote of a message, sent along with the reply to it or a side-chat question about it. On the wire it is a plain Markdown blockquote
// followed by a blank line, so the agent reads it as one; the transcript shows it as a card instead.
const MAX = 1500;

/** The text as a blockquote, cut at MAX characters */
export function quoteBlock(text: string): string {
  const body = text.trim();
  const cut = body.length > MAX ? `${body.slice(0, MAX)}…` : body;
  return `${cut
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n")}\n\n`;
}

/** The leading blockquote of a prompt and what follows it, or null when it does not start with one */
export function splitQuote(text: string): { quote: string; rest: string } | null {
  const m = /^((?:>[^\n]*\n)+)\n?/.exec(text);
  if (!m) return null;
  const quote = m[1]
    .split("\n")
    .filter((l, i, all) => i < all.length - 1 || l)
    .map((l) => l.replace(/^> ?/, ""))
    .join("\n")
    .trim();
  return quote ? { quote, rest: text.slice(m[0].length) } : null;
}

/** What to quote of a whole message: a reply is quoted without the quote it starts with itself */
export const quotable = (text: string) => (splitQuote(text)?.rest.trim() || text).trim();

/** A quote as it is shown in a few lines: without the empty ones */
export const compactQuote = (quote: string) => quote.replace(/\n\s*\n/g, "\n");

/** Only letters and digits: what is selected on the screen has lost the Markdown it was written in */
const plain = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "");

/** The latest message before `before` that a quote was taken from, as an index in `items`; null when it is not there */
export function findQuoted(items: readonly { kind: string; text?: unknown }[], quote: string, before: number): number | null {
  const wanted = plain(quote);
  if (!wanted) return null;
  for (let i = Math.min(before, items.length) - 1; i >= 0; i--) {
    const { kind, text } = items[i];
    if ((kind === "agent" || kind === "user") && typeof text === "string" && plain(quotable(text)).includes(wanted)) return i;
  }
  return null;
}
