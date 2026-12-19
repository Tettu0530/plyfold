import { useEffect, useLayoutEffect, useRef, useState } from "react";

// New text fades in from nothing, long enough that the chunks run together into one soft wave instead of appearing
// word by word
const FADE_MS = 400;
// Updates normally arrive in 40 ms batches. Bound the number of spans even if updates are flushed more often.
const MAX_BATCHES = 16;

interface Batch {
  from: number;
  to: number;
  startedAt: number;
}

interface Snapshot {
  source: string;
  streaming: boolean | undefined;
  batches: Batch[];
}

export function useStreamingFade(source: string, streaming: boolean | undefined, enabled: boolean): Batch[] {
  const previous = useRef<Snapshot | null>(null);
  const [, expire] = useState(0);
  const now = performance.now();
  const last = previous.current;
  // Closing a Markdown construct can rewrite the normalized source. Old offsets then no longer describe the output.
  const append = enabled && (!last || source.startsWith(last.source));
  const batches = append ? (last?.batches.filter(({ startedAt }) => now - startedAt < FADE_MS) ?? []) : [];
  const from = last?.source.length ?? 0;
  if (append && (streaming || last?.streaming) && source.length > from) {
    batches.push({ from, to: source.length, startedAt: now });
    if (batches.length > MAX_BATCHES) batches.shift();
  }
  useLayoutEffect(() => {
    previous.current = { source, streaming, batches };
  });

  // Keep the last fade through the end of the turn, then return to plain text once it has settled.
  const lastStart = batches.at(-1)?.startedAt;
  useEffect(() => {
    if (lastStart === undefined) return;
    const timer = setTimeout(() => expire((version) => version + 1), Math.max(1, lastStart + FADE_MS - performance.now() + 1));
    return () => clearTimeout(timer);
  }, [lastStart]);
  return batches;
}

export function FadingText({ startedAt, children }: { startedAt: number; children: React.ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const elapsed = performance.now() - startedAt;
    if (elapsed >= FADE_MS) return;
    const fade = ref.current?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: FADE_MS, easing: "ease-out" });
    if (fade) fade.currentTime = Math.max(0, elapsed);
    return () => fade?.cancel();
  }, [startedAt]);
  return (
    <span ref={ref} data-stream-fade>
      {children}
    </span>
  );
}

interface Position {
  start: { offset?: number };
  end: { offset?: number };
}

export interface FadeNode {
  type: string;
  tagName?: string;
  value?: string;
  children?: FadeNode[];
  properties?: Record<string, unknown>;
  position?: Position;
}

/** Wrap text at the incoming chunk boundaries without changing the Markdown or the text content. */
export function markStreamingText(tree: FadeNode, source: string, batches: Batch[]) {
  const oldest = batches[0].from;
  const wrap = (value: string, startedAt: number): FadeNode => ({
    type: "element",
    tagName: "mark",
    properties: { dataStreamStart: startedAt },
    children: [{ type: "text", value }],
  });

  const textParts = (child: FadeNode, parent: FadeNode): FadeNode[] => {
    const value = child.value ?? "";
    const position = child.position ?? (parent.tagName === "code" ? parent.position : undefined);
    const start = position?.start.offset;
    const end = position?.end.offset;
    if (!value.trim() || start === undefined || end === undefined || end <= oldest) return [child];
    let from = start;
    let length = value.length;
    const raw = source.slice(start, end);
    if (raw !== value) {
      if (parent.tagName === "code") {
        // Code blocks include their fences in the position and supply an extra terminating newline.
        const literal = value.replace(/\n$/, "");
        const offset = raw.lastIndexOf(literal);
        if (offset < 0) return [child];
        from += offset;
        length = literal.length;
      } else {
        const fresh = batches.find((batch) => start >= batch.from && end <= batch.to);
        if (fresh) return [wrap(value, fresh.startedAt)];
        // Escapes or entities earlier in the same text node can shift the rendered offsets.
        // Match the unchanged suffix so appended text after those escapes can still fade.
        let suffix = 0;
        while (suffix < raw.length && suffix < value.length && raw[raw.length - suffix - 1] === value[value.length - suffix - 1]) suffix++;
        from = end - suffix;
        length = suffix;
      }
    }
    const out: FadeNode[] = [];
    const at = (offset: number) => (parent.tagName === "code" ? offset - from : value.length - length + offset - from);
    let cursor = 0;
    for (const batch of batches) {
      const begin = Math.max(from, batch.from);
      const finish = Math.min(from + length, batch.to);
      if (begin >= finish) continue;
      if (at(begin) > cursor) out.push({ type: "text", value: value.slice(cursor, at(begin)) });
      out.push(wrap(value.slice(at(begin), at(finish)), batch.startedAt));
      cursor = at(finish);
    }
    if (!out.length) return [child];
    if (cursor < value.length) out.push({ type: "text", value: value.slice(cursor) });
    return out;
  };

  const walk = (node: FadeNode) => {
    if (!node.children || (node.position?.end.offset ?? Infinity) <= oldest) return;
    // KaTeX's generated spans have no source offsets.
    if (node.tagName === "span" && !node.position) return;
    node.children = node.children.flatMap((child) => {
      if (child.type === "text") return textParts(child, node);
      walk(child);
      return [child];
    });
  };
  walk(tree);
}

/** Lines a streaming answer gains: paragraphs, list items, headings and other blocks that start below where it ended */
const NEW_LINE_BLOCKS = "p, li, h3, h4, h5, h6, blockquote, hr, table, .katex-display, :scope > div";
const LINE_FADE_MS = 320;

/**
 * While `active`, a block that appears below the answer's previous end rises a few pixels into place (its text fades in
 * on its own), so a new line arrives softly instead of popping in. Runs on the answer's growth, before the frame is painted; blocks that were
 * only redrawn in place (a finished block taking over from the streaming tail) sit above the old end and stay as they are
 */
export function useNewLineFade(ref: React.RefObject<HTMLElement | null>, active: boolean) {
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root || !active || typeof ResizeObserver === "undefined") return;
    let end = root.getBoundingClientRect().height;
    const faded = new WeakSet<Element>();
    const ro = new ResizeObserver(() => {
      const box = root.getBoundingClientRect();
      const height = box.height;
      if (height > end + 1) {
        const fresh: Element[] = [];
        for (const el of root.querySelectorAll(NEW_LINE_BLOCKS)) {
          if (faded.has(el) || el.getBoundingClientRect().top - box.top < end - 2) continue;
          // The outermost new block carries the fade; one inside it would fade twice
          if (fresh.some((outer) => outer.contains(el))) continue;
          fresh.push(el);
        }
        for (const el of fresh) {
          faded.add(el);
          el.animate?.([{ transform: "translateY(6px)" }, { transform: "none" }], {
            duration: LINE_FADE_MS,
            easing: "ease-out",
          });
        }
      }
      end = height;
    });
    ro.observe(root);
    return () => ro.disconnect();
  }, [ref, active]);
}
