// Math in agent messages: remark-math reads $…$ inline, and a $$ block only when each $$ is on a line of its own. Models
// also write \(…\) and \[…\], and $$…$$ run into the text (on one line or across several), so all of those are turned
// into that form first. Code (fenced blocks and `inline code`) is left alone, so shell variables and the like stay as written.

// Fenced blocks (``` or ~~~, to the closing fence or the end), then inline code spans
const CODE_SPAN_RE = /(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(\n\2[^\n]*(?=\n|$)|$)|(`+)[^`\n][\s\S]*?\4/g;
const BLOCK_START = /^[ \t]*(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|(?:[-+*]|\d+[.)])[ \t]+|(?:[-*_][ \t]*){3,}$)/;
const QUOTE_PREFIX_RE = /^(?:[ \t]{0,3}>[ \t]?)+/;
const TABLE_CELL_DELIM_RE = /^:?-+:?$/;
const DISPLAY_DOLLAR_RE = /\$\$([\s\S]+?)\$\$/g;
const DISPLAY_BRACKET_RE = /\\\[([\s\S]+?)\\\]/g;
const INLINE_PAREN_RE = /\\\(([\s\S]+?)\\\)/g;
const TABLE_MATH_RE =
  /(?<!\\)(?:\$\$([^\r\n]+?)\$\$|\\\[([^\r\n]+?)\\\]|\\\(([^\r\n]+?)\\\)|\$(?!\$|\d[\d,.]*[ \t]*\|)((?:\\.|[^$\\\r\n])+?)\$(?![\p{L}\p{N}\\$]))/gu;
const UNESCAPED_PIPE_RE = /(?<!\\)(?:\\\\)*\|/g;

/** Split into code and prose, keeping the code as it is */
function splitCode(text: string): { code: boolean; text: string }[] {
  const parts: { code: boolean; text: string }[] = [];
  let at = 0;
  for (const m of text.matchAll(CODE_SPAN_RE)) {
    const start = m.index + (m[1] ?? "").length;
    if (start > at) parts.push({ code: false, text: text.slice(at, start) });
    parts.push({ code: true, text: text.slice(start, m.index + m[0].length) });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push({ code: false, text: text.slice(at) });
  return parts;
}

function tableColumnCount(line: string): number {
  const cells = line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|");
  return cells.every((cell) => TABLE_CELL_DELIM_RE.test(cell.trim())) ? cells.length : 0;
}

/** Find physical table rows from their GFM delimiter, including tables inside quotes. */
function tableRows(text: string): Set<number> {
  const rows = new Set<number>();
  let offset = 0;
  let headerOffset = 0;
  let headerDepth = -1;
  let headerHasPipe = false;
  let tableDepth = -1;
  for (const source of text.split("\n")) {
    const quote = source.includes(">") ? (QUOTE_PREFIX_RE.exec(source)?.[0] ?? "") : "";
    const depth = quote ? quote.split(">").length - 1 : 0;
    const line = source.slice(quote.length).trimEnd();
    const hasPipe = line.includes("|");
    const body = line && !BLOCK_START.test(line);
    const columns = headerDepth === depth && hasPipe ? tableColumnCount(line) : 0;
    if (columns === 1 || (columns > 1 && headerHasPipe)) {
      rows.add(headerOffset);
      tableDepth = depth;
    } else if (tableDepth === depth && body) {
      rows.add(offset);
    } else {
      tableDepth = -1;
    }
    headerOffset = offset;
    headerDepth = body ? depth : -1;
    headerHasPipe = hasPipe;
    offset += source.length + 1;
  }
  return rows;
}

function normalizeProse(text: string): string {
  if (!text) return text;
  let out = text;
  // $$ first, so the blocks made from \[…\] below are not wrapped again.
  if (out.includes("$$")) out = out.replace(DISPLAY_DOLLAR_RE, (_, body: string) => "\n$$\n" + body.trim() + "\n$$\n");
  if (out.includes("\\[")) out = out.replace(DISPLAY_BRACKET_RE, (_, body: string) => "\n$$\n" + body.trim() + "\n$$\n");
  if (out.includes("\\(")) out = out.replace(INLINE_PAREN_RE, (_, body: string) => "$" + body.trim() + "$");
  return out;
}

function normalizeTableRow(line: string): string {
  if (!line.includes("$") && !line.includes("\\[") && !line.includes("\\(")) return line;
  // A raw pipe in TeX would open a new GFM cell. Decode the entity inside math after Markdown parsing.
  return line.replace(TABLE_MATH_RE, (_, display: string | undefined, brackets: string | undefined, parens: string | undefined, inline: string | undefined) => {
    const body = inline ?? (display ?? brackets ?? parens ?? "").trim();
    return "$" + (body.includes("|") ? body.replace(UNESCAPED_PIPE_RE, (pipe) => pipe.slice(0, -1) + "&#124;") : body) + "$";
  });
}

/** Normalize math outside code, keeping each GFM table row on one line. */
export function normalizeMath(text: string): string {
  const hasProseMath = text.includes("\\[") || text.includes("\\(") || text.includes("$$");
  const hasPipe = text.includes("|");
  // Inline table math needs at least two `$` delimiters plus a `|` (avoid triggering on a single `$VAR` + `||`).
  const firstDollar = !hasProseMath && hasPipe ? text.indexOf("$") : -1;
  const hasTableInlineMath = firstDollar >= 0 && text.indexOf("$", firstDollar + 1) >= 0;
  if (!hasProseMath && !hasTableInlineMath) return text;
  const rows = hasPipe ? tableRows(text) : new Set<number>();
  if (!hasProseMath && rows.size === 0) return text;
  let offset = 0;
  return splitCode(text)
    .map((part) => {
      const start = offset;
      offset += part.text.length;
      if (part.code) return part.text;
      if (!rows.size) return normalizeProse(part.text);
      let lineStart = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
      let position = start;
      let prose = "";
      let result = "";
      const lines = part.text.split("\n");
      for (const [index, line] of lines.entries()) {
        const newline = index < lines.length - 1 ? "\n" : "";
        if (rows.has(lineStart)) {
          result += normalizeProse(prose) + normalizeTableRow(line) + newline;
          prose = "";
        } else {
          prose += line + newline;
        }
        position += line.length + newline.length;
        lineStart = position;
      }
      return result + normalizeProse(prose);
    })
    .join("");
}
