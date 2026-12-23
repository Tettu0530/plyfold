// A text file's source, editable: a plain textarea (no wrapping) beside line numbers. In a session's view the numbers
// pick lines to ask the agent about, as in the read-only view.
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { excerptOf } from "@/lib/lineQuote";
import { cn } from "@/lib/utils";
import type { PickedLines } from "./FileAsk";

const ROW = 20;
const PAD = 4;

/** Where line `line` (1-based) starts in `text`, and where it ends */
export function lineRange(text: string, line: number, endLine = line): { start: number; end: number } {
  let start = 0;
  for (let n = 1; n < line; n++) {
    const nl = text.indexOf("\n", start);
    if (nl < 0) return { start: text.length, end: text.length };
    start = nl + 1;
  }
  let end = start;
  for (let n = line; n <= endLine; n++) {
    const nl = text.indexOf("\n", end);
    if (nl < 0) return { start, end: text.length };
    end = n === endLine ? nl : nl + 1;
  }
  return { start, end };
}

const countLines = (text: string) => {
  let n = 1;
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) n++;
  return n;
};

export function SourceEditor({
  text,
  seq,
  readOnly,
  label,
  rel,
  lang,
  line,
  endLine,
  picked,
  onPick,
  onEdit,
  onBlur,
}: {
  text: string;
  /** Changes when `text` was replaced from outside and should be taken up again */
  seq: number;
  readOnly: boolean;
  label: string;
  rel: string;
  lang: string | null;
  line?: number;
  endLine?: number;
  picked: PickedLines | null;
  onPick?: (p: PickedLines | null) => void;
  onEdit: (read: () => string) => void;
  onBlur: () => void;
}) {
  const t = useT();
  const area = useRef<HTMLTextAreaElement>(null);
  const [lines, setLines] = useState(() => countLines(text));
  const [view, setView] = useState({ top: 0, height: 600 });
  const anchor = useRef<number | null>(null);
  const dragging = useRef(false);
  const shownSeq = useRef<number | null>(null);

  // Take up the text when it was replaced (first mount, an outside change), keeping the place
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || shownSeq.current === seq) return;
    const first = shownSeq.current === null;
    shownSeq.current = seq;
    const { scrollTop, selectionStart, selectionEnd } = el;
    el.value = text;
    setLines(countLines(text));
    if (first) return;
    el.scrollTop = scrollTop;
    el.setSelectionRange(Math.min(selectionStart, text.length), Math.min(selectionEnd, text.length));
  }, [seq, text]);

  // Bring the line asked for into view and select it
  useEffect(() => {
    const el = area.current;
    if (!el || line == null) return;
    const { start, end } = lineRange(el.value, line, endLine ?? line);
    el.setSelectionRange(start, end);
    el.scrollTop = Math.max(0, (line - 1) * ROW - el.clientHeight / 2);
    el.focus({ preventScroll: true });
  }, [line, endLine]);

  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const measure = () => setView({ top: el.scrollTop, height: el.clientHeight || 600 });
    measure();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    ro?.observe(el);
    return () => ro?.disconnect();
  }, []);

  useEffect(() => {
    const stop = () => (dragging.current = false);
    window.addEventListener("mouseup", stop);
    return () => window.removeEventListener("mouseup", stop);
  }, []);

  const selection = picked && !picked.side ? picked : null;
  const pickTo = (num: number, extend: boolean) => {
    const el = area.current;
    if (!onPick || !el) return;
    if (!extend || anchor.current === null || !selection) anchor.current = num;
    const from = Math.min(anchor.current, num);
    const to = Math.max(anchor.current, num);
    onPick({ path: rel, start: from, end: to, excerpt: excerptOf(el.value.split("\n"), from, to), lang });
  };

  const digits = String(lines).length;
  const first = Math.max(0, Math.floor((view.top - PAD) / ROW) - 5);
  const last = Math.min(lines, Math.ceil((view.top + view.height) / ROW) + 5);
  const numbers: number[] = [];
  for (let n = first + 1; n <= last; n++) numbers.push(n);

  return (
    <div className="flex min-h-0 grow font-mono text-xs leading-5">
      <div aria-hidden={!onPick} className="relative shrink-0 overflow-hidden select-none" style={{ width: `${digits + 3}ch` }}>
        {numbers.map((num) => {
          const selected = selection !== null && num >= selection.start && num <= selection.end;
          const style = { top: PAD + (num - 1) * ROW - view.top, height: ROW };
          const cls = cn("absolute inset-x-0 pr-3 pl-4 text-right tabular", selected ? "bg-foreground/10 text-foreground" : "text-muted-foreground");
          return onPick ? (
            <button
              key={num}
              type="button"
              aria-label={t("pane.selectLine", { number: num })}
              aria-pressed={selected}
              onMouseDown={(e) => {
                if (e.button !== 0) return;
                e.preventDefault();
                dragging.current = true;
                pickTo(num, e.shiftKey);
              }}
              onMouseEnter={() => dragging.current && pickTo(num, true)}
              onClick={(e) => {
                if (e.detail === 0) pickTo(num, e.shiftKey);
              }}
              className={cn(cls, "cursor-pointer hover:text-foreground focus-visible:bg-accent")}
              style={style}
            >
              {num}
            </button>
          ) : (
            <span key={num} className={cls} style={style}>
              {num}
            </span>
          );
        })}
      </div>
      <textarea
        ref={area}
        aria-label={label}
        defaultValue={text}
        readOnly={readOnly}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap="off"
        onScroll={(e) => {
          const el = e.currentTarget;
          setView({ top: el.scrollTop, height: el.clientHeight || 600 });
        }}
        onInput={(e) => {
          const el = e.currentTarget;
          setLines(countLines(el.value));
          onEdit(() => el.value);
        }}
        onBlur={onBlur}
        className="min-h-0 grow resize-none overflow-auto bg-transparent py-1 pr-4 leading-5 whitespace-pre text-foreground outline-none read-only:text-muted-foreground"
        style={{ tabSize: 4 }}
      />
    </div>
  );
}
