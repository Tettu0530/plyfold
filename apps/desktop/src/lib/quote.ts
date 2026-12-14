// A quote of an answer sent along with a side-chat question. On the wire it is a plain Markdown blockquote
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
