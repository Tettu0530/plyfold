// Markdown in the rich editor, saved back with the least change: every top-level block (a heading, a list, a table…)
// the editor still holds unchanged is written back as its original source text, byte for byte, line endings included.
// A block that was only moved or duplicated is written as its source too. Only blocks that were edited or added are
// written out by the editor's serializer. Unedited, the file comes back exactly as it was read.
import { diffOps } from "./lineDiff";

/** A node as the editor stores it (ProseMirror JSON) */
export interface MdNode {
  type?: string;
  [key: string]: unknown;
}

/** Markdown to editor nodes and back (the editor's own parser and serializer) */
export interface MdCodec {
  /** Top-level tokens, whose raw texts add up to the source */
  lex(src: string): readonly { type: string; raw: string }[];
  /** Top-level nodes, in the form the editor stores them */
  parse(src: string): MdNode[];
  serialize(nodes: MdNode[]): string;
}

interface Block {
  /** Its source with LF line breaks, with the blank lines after it */
  raw: string;
  /** The same text exactly as read (its own line breaks) */
  src: string;
  /** Index of its first node among all the document's nodes, and how many it made */
  start: number;
  count: number;
}

export interface MdBlocks {
  /** The body exactly as read */
  body: string;
  /** The line break written after new or edited text: the one the body mostly uses */
  eol: "\n" | "\r\n";
  /** Where each block's nodes came from. Null when blocks cannot be matched to nodes: then an edit rewrites it all */
  blocks: Block[] | null;
  /** The document's top-level nodes */
  nodes: MdNode[];
  /** Each node's identity, to tell which the editor still holds unchanged */
  keys: string[];
}

const keyOf = (n: MdNode) => JSON.stringify(n);

/** The line break most lines of `text` end with (LF when there are none) */
export function mainEol(text: string): "\n" | "\r\n" {
  const crlf = text.match(/\r\n/g)?.length ?? 0;
  const all = text.match(/\n/g)?.length ?? 0;
  return crlf > all - crlf ? "\r\n" : "\n";
}

/** Cut `src` into the pieces that, with CRLF read as LF, are `pieces` */
function cutLike(src: string, pieces: readonly string[]): string[] | null {
  const out: string[] = [];
  let p = 0;
  for (const piece of pieces) {
    const start = p;
    for (let i = 0; i < piece.length; i++) {
      if (piece[i] === "\n" && src[p] === "\r" && src[p + 1] === "\n") p += 2;
      else if (src[p] === piece[i]) p++;
      else return null;
    }
    out.push(src.slice(start, p));
  }
  return p === src.length ? out : null;
}

/** Read a body (any line breaks) into blocks and nodes */
export function loadBody(codec: MdCodec, body: string): MdBlocks {
  const lf = body.replace(/\r\n/g, "\n");
  const eol = mainEol(body);
  const tokens = codec.lex(lf);
  const srcs =
    tokens.map((t) => t.raw).join("") === lf
      ? cutLike(
          body,
          tokens.map((t) => t.raw),
        )
      : null;
  if (!srcs) {
    const nodes = codec.parse(lf);
    return { body, eol, blocks: null, nodes, keys: nodes.map(keyOf) };
  }
  // Each block is parsed on its own; reference-style links need the definitions found anywhere in the file
  const defs = tokens
    .filter((t) => t.type === "def")
    .map((t) => t.raw)
    .join("");
  const blocks: Block[] = [];
  const nodes: MdNode[] = [];
  tokens.forEach((token, ti) => {
    if (token.type === "space" && blocks.length > 0) {
      const last = blocks[blocks.length - 1];
      last.raw += token.raw;
      last.src += srcs[ti];
      return;
    }
    // Without its blank lines: alone, they would read as an empty paragraph after it
    const own = token.raw.replace(/\n+$/, "\n");
    const made = token.type === "space" || token.type === "def" ? [] : codec.parse(defs && own.includes("[") ? `${own}\n${defs}` : own);
    blocks.push({ raw: token.raw, src: srcs[ti], start: nodes.length, count: made.length });
    nodes.push(...made);
  });
  return { body, eol, blocks, nodes, keys: nodes.map(keyOf) };
}

/**
 * Match the blocks to the document the editor actually made from `nodes` (it may adjust what it was given, e.g. an
 * empty document gets a paragraph). If it differs, blocks are no longer known: unedited still saves as read
 */
export function bindEditor(doc: MdBlocks, editorNodes: MdNode[]): MdBlocks {
  const keys = editorNodes.map(keyOf);
  if (keys.length === doc.keys.length && keys.every((k, i) => k === doc.keys[i])) return doc;
  return { ...doc, blocks: null, nodes: editorNodes, keys };
}

/** Output kept twice: with LF line breaks (to place blank lines) and as it will be written */
interface Piece {
  lf: string;
  src: string;
}

class Out {
  private pieces: Piece[] = [];
  constructor(private eol: string) {}
  get empty() {
    return this.pieces.every((p) => p.lf === "");
  }
  endsWithBlankLine() {
    let tail = "";
    for (let i = this.pieces.length - 1; i >= 0 && tail.length < 2; i--) tail = this.pieces[i].lf + tail;
    return tail.endsWith("\n\n");
  }
  /** Text as written (its own line breaks) */
  push(lf: string, src: string) {
    this.pieces.push({ lf, src });
  }
  /** New text: its line breaks become the body's */
  pushNew(lf: string) {
    this.pieces.push({ lf, src: this.eol === "\n" ? lf : lf.replace(/\n/g, this.eol) });
  }
  trimEnd() {
    while (this.pieces.length > 0) {
      const last = this.pieces[this.pieces.length - 1];
      last.lf = last.lf.replace(/\n+$/, "");
      last.src = last.src.replace(/(\r?\n)+$/, "");
      if (last.lf !== "") return;
      this.pieces.pop();
    }
  }
  text() {
    return this.pieces.map((p) => p.src).join("");
  }
}

/** The body to save for the editor's `current` nodes */
export function saveBody(codec: MdCodec, doc: MdBlocks, current: MdNode[]): string {
  const keys = current.map(keyOf);
  if (keys.length === doc.keys.length && keys.every((k, i) => k === doc.keys[i])) return doc.body;
  const out = new Out(doc.eol);
  /** The original's trailing line breaks, put back at the end */
  const finish = () => {
    out.trimEnd();
    if (out.empty) return "";
    const tail = /(\r?\n)*$/.exec(doc.body)?.[0] ?? "";
    out.push(tail.replace(/\r\n/g, "\n"), tail);
    return out.text();
  };
  if (!doc.blocks) {
    out.pushNew(codec.serialize(current).replace(/^\n+/, ""));
    return finish();
  }
  const blocks = doc.blocks;

  const ops = diffOps(doc.keys, keys);
  // Where each original node was kept, by position in the edit script
  const keptAt = new Array<number>(doc.keys.length).fill(-1);
  {
    let i = 0;
    ops.forEach((op, at) => {
      if (op.k === "ctx") keptAt[i] = at;
      if (op.k !== "add") i++;
    });
  }
  // A block is written back as its source when all its nodes are kept, one after another
  const intact = blocks.map((b) => {
    if (b.count === 0) return true;
    const first = keptAt[b.start];
    const last = keptAt[b.start + b.count - 1];
    if (first < 0 || last < 0 || last - first !== b.count - 1) return false;
    for (let n = b.start; n < b.start + b.count; n++) if (keptAt[n] < 0) return false;
    return true;
  });
  const ownerOf = new Array<number>(doc.keys.length);
  blocks.forEach((b, bi) => {
    for (let n = b.start; n < b.start + b.count; n++) ownerOf[n] = bi;
  });
  // A node added that one block made on its own (moved there, or a copy): that block's source
  const sourceOf = new Map<string, number>();
  blocks.forEach((b, bi) => {
    if (b.count === 1 && !sourceOf.has(doc.keys[b.start])) sourceOf.set(doc.keys[b.start], bi);
  });

  // The block last written as its source (its own blank lines carry over when the next one follows it)
  let lastRaw = -2;
  let fresh: MdNode[] = [];
  let nextBlock = 0;
  const put = (lf: string, src: string | null, raw: number) => {
    if (!out.empty && !out.endsWithBlankLine() && !(raw >= 0 && raw === lastRaw + 1)) {
      out.trimEnd();
      out.pushNew("\n\n");
    }
    if (src === null) out.pushNew(lf);
    else out.push(lf, src);
    lastRaw = raw;
  };
  const putBlock = (bi: number, contiguous: boolean) => put(blocks[bi].raw, blocks[bi].src, contiguous ? bi : -2);
  const flush = () => {
    if (fresh.length === 0) return;
    // Blank lines around it are placed here (the table's serializer starts with one)
    put(codec.serialize(fresh).replace(/^\n+/, ""), null, -2);
    fresh = [];
  };
  /** Blocks without nodes (blank lines, link definitions) up to the original node `i` stay as they were */
  const passEmpty = (i: number) => {
    while (nextBlock < blocks.length && blocks[nextBlock].start <= i) {
      const b = blocks[nextBlock];
      if (b.count === 0) {
        flush();
        putBlock(nextBlock, true);
      }
      nextBlock++;
    }
  };

  let i = 0;
  let j = 0;
  for (const op of ops) {
    if (op.k === "add") {
      const from = sourceOf.get(keys[j]);
      if (from !== undefined) {
        flush();
        putBlock(from, false);
      } else fresh.push(current[j]);
      j++;
      continue;
    }
    passEmpty(i);
    if (op.k === "ctx") {
      const bi = ownerOf[i];
      if (!intact[bi]) {
        fresh.push(current[j]);
      } else if (blocks[bi].start === i) {
        flush();
        putBlock(bi, true);
      }
      j++;
    }
    i++;
  }
  passEmpty(Number.POSITIVE_INFINITY);
  flush();
  return finish();
}
