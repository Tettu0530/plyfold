// Markdown in the rich editor, saved back with the least change: every top-level block (a heading, a list, a table…)
// the editor still holds unchanged is written back as its original source text, byte for byte. Only blocks that were
// edited or added are written out by the editor's serializer. Unedited, the file comes back exactly as it was read.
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
  /** Its source, with the blank lines after it */
  raw: string;
  /** Index of its first node among all the document's nodes, and how many it made */
  start: number;
  count: number;
}

export interface MdBlocks {
  /** The body as read (LF line breaks) */
  body: string;
  /** Where each block's nodes came from. Null when blocks cannot be matched to nodes: then an edit rewrites it all */
  blocks: Block[] | null;
  /** The document's top-level nodes */
  nodes: MdNode[];
  /** Each node's identity, to tell which the editor still holds unchanged */
  keys: string[];
}

const keyOf = (n: MdNode) => JSON.stringify(n);

/** Read a body (LF line breaks) into blocks and nodes */
export function loadBody(codec: MdCodec, body: string): MdBlocks {
  const tokens = codec.lex(body);
  if (tokens.map((t) => t.raw).join("") !== body) {
    const nodes = codec.parse(body);
    return { body, blocks: null, nodes, keys: nodes.map(keyOf) };
  }
  // Each block is parsed on its own; reference-style links need the definitions found anywhere in the file
  const defs = tokens
    .filter((t) => t.type === "def")
    .map((t) => t.raw)
    .join("");
  const blocks: Block[] = [];
  const nodes: MdNode[] = [];
  for (const token of tokens) {
    if (token.type === "space" && blocks.length > 0) {
      blocks[blocks.length - 1].raw += token.raw;
      continue;
    }
    const made = token.type === "space" || token.type === "def" ? [] : codec.parse(defs && token.raw.includes("[") ? `${token.raw}\n\n${defs}` : token.raw);
    blocks.push({ raw: token.raw, start: nodes.length, count: made.length });
    nodes.push(...made);
  }
  return { body, blocks, nodes, keys: nodes.map(keyOf) };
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

/** The trailing line breaks of the original, put back at the end of a rebuilt body */
function endLike(out: string, body: string): string {
  const trimmed = out.replace(/\n+$/, "");
  return trimmed === "" ? "" : trimmed + (/\n*$/.exec(body)?.[0] ?? "");
}

/** The body to save for the editor's `current` nodes */
export function saveBody(codec: MdCodec, doc: MdBlocks, current: MdNode[]): string {
  const keys = current.map(keyOf);
  if (keys.length === doc.keys.length && keys.every((k, i) => k === doc.keys[i])) return doc.body;
  if (!doc.blocks) return endLike(codec.serialize(current), doc.body);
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

  let out = "";
  // The block last written as its source (its own blank lines carry over when the next one follows it)
  let lastRaw = -2;
  let fresh: MdNode[] = [];
  let nextBlock = 0;
  const put = (piece: string, raw: number) => {
    if (out !== "" && !out.endsWith("\n\n") && !(raw >= 0 && raw === lastRaw + 1)) out = out.replace(/\n*$/, "\n\n");
    out += piece;
    lastRaw = raw;
  };
  const flush = () => {
    if (fresh.length === 0) return;
    put(codec.serialize(fresh), -2);
    fresh = [];
  };
  /** Blocks without nodes (blank lines, link definitions) up to the original node `i` stay as they were */
  const passEmpty = (i: number) => {
    while (nextBlock < blocks.length && blocks[nextBlock].start <= i) {
      const b = blocks[nextBlock];
      if (b.count === 0) {
        flush();
        put(b.raw, nextBlock);
      }
      nextBlock++;
    }
  };

  let i = 0;
  let j = 0;
  for (const op of ops) {
    if (op.k === "add") {
      fresh.push(current[j++]);
      continue;
    }
    passEmpty(i);
    if (op.k === "ctx") {
      const bi = ownerOf[i];
      if (!intact[bi]) {
        fresh.push(current[j]);
      } else if (blocks[bi].start === i) {
        flush();
        put(blocks[bi].raw, bi);
      }
      j++;
    }
    i++;
  }
  passEmpty(Number.POSITIVE_INFINITY);
  flush();
  return endLike(out, doc.body);
}
