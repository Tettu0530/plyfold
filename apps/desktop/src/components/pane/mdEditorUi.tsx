// The rich Markdown editor's menus: the slash menu (with the image path prompt), the handle beside each top-level
// block (drag to reorder, click for 上へ 下へ 複製 削除), and the callout's kind picker. Loaded only with the editor.
import { Extension, type Editor, type NodeViewProps, type Range } from "@tiptap/core";
import { DragHandle } from "@tiptap/extension-drag-handle-react";
import { PluginKey } from "@tiptap/pm/state";
import { NodeViewContent, NodeViewWrapper } from "@tiptap/react";
import Suggestion, { exitSuggestion } from "@tiptap/suggestion";
import {
  ArrowDown,
  ArrowUp,
  CheckSquare,
  Code,
  Copy,
  GripVertical,
  Heading1,
  Heading2,
  Heading3,
  Image as ImageIcon,
  Info,
  Lightbulb,
  List,
  ListOrdered,
  MessageSquareWarning,
  Minus,
  OctagonAlert,
  Quote,
  Table,
  Trash2,
  TriangleAlert,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT, type MessageKey } from "@/i18n";
import { isImeKey } from "@/lib/keys";
import { imageSrcFor, matchSlash, SLASH_CHARS, slashAllowed, slashKey, type SlashId } from "@/lib/mdSlash";
import { cn } from "@/lib/utils";
import { Keys } from "../Keys";
import { applySlash, blockAction, blockIndexAt, insertImage, moveBlock, type BlockAction } from "./mdCommands";
import { CALLOUT_KINDS } from "./mdSchema";

// ---- Slash menu ----

interface SlashOpen {
  query: string;
  range: Range;
  rect: (() => DOMRect | null) | null;
  key: PluginKey;
}

interface SlashEvents {
  show(open: SlashOpen): void;
  hide(): void;
  keyDown(e: KeyboardEvent): boolean;
}

interface SlashStorage {
  events: SlashEvents | null;
}

/** "/" (or "／") at the start of a line or after a space opens the menu; `SlashMenu` shows it */
export const SlashCommands = Extension.create<object, SlashStorage>({
  name: "slashMenu",
  addStorage() {
    return { events: null };
  },
  addProseMirrorPlugins() {
    const storage = this.storage;
    return SLASH_CHARS.map((char, i) => {
      const key = new PluginKey(`mdSlash${i}`);
      const show = (p: { query: string; range: Range; clientRect?: (() => DOMRect | null) | null }) =>
        storage.events?.show({ query: p.query, range: p.range, rect: p.clientRect ?? null, key });
      return Suggestion({
        editor: this.editor,
        pluginKey: key,
        char,
        allowedPrefixes: [" ", "　"],
        // Not opened by a key that is part of an IME composition
        allow: ({ editor, isActive }) => editor.isEditable && slashAllowed(!!isActive, editor.view.composing),
        render: () => ({
          onStart: show,
          onUpdate: show,
          onExit: () => storage.events?.hide(),
          onKeyDown: ({ event }) => storage.events?.keyDown(event) ?? false,
        }),
      });
    });
  },
});

/** ⌘⇧↑ and ⌘⇧↓ move the block the caret is in */
export const BlockKeys = Extension.create({
  name: "blockKeys",
  addKeyboardShortcuts() {
    const move = (dir: -1 | 1) => () => {
      const { state, view, isEditable } = this.editor;
      if (!isEditable) return false;
      const tr = moveBlock(state, blockIndexAt(state.doc, state.selection.from), dir);
      if (!tr) return false;
      view.dispatch(tr);
      return true;
    };
    return { "Mod-Shift-ArrowUp": move(-1), "Mod-Shift-ArrowDown": move(1) };
  },
});

const SLASH: Record<SlashId, { label: MessageKey; Icon: LucideIcon }> = {
  h1: { label: "pane.mdSlashH1", Icon: Heading1 },
  h2: { label: "pane.mdSlashH2", Icon: Heading2 },
  h3: { label: "pane.mdSlashH3", Icon: Heading3 },
  bullet: { label: "pane.mdSlashBullet", Icon: List },
  ordered: { label: "pane.mdSlashOrdered", Icon: ListOrdered },
  todo: { label: "pane.mdSlashTodo", Icon: CheckSquare },
  code: { label: "pane.mdSlashCode", Icon: Code },
  table: { label: "pane.mdSlashTable", Icon: Table },
  quote: { label: "pane.mdSlashQuote", Icon: Quote },
  callout: { label: "pane.mdSlashCallout", Icon: Info },
  rule: { label: "pane.mdSlashRule", Icon: Minus },
  image: { label: "pane.mdSlashImage", Icon: ImageIcon },
};

const EMPTY_RECT = { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, toJSON: () => ({}) } as DOMRect;

/** The slash menu under the "/" being typed, and the prompt for an image's path */
export function SlashMenu({ editor, dir }: { editor: Editor; dir: string | null }) {
  const t = useT();
  const [open, setOpen] = useState<SlashOpen | null>(null);
  const [active, setActive] = useState(0);
  const [image, setImage] = useState<{ pos: number; rect: DOMRect } | null>(null);
  const query = open?.query ?? null;
  const items = useMemo(() => (query === null ? [] : matchSlash(query, (id) => t(SLASH[id].label))), [query, t]);
  useEffect(() => setActive(0), [query]);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-row="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  // What the editor's key handler and the anchor read (they outlive renders)
  const live = useRef({ open, items, active, pick: (_id: SlashId) => {} });
  const pick = (id: SlashId) => {
    const o = live.current.open;
    if (!o || !editor.isEditable) return;
    if (id !== "image") {
      applySlash(editor, id, o.range);
      return;
    }
    editor.chain().focus().deleteRange(o.range).run();
    const c = editor.view.coordsAtPos(o.range.from);
    setImage({ pos: o.range.from, rect: new DOMRect(c.left, c.top, 0, c.bottom - c.top) });
  };
  useEffect(() => {
    live.current = { open, items, active, pick };
  });
  const anchor = useRef({
    getBoundingClientRect: () => live.current.open?.rect?.() ?? EMPTY_RECT,
    // Its scrolling ancestors move the menu along with the text
    get contextElement() {
      return editor.isDestroyed ? undefined : editor.view.dom;
    },
  });

  useEffect(() => {
    const storage = (editor.storage as unknown as { slashMenu: SlashStorage }).slashMenu;
    storage.events = {
      show: (o) => {
        live.current.open = o;
        setOpen(o);
      },
      hide: () => {
        live.current.open = null;
        setOpen(null);
      },
      keyDown: (e) => {
        const l = live.current;
        const k = slashKey(e, isImeKey(e));
        if (k === "close") return true;
        if (!k || l.items.length === 0) return false;
        if (k === "pick") l.pick(l.items[Math.min(l.active, l.items.length - 1)]);
        else setActive((l.active + (k === "down" ? 1 : l.items.length - 1)) % l.items.length);
        return true;
      },
    };
    return () => {
      storage.events = null;
    };
  }, [editor]);

  return (
    <>
      <Popover
        open={open !== null}
        onOpenChange={(o) => {
          if (!o && live.current.open) exitSuggestion(editor.view, live.current.open.key);
        }}
      >
        <PopoverAnchor virtualRef={anchor} />
        <PopoverContent
          inset="compact"
          side="bottom"
          align="start"
          sideOffset={4}
          // Typing goes on in the editor. Esc reaches the popover first (and no further), which closes the suggestion
          onOpenAutoFocus={(e) => e.preventDefault()}
          onCloseAutoFocus={(e) => e.preventDefault()}
          className="z-[58] w-56"
        >
          <div ref={listRef} role="listbox" aria-label={t("pane.mdSlashLabel")} className="max-h-72 overflow-y-auto">
            {items.map((id, i) => {
              const { label, Icon } = SLASH[id];
              return (
                <button
                  key={id}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  data-row={i}
                  // mousedown keeps the caret in the editor
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => setActive(i)}
                  onClick={() => pick(id)}
                  className={cn("flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-left text-[13px]", i === active && "bg-accent")}
                >
                  <Icon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 grow truncate">{t(label)}</span>
                  {i === active && <Keys keys={["enter"]} />}
                </button>
              );
            })}
            {items.length === 0 && <p className="m-0 px-1.5 py-1 text-xs text-muted-foreground">{t("pane.mdSlashEmpty")}</p>}
          </div>
        </PopoverContent>
      </Popover>
      {image && (
        <ImagePrompt
          rect={image.rect}
          onDone={(input) => {
            const src = input === null ? null : imageSrcFor(input, dir);
            setImage(null);
            if (src) insertImage(editor, image.pos, src);
            else editor.commands.focus();
          }}
        />
      )}
    </>
  );
}

/** A one-line box for the image's path or URL, where the slash was. ⏎ inserts, esc gives up */
function ImagePrompt({ rect, onDone }: { rect: DOMRect; onDone: (input: string | null) => void }) {
  const t = useT();
  const [value, setValue] = useState("");
  const anchor = useRef({ getBoundingClientRect: () => rect });
  return (
    <Popover open onOpenChange={(o) => !o && onDone(null)}>
      <PopoverAnchor virtualRef={anchor} />
      <PopoverContent inset="compact" side="bottom" align="start" sideOffset={4} onCloseAutoFocus={(e) => e.preventDefault()} className="z-[58] w-80">
        <input
          autoFocus
          value={value}
          aria-label={t("pane.mdImagePrompt")}
          placeholder={t("pane.mdImagePrompt")}
          spellCheck={false}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== "Enter" || isImeKey(e)) return;
            e.preventDefault();
            onDone(value);
          }}
          className="h-8 w-full rounded-md border border-input bg-transparent px-2 font-mono text-xs focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        />
      </PopoverContent>
    </Popover>
  );
}

// ---- Block handle ----

// A stable object: the handle re-registers its plugin when this changes
const HANDLE_POSITION = { placement: "left-start", strategy: "absolute" } as const;

const BLOCK_ACTIONS: { action: BlockAction; label: MessageKey; Icon: LucideIcon; keys?: string[] }[] = [
  { action: "up", label: "pane.mdBlockUp", Icon: ArrowUp, keys: ["cmd", "shift", "up"] },
  { action: "down", label: "pane.mdBlockDown", Icon: ArrowDown, keys: ["cmd", "shift", "down"] },
  { action: "duplicate", label: "pane.mdBlockDuplicate", Icon: Copy },
  { action: "delete", label: "pane.mdBlockDelete", Icon: Trash2 },
];

/** The grip beside the top-level block under the pointer: drag it to move the block, click it for a menu */
export function BlockHandle({ editor }: { editor: Editor }) {
  const t = useT();
  const pos = useRef(-1);
  // The block the open menu acts on
  const [target, setTarget] = useState<number | null>(null);
  const close = () => {
    setTarget(null);
    if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta("lockDragHandle", false).setMeta("hideDragHandle", true));
  };
  const run = (action: BlockAction) => {
    if (target === null || !editor.isEditable) return;
    const tr = blockAction(editor.state, target, action);
    close();
    if (tr) editor.view.dispatch(tr);
    editor.commands.focus();
  };
  return (
    <DragHandle
      editor={editor}
      computePositionConfig={HANDLE_POSITION}
      className="md-drag-handle"
      onNodeChange={({ pos: p }) => {
        pos.current = p;
      }}
    >
      <Popover
        open={target !== null}
        onOpenChange={(o) => {
          if (!o) return close();
          if (pos.current < 0 || !editor.isEditable) return;
          setTarget(blockIndexAt(editor.state.doc, pos.current));
          // The handle stays on this block while its menu is open
          editor.view.dispatch(editor.state.tr.setMeta("lockDragHandle", true));
        }}
      >
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={t("pane.mdBlockMenu")}
            title={t("pane.mdBlockHandle")}
            className="flex h-6 w-5 cursor-grab items-center justify-center rounded-sm text-muted-foreground hover:bg-accent hover:text-foreground active:cursor-grabbing"
          >
            <GripVertical className="size-4" aria-hidden />
          </button>
        </PopoverTrigger>
        <PopoverContent
          inset="compact"
          side="bottom"
          align="start"
          sideOffset={4}
          onCloseAutoFocus={(e) => e.preventDefault()}
          className="z-[58] flex w-48 flex-col"
          role="menu"
          aria-label={t("pane.mdBlockMenu")}
        >
          {BLOCK_ACTIONS.map(({ action, label, Icon, keys }) => (
            <button
              key={action}
              type="button"
              role="menuitem"
              onClick={() => run(action)}
              className="flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-left text-[13px] hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
            >
              <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="grow">{t(label)}</span>
              {keys && <Keys keys={keys} />}
            </button>
          ))}
        </PopoverContent>
      </Popover>
    </DragHandle>
  );
}

// ---- Callout ----

const CALLOUT_ICON: Record<string, LucideIcon> = {
  NOTE: Info,
  TIP: Lightbulb,
  IMPORTANT: MessageSquareWarning,
  WARNING: TriangleAlert,
  CAUTION: OctagonAlert,
};

/** A GitHub alert in the editor: its kind (as written in the Markdown) above its content */
export function EditorCallout({ node, editor, updateAttributes }: NodeViewProps) {
  const t = useT();
  const kind = String(node.attrs.kind ?? "NOTE").toUpperCase();
  const Icon = CALLOUT_ICON[kind] ?? Info;
  return (
    <NodeViewWrapper className="md-callout" data-callout={kind}>
      <div contentEditable={false} className="md-callout-head flex items-center gap-1 select-none">
        <Icon className="size-3.5 text-muted-foreground" aria-hidden />
        <Select
          value={kind}
          onValueChange={(v) => {
            if (editor.isEditable && v !== kind) updateAttributes({ kind: v });
          }}
        >
          <SelectTrigger
            size="sm"
            aria-label={t("pane.mdCalloutKind")}
            className="h-6 gap-1 border-transparent px-1.5 font-mono text-xs text-muted-foreground shadow-none dark:bg-transparent"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="start" sideOffset={4} className="z-[58]">
            {CALLOUT_KINDS.map((k) => (
              <SelectItem key={k} value={k} className="font-mono text-xs">
                {k}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <NodeViewContent />
    </NodeViewWrapper>
  );
}
