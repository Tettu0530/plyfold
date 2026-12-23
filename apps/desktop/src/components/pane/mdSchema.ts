// What the rich Markdown editor understands (GFM: headings, lists, task lists, tables, code blocks, links, images,
// quotes) and the codec that reads and writes Markdown with it. Loaded only with the editor.
import { getSchema, type AnyExtension, type JSONContent } from "@tiptap/core";
import Image from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { TableKit } from "@tiptap/extension-table";
import { MarkdownManager } from "@tiptap/markdown";
import StarterKit from "@tiptap/starter-kit";

import type { MdCodec, MdNode } from "@/lib/mdBlocks";

/** The editor's extensions. `image` replaces the plain image (the editor's shows files from the worktree) */
export function mdExtensions(image?: AnyExtension): AnyExtension[] {
  return [
    StarterKit.configure({
      // The document is what the file holds: no extra empty paragraph at the end
      trailingNode: false,
      link: { openOnClick: false, autolink: false, linkOnPaste: true },
      underline: false,
    }),
    TableKit.configure({ table: { resizable: false } }),
    TaskList,
    TaskItem.configure({ nested: true }),
    image ?? Image.configure({ inline: true, allowBase64: true }),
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
