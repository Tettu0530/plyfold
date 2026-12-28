// Attachments for the input: paste images (⌘V), drop files onto the pane. Shown before sending; × removes one
import { COMPOSER_FRAME } from "./composerParts";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { FileText, ImageIcon, Paperclip, Plus, X } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { inTauri } from "@/lib/api";
import { fromPath, readImage, type Attached, type AttachmentPreview } from "@/lib/attachments";
import { addDropTarget, dropScopeOf } from "@/lib/drop";
import { openImagePreview, PreviewGroup, useImageSrc, usePreviewGroup } from "../ImagePreview";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { Keys } from "../Keys";
import { useT } from "@/i18n";
import { actionFor } from "@/lib/keymap";
import { currentBindings, useKeys } from "@/state/keys";
import { hasMention } from "@/lib/mention";
import { isImagePath } from "@/lib/paths";

/**
 * onMentionRemoved: called with the path when a chip that came from an @-mention is removed, so the caller can
 * delete "@path" from the text too
 */
export function useAttachments({
  onMentionRemoved,
  scope,
  initialItems,
  disabled = false,
}: { onMentionRemoved?: (path: string) => void; scope?: string; initialItems?: Attached[]; /** Takes no files (the side chat) */ disabled?: boolean } = {}) {
  const t = useT();
  const [items, setItems] = useState<Attached[]>(initialItems ?? []);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const [over, setOver] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(
    () =>
      disabled
        ? undefined
        : addDropTarget({
            // Dropping anywhere in this composer's drop scope attaches to its input
            el: () => dropScopeOf(boxRef.current),
            onOver: setOver,
            onDrop: (paths) => setItems((a) => [...a, ...paths.map(fromPath)]),
          }),
    [disabled],
  );
  const onPaste = (e: React.ClipboardEvent) => {
    if (disabled) return;
    const images = [...e.clipboardData.files].filter((f) => f.type.startsWith("image/"));
    if (images.length === 0) return;
    // If there is text as well, paste the text normally
    if (!e.clipboardData.types.includes("text/plain")) e.preventDefault();
    void Promise.all(images.map(readImage)).then((read) => setItems((a) => [...a, ...read]));
  };
  /** Open the macOS file picker (files and images alike) and attach. Passed as paths, so handled the same as a drop */
  const pick = async () => {
    if (!inTauri || disabled) return;
    const picked = await openDialog({ multiple: true, directory: false, title: t("attach.pickTitle") });
    const paths = picked == null ? [] : Array.isArray(picked) ? picked : [picked];
    if (paths.length) setItems((a) => [...a, ...paths.map(fromPath)]);
  };
  // ⌘U opens the file picker for the focused pane's composer (scope is the pane's session or draft id)
  const pickRef = useRef(pick);
  pickRef.current = pick;
  useEffect(() => {
    if (!scope) return;
    const onKey = (e: KeyboardEvent) => {
      if (actionFor(e, currentBindings()) !== "attach") return;
      const s = useStore.getState();
      if (s.panes[s.focusedPane] !== scope) return;
      e.preventDefault();
      void pickRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [scope]);
  return {
    disabled,
    items,
    over,
    boxRef,
    onPaste,
    pick,
    remove: (key: string) => {
      const gone = itemsRef.current.find((x) => x.key === key);
      setItems((a) => a.filter((x) => x.key !== key));
      if (gone?.mention) onMentionRemoved?.(gone.mention);
    },
    /** Attach a file mentioned as "@mention" in the text, unless it is already attached */
    addMention: (path: string, mention: string) =>
      !disabled && setItems((a) => (a.some((x) => x.wire.kind === "file" && x.wire.path === path) ? a : [...a, { ...fromPath(path), mention }])),
    /** Drop @-mention chips whose "@path" is no longer in the text (chips added other ways stay) */
    syncMentions: (text: string) =>
      setItems((a) => {
        const kept = a.filter((x) => !x.mention || hasMention(text, x.mention));
        return kept.length === a.length ? a : kept;
      }),
    clear: () => setItems([]),
  };
}

type AttachmentsState = ReturnType<typeof useAttachments>;

/** A clickable image thumbnail that opens the large preview */
export function Thumb({ src, name, anchor, className }: { src: string; name: string; anchor: string; className?: string }) {
  const t = useT();
  const el = useRef<HTMLButtonElement | null>(null);
  const getEl = useCallback(() => el.current, []);
  const group = usePreviewGroup(anchor, { src, name, anchor }, getEl);
  return (
    <button
      ref={(node) => {
        el.current = node;
      }}
      type="button"
      aria-label={t("attach.preview", { name })}
      title={name}
      onClick={() => openImagePreview({ src, name, anchor }, group())}
      className="flex cursor-zoom-in rounded-md focus-visible:ring-2 focus-visible:ring-ring"
    >
      <img src={src} alt={name} className={cn("rounded-md border", className)} />
    </button>
  );
}

function Chip({ a, onRemove }: { a: Attached; onRemove: () => void }) {
  const t = useT();
  // Images attached by path get their thumbnail read from the file
  const src = useImageSrc(a.preview);
  const remove = (
    <button
      type="button"
      aria-label={t("attach.removeItem", { name: a.preview.name })}
      onClick={onRemove}
      className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
    >
      <X className="size-3" aria-hidden />
    </button>
  );
  if (src)
    return (
      <span className="relative flex">
        <Thumb src={src} name={a.preview.name} anchor={`img:${a.key}`} className="size-12 object-cover" />
        <span className="absolute -top-1.5 -right-1.5 rounded-md bg-card">{remove}</span>
      </span>
    );
  const Icon = a.preview.kind === "image" ? ImageIcon : FileText;
  return (
    <span
      title={a.wire.kind === "file" ? a.wire.path : a.preview.name}
      className="flex h-7 max-w-48 items-center gap-1.5 rounded-md bg-muted pr-0.5 pl-2 text-xs"
    >
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 truncate">{a.preview.name}</span>
      {remove}
    </span>
  );
}

const MENU_ITEM = "flex h-8 cursor-default items-center gap-2 rounded-md px-2 text-sm outline-none select-none data-[highlighted]:bg-accent";

/** The + beside an input: attachment menu */
export function AddMenu({ att }: { att: AttachmentsState }) {
  const t = useT();
  const attachKeys = useKeys("attach");
  // Where the keys sit in the sentence depends on the language, so split around {keys} and put Keys in between
  const [hintBefore, hintAfter = ""] = t("attach.pasteHint")
    .split("{keys}")
    .map((s) => s.trim());

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          aria-label={t("attach.add")}
          className={cn(
            "relative flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground data-[state=open]:bg-accent data-[state=open]:text-foreground",
          )}
        >
          <Plus className="size-4" aria-hidden />
        </button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          side="top"
          align="start"
          sideOffset={6}
          className={cn("z-[58] flex min-w-56 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground")}
        >
          <DropdownMenu.Item className={MENU_ITEM} onSelect={() => void att.pick()}>
            <Paperclip className="size-3.5 text-muted-foreground" aria-hidden />
            {t("attach.attachFiles")}
            <Keys keys={attachKeys} className="ml-auto pl-4 opacity-70" />
          </DropdownMenu.Item>
          <DropdownMenu.Separator className="my-0.5 h-px bg-border" />
          <p className="flex items-center gap-1.5 px-2 py-1.5 text-xs text-muted-foreground">
            {hintBefore}
            <Keys keys={["cmd", "v"]} />
            {hintAfter}
          </p>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** What is attached, each removable; nothing when nothing is */
export function AttachedChips({ att, className }: { att: AttachmentsState; className?: string }) {
  if (att.items.length === 0) return null;
  return (
    <PreviewGroup>
      <div className={cn("flex flex-wrap items-center gap-2", className)}>
        {att.items.map((a) => (
          <Chip key={a.key} a={a} onRemove={() => att.remove(a.key)} />
        ))}
      </div>
    </PreviewGroup>
  );
}

/**
 * The input's frame: attachments, the text (children), and a row of controls under it. Highlights when a file is dragged
 * over. The controls give up their labels by the frame's own width (@container)
 */
export function AttachBox({
  att,
  head,
  lead,
  tools,
  actions,
  children,
}: {
  att: AttachmentsState;
  /** Above everything in the box */
  head?: React.ReactNode;
  /** Replaces the add button (shell mode puts its own marker there) */
  lead?: React.ReactNode;
  /** Beside the add button, at the start of the row */
  tools?: React.ReactNode;
  /** At the end of the row, the send button last */
  actions: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div ref={att.boxRef} onPaste={att.onPaste} className={cn(COMPOSER_FRAME, att.over && "border-ring bg-accent")}>
      {head}
      <AttachedChips att={att} className="px-2 pt-2.5" />

      <div className="flex flex-col gap-1 p-(--nested-padding)">
        <div className="flex min-w-0 px-1.5 pt-0.5">{children}</div>
        <div
          data-composer-controls
          className="flex min-w-0 items-center gap-1"
          // A click between the controls goes to the text, as a click anywhere in an input does
          onMouseDown={(e) => {
            if ((e.target as HTMLElement).closest("button, [role=menu]")) return;
            e.preventDefault();
            att.boxRef.current?.querySelector("textarea")?.focus({ preventScroll: true });
          }}
        >
          {lead ?? (att.disabled ? null : <AddMenu att={att} />)}
          {tools}
          <span className="grow" />
          {actions}
        </div>
      </div>
    </div>
  );
}

/** Files that went with something sent earlier, by name */
export function AttachedNames({ names }: { names: readonly string[] }) {
  if (names.length === 0) return null;
  return (
    <div className="flex max-w-full flex-wrap gap-2">
      {names.map((name) => (
        <FileName key={name} name={name} image={isImagePath(name)} />
      ))}
    </div>
  );
}

/** Attachments on the user's own message in the transcript */
export function SentAttachments({ items }: { items: AttachmentPreview[] }) {
  // Each list gets its own anchor prefix so thumbnails in different messages don't share an animation origin
  const prefix = useId();
  return (
    <PreviewGroup>
      <div className="flex flex-wrap justify-end gap-2">
        {items.map((a, i) => (
          <SentItem key={i} a={a} anchor={`img:${prefix}:${i}`} />
        ))}
      </div>
    </PreviewGroup>
  );
}

function SentItem({ a, anchor }: { a: AttachmentPreview; anchor: string }) {
  const src = useImageSrc(a);
  if (src) return <Thumb src={src} name={a.name} anchor={anchor} className="max-h-40 max-w-60 rounded-[10px] object-contain" />;
  return <FileName name={a.name} image={a.kind === "image"} />;
}

function FileName({ name, image }: { name: string; image: boolean }) {
  const Icon = image ? ImageIcon : FileText;
  return (
    <span title={name} className="flex h-7 max-w-60 items-center gap-1.5 rounded-md bg-muted px-2 text-xs">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="min-w-0 truncate">{name}</span>
    </span>
  );
}
