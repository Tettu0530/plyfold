// What the rich Markdown editor understands (GFM: headings, lists, task lists, tables, code blocks, links, images,
// quotes) and the codec that reads and writes Markdown with it. Loaded only with the editor.
import { getSchema, mergeAttributes, Node, type AnyExtension, type JSONContent, type MarkdownToken } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { MarkdownManager } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";

import type { MdCodec, MdNode } from "@/lib/mdBlocks";

/** GitHub's alert kinds, written `> [!NOTE]` on the first line of a quote */
export const CALLOUT_KINDS = ["NOTE", "TIP", "IMPORTANT", "WARNING", "CAUTION"] as const;
export type CalloutKind = (typeof CALLOUT_KINDS)[number];

const ALERT = /^\[!(note|tip|important|warning|caution)\][ \t]*(?:\n|$)/i;

/**
 * A GitHub alert: a quote whose first line is `[!NOTE]` (or TIP, IMPORTANT, WARNING, CAUTION). Read before the plain
 * quote, so editing one never turns its marker into escaped text (`\[!NOTE\]`)
 */
export const Callout = Node.create({
  name: "callout",
  group: "block",
  content: "block+",
  defining: true,
  // Its parser is asked before the quote's, which takes every quote that is not an alert
  priority: 110,
  markdownTokenName: "blockquote",

  addAttributes() {
    return {
      kind: {
        default: "NOTE",
        parseHTML: (el) => el.getAttribute("data-callout") ?? "NOTE",
        renderHTML: (attrs) => ({ "data-callout": attrs.kind as string }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "div[data-callout]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes({ class: "md-callout" }, HTMLAttributes), 0];
  },

  parseMarkdown(token, helpers) {
    const [first, ...rest] = token.tokens ?? [];
    const m = first?.type === "paragraph" ? ALERT.exec(first.raw ?? "") : null;
    if (!m || !helpers.tokenizeInline) return [];
    const text = (first.raw ?? "").slice(m[0].length);
    const tokens: MarkdownToken[] = text.trim() === "" ? rest : [{ type: "paragraph", raw: text, text, tokens: helpers.tokenizeInline(text) }, ...rest];
    const parse = helpers.parseBlockChildren ?? helpers.parseChildren;
    const content = parse(tokens);
    return helpers.createNode("callout", { kind: m[1] }, content.length > 0 ? content : [{ type: "paragraph" }]);
  },
  // The serializer looks renderers up by token name first, so plain quotes come here too (and are written as before)
  renderMarkdown(node: JSONContent, h) {
    const lines = node.type === "callout" ? [`> [!${(node.attrs?.kind as string | undefined) ?? "NOTE"}]`] : [];
    (node.content ?? []).forEach((child, index) => {
      if (index > 0) lines.push(">");
      for (const line of h.renderChildren([child]).split("\n")) lines.push(line.trim() === "" ? ">" : `> ${line}`);
    });
    return lines.join("\n");
  },
});

/** The editor's extensions. `image` and `callout` replace the plain ones (the editor shows files from the worktree) */
export function mdExtensions({ image, callout }: { image?: AnyExtension; callout?: AnyExtension } = {}): AnyExtension[] {
  return [
    StarterKit.configure({
      // The document is what the file holds: no extra empty paragraph at the end
      trailingNode: false,
      link: { openOnClick: false, autolink: false, linkOnPaste: true },
      underline: false,
      // Where a dragged block will land
      dropcursor: { color: "var(--ring)", width: 2 },
    }),
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    image ?? Image.configure({ inline: true, allowBase64: true }),
    callout ?? Callout,
  ];
}

export const MdImage = Image.configure({ inline: true, allowBase64: true });

/** Markdown ⇄ editor nodes, with the same schema the editor uses */
export function mdCodec(extensions: AnyExtension[] = mdExtensions()): MdCodec {
  const manager = new MarkdownManager({ extensions });
  const schema = getSchema(extensions);
  // The editor stores nodes with all their attributes: compare in that form
  const normalize = (content: JSONContent[]): MdNode[] =>
    content.length === 0 ? [] : ((schema.nodeFromJSON({ type: "doc", content }).toJSON() as JSONContent).content ?? []);
  return {
    lex: (src) => manager.instance.lexer(src),
    parse: (src) => normalize(manager.parse(src).content ?? []),
    serialize: (nodes) => manager.serialize({ type: "doc", content: nodes as JSONContent[] }),
  };
}
