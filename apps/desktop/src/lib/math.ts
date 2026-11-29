// Math in agent messages: remark-math reads $…$ inline, and a $$ block only when each $$ is on a line of its own. Models
// also write \(…\) and \[…\], and $$…$$ run into the text (on one line or across several), so all of those are turned
// into that form first. Code (fenced blocks and `inline code`) is left alone, so shell variables and the like stay as written.

/** Split into code and prose, keeping the code as it is */
function splitCode(text: string): { code: boolean; text: string }[] {
  const parts: { code: boolean; text: string }[] = [];
  // Fenced blocks (``` or ~~~, to the closing fence or the end), then inline code spans
  const re = /(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(\n\2[^\n]*(?=\n|$)|$)|(`+)[^`\n][\s\S]*?\4/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    const start = m.index + (m[1] ?? "").length;
    if (start > at) parts.push({ code: false, text: text.slice(at, start) });
    parts.push({ code: true, text: text.slice(start, m.index + m[0].length) });
    at = m.index + m[0].length;
  }
  if (at < text.length) parts.push({ code: false, text: text.slice(at) });
  return parts;
}

const BLOCK_START = /^[ \t]*(?:#{1,6}(?:[ \t]|$)|`{3,}|~{3,}|(?:[-+*]|\d+[.)])[ \t]+|(?:[-*_][ \t]*){3,}$)/;

function tableColumnCount(line: string): number {
  const cells = line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|");
  return cells.every((cell) => /^:?-+:?$/.test(cell.trim())) ? cells.length : 0;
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
    const quote = /^(?:[ \t]{0,3}>[ \t]?)+/.exec(source)?.[0] ?? "";
    const depth = quote.split(">").length - 1;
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
  return (
    text
      // $$ first, so the blocks made from \[…\] below are not wrapped again.
      .replace(/\$\$([\s\S]+?)\$\$/g, (_, body: string) => "\n$$\n" + body.trim() + "\n$$\n")
      .replace(/\\\[([\s\S]+?)\\\]/g, (_, body: string) => "\n$$\n" + body.trim() + "\n$$\n")
      .replace(/\\\(([\s\S]+?)\\\)/g, (_, body: string) => "$" + body.trim() + "$")
  );
}

function normalizeTableRow(line: string): string {
  // A raw pipe in TeX would open a new GFM cell. Decode the entity inside math after Markdown parsing.
  return line.replace(
    /(?<!\\)(?:\$\$([^\r\n]+?)\$\$|\\\[([^\r\n]+?)\\\]|\\\(([^\r\n]+?)\\\)|\$(?!\$|\d[\d,.]*[ \t]*\|)((?:\\.|[^$\\\r\n])+?)\$(?![\p{L}\p{N}\\$]))/gu,
    (_, display: string | undefined, brackets: string | undefined, parens: string | undefined, inline: string | undefined) => {
      const body = inline ?? (display ?? brackets ?? parens ?? "").trim();
      return "$" + body.replace(/(?<!\\)(?:\\\\)*\|/g, (pipe) => pipe.slice(0, -1) + "&#124;") + "$";
    },
  );
}

/** Normalize math outside code, keeping each GFM table row on one line. */
export function normalizeMath(text: string): string {
  if (!text.includes("\\[") && !text.includes("\\(") && !text.includes("$$") && !(text.includes("$") && text.includes("|"))) return text;
  const rows = text.includes("|") ? tableRows(text) : new Set<number>();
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
