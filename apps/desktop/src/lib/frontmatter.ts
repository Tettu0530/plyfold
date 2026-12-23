// A Markdown file's YAML front matter (--- at the very top, up to the next --- or ...). The rich editor never sees it:
// it is edited as text above the document and put back unchanged around the body on save.

export interface Frontmatter {
  /** The opening line with its line break ("---\n") */
  open: string;
  /** The YAML between the fences, each line with its line break */
  yaml: string;
  /** The closing line with its line break, when it has one ("---\n") */
  close: string;
}

export interface SplitMarkdown {
  frontmatter: Frontmatter | null;
  body: string;
}

const OPEN = /^---[ \t]*$/;
const CLOSE = /^(?:---|\.\.\.)[ \t]*$/;

/** The front matter and the body. Without a closed block at the top, it is all body */
export function splitFrontmatter(text: string): SplitMarkdown {
  const firstEnd = text.indexOf("\n");
  if (firstEnd < 0 || !OPEN.test(text.slice(0, firstEnd).replace(/\r$/, ""))) return { frontmatter: null, body: text };
  let at = firstEnd + 1;
  while (at <= text.length) {
    const nl = text.indexOf("\n", at);
    const end = nl < 0 ? text.length : nl + 1;
    const line = text.slice(at, nl < 0 ? text.length : nl).replace(/\r$/, "");
    if (CLOSE.test(line)) {
      return {
        frontmatter: { open: text.slice(0, firstEnd + 1), yaml: text.slice(firstEnd + 1, at), close: text.slice(at, end) },
        body: text.slice(end),
      };
    }
    if (nl < 0) break;
    at = end;
  }
  return { frontmatter: null, body: text };
}

/** The file again: the front matter (with its YAML as edited) and the body */
export function joinFrontmatter(frontmatter: Frontmatter | null, body: string): string {
  if (!frontmatter) return body;
  const { open, close } = frontmatter;
  let yaml = frontmatter.yaml;
  // Edited YAML that lost its last line break would run into the closing fence
  if (yaml !== "" && !yaml.endsWith("\n")) yaml += open.endsWith("\r\n") ? "\r\n" : "\n";
  const closing = close.endsWith("\n") || body === "" ? close : `${close}${open.endsWith("\r\n") ? "\r\n" : "\n"}`;
  return `${open}${yaml}${closing}${body}`;
}
