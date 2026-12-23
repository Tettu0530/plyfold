// The rich Markdown editor (TipTap), loaded only when a Markdown file is opened in 「編集」. Front matter is edited as
// YAML text above the document; the body is saved back block by block (lib/mdBlocks.ts), so blocks that were not
// edited keep their exact source. "/" opens a menu of blocks to insert; a handle beside each block moves it.
import "./mdEditor.css";

import type { NodeViewProps } from "@tiptap/core";
import { EditorContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor } from "@tiptap/react";
import type { Node as PmNode } from "@tiptap/pm/model";
import { ChevronDown, ChevronRight } from "lucide-react";
import { createContext, useContext, useEffect, useId, useRef, useState } from "react";

import { useT } from "@/i18n";
import { joinFrontmatter, splitFrontmatter, type Frontmatter } from "@/lib/frontmatter";
import { imageSource } from "@/lib/imageSrc";
import { bindEditor, loadBody, saveBody, type MdBlocks, type MdNode } from "@/lib/mdBlocks";
import { useFileImage } from "../ImagePreview";
import { BlockHandle, BlockKeys, EditorCallout, SlashCommands, SlashMenu } from "./mdEditorUi";
import { Callout, MdImage, mdCodec, mdExtensions } from "./mdSchema";

/** The folder relative image paths start from */
const ImageDir = createContext<string | null>(null);

function EditorImage({ node }: NodeViewProps) {
  const dir = useContext(ImageDir);
  const attrs = node.attrs as { src?: string; alt?: string };
  const source = imageSource(attrs.src, dir ?? undefined);
  const fileSrc = useFileImage(source?.kind === "file" ? source.path : null);
  const src = source?.kind === "data" ? source.src : fileSrc;
  return (
    <NodeViewWrapper as="span" className="inline-block max-w-full align-bottom">
      {src ? (
        <img src={src} alt={attrs.alt ?? ""} className="max-h-80 max-w-full rounded-md" draggable={false} />
      ) : (
        <span className="rounded-sm bg-muted px-1 font-mono text-xs text-muted-foreground">{attrs.alt || attrs.src}</span>
      )}
    </NodeViewWrapper>
  );
}

const EXTENSIONS = [
  ...mdExtensions({
    image: MdImage.extend({
      addNodeView() {
        return ReactNodeViewRenderer(EditorImage);
      },
    }),
    callout: Callout.extend({
      addNodeView() {
        return ReactNodeViewRenderer(EditorCallout);
      },
    }),
  }),
  SlashCommands,
  BlockKeys,
];
const codec = mdCodec(EXTENSIONS);

/** A file's text taken apart for the editor: byte order mark, front matter, blocks */
interface Parts {
  bom: string;
  frontmatter: Frontmatter | null;
  doc: MdBlocks;
}

function prepare(text: string): Parts {
  const bom = text.startsWith("\ufeff") ? "\ufeff" : "";
  const { frontmatter, body } = splitFrontmatter(text.slice(bom.length));
  return { bom, frontmatter, doc: loadBody(codec, body) };
}

/** The file's text again, from the editor's document and the YAML as edited */
function build(parts: Parts, bound: MdBlocks, nodes: MdNode[], yaml: string): string {
  return parts.bom + joinFrontmatter(parts.frontmatter && { ...parts.frontmatter, yaml }, saveBody(codec, bound, nodes));
}

const docNodes = (doc: PmNode): MdNode[] => (doc.toJSON() as { content?: MdNode[] }).content ?? [];

export default function MarkdownEditor({
  text,
  seq,
  readOnly,
  dir,
  onEdit,
  onBlur,
}: {
  text: string;
  /** Changes when `text` was replaced from outside and should be taken up again */
  seq: number;
  readOnly: boolean;
  dir: string | null;
  onEdit: (read: () => string) => void;
  onBlur: () => void;
}) {
  const t = useT();
  const [loaded, setLoaded] = useState(() => ({ seq, parts: prepare(text) }));
  if (loaded.seq !== seq) setLoaded({ seq, parts: prepare(text) });
  const parts = loaded.parts;
  const [yaml, setYaml] = useState(parts.frontmatter?.yaml ?? "");
  const [yamlOpen, setYamlOpen] = useState(false);
  const yamlId = useId();
  // What the save reads: the document as last changed, the blocks it was loaded from, the YAML
  // `bound` is set from the editor's first document (it may adjust what it was given)
  const live = useRef({ parts, bound: null as MdBlocks | null, doc: null as PmNode | null, yaml, applying: false });
  const handlers = useRef({ onEdit, onBlur });
  handlers.current = { onEdit, onBlur };

  const read = () => {
    const l = live.current;
    const bound = l.bound ?? l.parts.doc;
    return build(l.parts, bound, l.doc ? docNodes(l.doc) : bound.nodes, l.yaml);
  };
  const changed = () => handlers.current.onEdit(read);

  const editor = useEditor({
    extensions: EXTENSIONS,
    content: { type: "doc", content: parts.doc.nodes },
    editable: !readOnly,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { class: "md-editor", "aria-label": t("pane.mdEditor"), spellcheck: "false" },
    },
    onUpdate: ({ editor, transaction }) => {
      const l = live.current;
      if (l.applying) return;
      // Bound to the document as it was before the first change, if that came before the editor was seen
      l.bound ??= bindEditor(l.parts.doc, docNodes(transaction.before));
      l.doc = editor.state.doc;
      changed();
    },
    onBlur: () => handlers.current.onBlur(),
  });

  useEffect(() => {
    const l = live.current;
    if (!editor || l.bound) return;
    l.bound = bindEditor(l.parts.doc, docNodes(editor.state.doc));
    l.doc = editor.state.doc;
  }, [editor]);

  // Text replaced from outside (an agent's change, a merge): show it, keeping the place
  useEffect(() => {
    const l = live.current;
    if (l.parts === parts) return;
    l.parts = parts;
    l.yaml = parts.frontmatter?.yaml ?? "";
    setYaml(l.yaml);
    if (!editor || editor.isDestroyed) return;
    const { from, to } = editor.state.selection;
    l.applying = true;
    try {
      editor.commands.setContent({ type: "doc", content: parts.doc.nodes }, { emitUpdate: false });
      const size = editor.state.doc.content.size;
      editor.commands.setTextSelection({ from: Math.min(from, size), to: Math.min(to, size) });
    } catch {
      // A place that no longer exists: the start is fine
    } finally {
      l.applying = false;
    }
    l.bound = bindEditor(parts.doc, docNodes(editor.state.doc));
    l.doc = editor.state.doc;
  }, [parts, editor]);

  useEffect(() => {
    if (editor && !editor.isDestroyed) editor.setEditable(!readOnly, false);
  }, [editor, readOnly]);

  return (
    <ImageDir.Provider value={dir}>
      <div className="min-h-0 grow overflow-y-auto py-4 pr-5 pl-8 text-[13px]">
        <div className="mx-auto max-w-3xl">
          {parts.frontmatter && (
            <div className="mb-4 border-b pb-2">
              <button
                type="button"
                aria-expanded={yamlOpen}
                aria-controls={yamlId}
                onClick={() => setYamlOpen((v) => !v)}
                className="flex h-7 items-center gap-1 rounded-md pr-2 pl-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                {yamlOpen ? <ChevronDown className="size-3.5" aria-hidden /> : <ChevronRight className="size-3.5" aria-hidden />}
                {t("pane.mdFrontmatter")}
              </button>
              {yamlOpen && (
                <textarea
                  id={yamlId}
                  aria-label={t("pane.mdFrontmatter")}
                  value={yaml}
                  readOnly={readOnly}
                  spellCheck={false}
                  rows={Math.min(12, Math.max(2, yaml.split("\n").length))}
                  onChange={(e) => {
                    live.current.yaml = e.target.value;
                    setYaml(e.target.value);
                    changed();
                  }}
                  onBlur={() => handlers.current.onBlur()}
                  className="mt-1 w-full resize-y rounded-md border border-input bg-transparent px-3 py-2 font-mono text-xs leading-5 focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
                />
              )}
            </div>
          )}
          {/* The block handle is placed in here, left of the blocks */}
          <EditorContent editor={editor} className="relative" />
          {editor && <SlashMenu editor={editor} dir={dir} />}
          {editor && <BlockHandle editor={editor} />}
        </div>
      </div>
    </ImageDir.Provider>
  );
}
