// CSV and TSV for the table viewer: find the delimiter, then split the text into rows (RFC 4180 quoting: fields in
// double quotes may hold delimiters, line breaks and "" for a quote).

const CANDIDATES = [",", "\t", ";", "|"] as const;
const SAMPLE_LINES = 20;

/** How many times `delim` splits one line, outside double quotes */
function countOutsideQuotes(line: string, delim: string): number {
  let n = 0;
  let quoted = false;
  for (const ch of line) {
    if (ch === '"') quoted = !quoted;
    else if (ch === delim && !quoted) n += 1;
  }
  return n;
}

/** The delimiter of a table: a tab for .tsv; otherwise the candidate that splits the first lines most evenly */
export function detectDelimiter(text: string, path = ""): string {
  if (/\.tsv$/i.test(path)) return "\t";
  const lines = text.split(/\r?\n/, SAMPLE_LINES + 1).slice(0, SAMPLE_LINES);
  // A last line cut short (a truncated file) would skew the counts
  if (lines.length > 1) lines.pop();
  const sample = lines.filter((l) => l.trim() !== "");
  let best = ",";
  let bestScore = 0;
  for (const d of CANDIDATES) {
    const counts = sample.map((l) => countOutsideQuotes(l, d));
    const first = counts[0] ?? 0;
    if (first === 0) continue;
    // Lines that split into as many fields as the first one, weighted a little by how many fields that is
    const same = counts.filter((c) => c === first).length;
    const score = same * 100 + Math.min(first, 99);
    if (score > bestScore) {
      best = d;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Rows of a delimited text. With `partial` (only the start of the file was read), the last row is dropped, since it
 * may be cut short
 */
export function parseDelimited(text: string, delim: string, partial = false): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const endField = () => {
    row.push(field);
    field = "";
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        field += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '"' && field === "") quoted = true;
    else if (ch === delim) endField();
    else if (ch === "\n") endRow();
    else if (ch === "\r") {
      if (text[i + 1] !== "\n") endRow();
    } else field += ch;
    i += 1;
  }
  const ended = text.endsWith("\n") || text.endsWith("\r");
  if (!ended && (field !== "" || row.length > 0 || quoted)) {
    if (partial) return rows;
    endRow();
  }
  return rows;
}
