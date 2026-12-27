// Image preview with keyboard navigation and pinch to zoom.
import { ChevronLeft, ChevronRight } from "lucide-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { create } from "zustand";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import type { AttachmentPreview, ImageRef } from "@/lib/attachments";
import { computerOf } from "@/lib/computerMark";

interface Preview {
  src: string;
  name: string;
  /** Identifies the thumbnail within its group */
  anchor: string;
}

/** The open image, the images it can step through (its group, in page order) */
const usePreview = create<{ current: Preview | null; items: Preview[]; index: number }>(() => ({
  current: null,
  items: [],
  index: 0,
}));
const MAX_ZOOM = 5;

/** Open p large. With items (p among them), ← and → step through them */
export function openImagePreview(p: Preview, items: Preview[] = [p]) {
  const index = Math.max(
    0,
    items.findIndex((i) => i.anchor === p.anchor),
  );
  usePreview.setState({ current: items[index] ?? p, items: items.length ? items : [p], index });
}

/** Move to the previous or next image of the group (stops at the ends).  */
function stepImagePreview(d: number) {
  const { items, index } = usePreview.getState();
  const next = index + d;
  if (next < 0 || next >= items.length) return;
  usePreview.setState({ current: items[next], index: next });
}

// ---- groups: thumbnails in one answer or one message step through each other in the preview

interface Member {
  preview: () => Preview;
  el: () => HTMLElement | null;
}
const Group = createContext<Map<string, Member> | null>(null);

/** Thumbnails inside open as one set in the preview */
export function PreviewGroup({ children }: { children: React.ReactNode }) {
  const [members] = useState(() => new Map<string, Member>());
  return <Group.Provider value={members}>{children}</Group.Provider>;
}

/** For a thumbnail: join the surrounding group, and get the images to open with (its group in page order, or itself) */
export function usePreviewGroup(anchor: string, preview: Preview, el: () => HTMLElement | null): () => Preview[] {
  const members = useContext(Group);
  const latest = useRef(preview);
  latest.current = preview;
  useEffect(() => {
    if (!members) return;
    members.set(anchor, { preview: () => latest.current, el });
    return () => {
      members.delete(anchor);
    };
  }, [members, anchor, el]);
  return () => {
    if (!members) return [latest.current];
    return [...members.values()]
      .filter((m) => m.el())
      .sort((a, b) => (a.el()!.compareDocumentPosition(b.el()!) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1))
      .map((m) => m.preview());
  };
}

function closeImagePreview() {
  // Let go of the group too: its images are data URLs, megabytes each
  usePreview.setState({ current: null, items: [], index: 0 });
}

// ---- thumbnails of images attached by path (dropped or picked) or sent earlier (read from the log): loaded once each

const MAX_IMAGE_CACHE = 8;
const loaded = new Map<string, Promise<string | null>>();
function loadImage(path: string, fresh = false): Promise<string | null> {
  if (fresh) loaded.delete(path);
  return cached(path, () => (inTauri ? api.readImage(path).catch(() => null) : Promise.resolve(null)));
}

/** The most recently used images stay; a failed read is not kept, so it is tried again next time */
function cached(key: string, read: () => Promise<string | null>): Promise<string | null> {
  const existing = loaded.get(key);
  if (existing) {
    loaded.delete(key);
    loaded.set(key, existing);
    return existing;
  }
  const p = read().then((res) => {
    if (res === null && loaded.get(key) === p) loaded.delete(key);
    return res;
  });
  if (loaded.size >= MAX_IMAGE_CACHE) {
    const oldest = loaded.keys().next().value;
    if (oldest !== undefined) loaded.delete(oldest);
  }
  loaded.set(key, p);
  return p;
}

/** An image file's data URL: undefined while loading, null when it cannot be read (or outside the app) */
export function useFileImage(path: string | null, refreshKey = 0): string | null | undefined {
  const [src, setSrc] = useState<{ path: string; src: string | null } | null>(null);
  const loadedKey = useRef<{ path: string; key: number } | null>(null);
  useEffect(() => {
    if (!path) return;
    let alive = true;
    const isRefresh = loadedKey.current?.path === path && loadedKey.current.key !== refreshKey;
    loadedKey.current = { path, key: refreshKey };
    void loadImage(path, isRefresh).then((s) => alive && setSrc((prev) => (prev?.path === path && prev.src === s ? prev : { path, src: s })));
    return () => {
      alive = false;
    };
  }, [path, refreshKey]);
  if (!path) return null;
  return src?.path === path ? src.src : undefined;
}

/** The image's data URL: the one it already has, or read from its path. null while loading or for non-images */
/** An image sent earlier, read from the log (cached with the dropped files, by the same rule) */
export function loadPromptImage(ref: ImageRef): Promise<string | null> {
  return cached(`log:${computerOf(ref.session) ?? ""}:${ref.event}:${ref.index}`, () =>
    inTauri ? api.promptImage(ref.event, ref.index, ref.session).catch(() => null) : Promise.resolve(null),
  );
}

export function useImageSrc(preview: AttachmentPreview): string | null {
  const [src, setSrc] = useState<string | null>(preview.src ?? null);
  const refEvent = preview.ref?.event;
  const refIndex = preview.ref?.index;
  const refSession = preview.ref?.session;
  useEffect(() => {
    if (preview.src || preview.kind !== "image") return;
    const pending =
      refEvent !== undefined && refIndex !== undefined
        ? loadPromptImage({ event: refEvent, index: refIndex, session: refSession })
        : preview.path
          ? loadImage(preview.path)
          : null;
    if (!pending) return;
    let alive = true;
    void pending.then((s) => alive && setSrc(s));
    return () => {
      alive = false;
    };
  }, [preview.src, preview.kind, preview.path, refEvent, refIndex, refSession]);
  return preview.src ?? src;
}

/** Mounted once in the app */
export function ImagePreview() {
  const t = useT();
  const { current, items, index } = usePreview();
  const ref = useRef<HTMLImageElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  const many = items.length > 1;
  useEffect(() => {
    const el = viewport.current;
    const image = ref.current;
    if (!current || !el || !image) return;
    image.style.removeProperty("--preview-width");
    image.style.removeProperty("--preview-zoom");
    el.scrollTo(0, 0);
    let zoom = 1;
    let gestureScale: number | null = null;
    const zoomAt = (factor: number, x: number, y: number) => {
      if (!image.naturalWidth || !Number.isFinite(factor) || factor <= 0) return;
      const next = Math.min(MAX_ZOOM, Math.max(1, zoom * factor));
      if (zoom === next) return;
      const before = image.getBoundingClientRect();
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        const bounds = el.getBoundingClientRect();
        x = bounds.left + el.clientWidth / 2;
        y = bounds.top + el.clientHeight / 2;
      }
      const relativeX = Math.min(1, Math.max(0, (x - before.left) / before.width));
      const relativeY = Math.min(1, Math.max(0, (y - before.top) / before.height));
      zoom = next;
      // Resize the layout box so the enlarged image has a scrollable area.
      image.style.setProperty("--preview-zoom", String(zoom));
      const ratio = image.naturalWidth / image.naturalHeight;
      image.style.setProperty("--preview-width", `calc(${zoom} * min(${image.naturalWidth}px, 100dvw - 5rem, (100dvh - 5rem) * ${ratio}))`);
      const after = image.getBoundingClientRect();
      el.scrollLeft += after.left + relativeX * after.width - x;
      el.scrollTop += after.top + relativeY * after.height - y;
    };
    // WebKit sends gesture events. Chromium sends Ctrl+wheel for a trackpad pinch.
    const start = (event: Event) => {
      event.preventDefault();
      gestureScale = 1;
    };
    const change = (event: Event) => {
      event.preventDefault();
      const { scale, clientX, clientY } = event as MouseEvent & { scale: number };
      if (scale <= 0 || !Number.isFinite(scale)) return;
      zoomAt(scale / (gestureScale ?? 1), clientX, clientY);
      gestureScale = scale;
    };
    const end = (event: Event) => {
      event.preventDefault();
      gestureScale = null;
    };
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
      if (gestureScale !== null) return;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? el.clientHeight : 1;
      zoomAt(Math.exp((-event.deltaY * unit) / 100), event.clientX, event.clientY);
    };
    window.addEventListener("gesturestart", start, { passive: false });
    window.addEventListener("gesturechange", change, { passive: false });
    window.addEventListener("gestureend", end, { passive: false });
    window.addEventListener("wheel", wheel, { passive: false });
    return () => {
      window.removeEventListener("gesturestart", start);
      window.removeEventListener("gesturechange", change);
      window.removeEventListener("gestureend", end);
      window.removeEventListener("wheel", wheel);
    };
  }, [current]);
  useEffect(() => {
    if (!current) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeImagePreview();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        stepImagePreview(e.key === "ArrowLeft" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [current]);
  return (
    current && (
      <>
        <div
          key="backdrop"
          aria-hidden

          onClick={closeImagePreview}
          className="fixed inset-0 z-[54] bg-black/60"
        />
        <div
          key="image"
          ref={viewport}
          role="dialog"
          aria-label={current.name}
          className="fixed inset-0 z-[58] overflow-auto overscroll-contain [overflow-anchor:none] [scrollbar-width:none]"
          onClick={closeImagePreview}
        >
          <div className="relative flex h-max min-h-full w-max min-w-full items-center justify-center p-10">
            <img
              key={index}
              ref={(el) => {
                if (el) ref.current = el;
              }}
              data-image-preview={index}
              src={current.src}
              alt={current.name}
              draggable={false}
              title={t("attach.closePreview")}

              className="h-auto max-w-none shrink-0 cursor-zoom-out rounded-[10px] select-none"
              style={{
                width: "var(--preview-width, auto)",
                // Before the first pinch the image uses its intrinsic size, constrained to fit the viewport.
                maxWidth: "calc((100dvw - 5rem) * var(--preview-zoom, 1))",
                maxHeight: "calc((100dvh - 5rem) * var(--preview-zoom, 1))",
              }}
            />
          </div>
        </div>
        {many && (
          <div
            key="steps"

            className="pointer-events-none fixed inset-0 z-[59] flex items-center justify-between px-3"
          >
            <StepButton label={t("attach.previousImage")} disabled={index === 0} onClick={() => stepImagePreview(-1)}>
              <ChevronLeft className="size-5" aria-hidden />
            </StepButton>
            <span className="absolute bottom-3 left-1/2 -translate-x-1/2 rounded-md bg-black/60 px-2 py-0.5 font-mono text-xs text-muted-foreground tabular">
              {index + 1} / {items.length}
            </span>
            <StepButton label={t("attach.nextImage")} disabled={index === items.length - 1} onClick={() => stepImagePreview(1)}>
              <ChevronRight className="size-5" aria-hidden />
            </StepButton>
          </div>
        )}
      </>
    )
  );
}

function StepButton({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className="pointer-events-auto flex size-9 items-center justify-center rounded-full border bg-card text-muted-foreground shadow-[0_4px_12px_var(--shadow-color)] hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-0"
    >
      {children}
    </button>
  );
}
