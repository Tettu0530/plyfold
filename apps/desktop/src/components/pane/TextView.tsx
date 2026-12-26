import type { TextFile } from "@/lib/types";
import { findInLines, firstMatchFrom, type Mark, MAX_MATCHES, segmentLine } from "@/lib/fileFind";
import { LineTokens } from "@/lib/highlight";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useT } from "@/i18n";
import { useVisible } from "@/lib/visibility";
import { api, inTauri } from "@/lib/api";
import { useVirtualRange } from "@/lib/virtual";
import { MIN_QUERY, spansIn } from "@/state/find";
import { normalizeMath } from "@/lib/math";
import { parentDirOf } from "@/lib/urls";
import { excerptOf } from "@/lib/lineQuote";
import { cn } from "@/lib/utils";
import { FindBar, type PickedLines } from "./FileAsk";
import { OpenElsewhere } from "./FileViewers";
import { Markdown } from "./Markdown";

/** Lines shown at most; a longer file says so (rendering more makes scrolling heavy) */
const MAX_LINES = 5000;

/** Identical file snapshot — returning the previous state avoids re-rendering and preserves scroll/selection */
export const sameTextFile = (a: TextFile | null, b: TextFile) => a !== null && a.text === b.text && a.size === b.size && a.truncated === b.truncated;

/** The find bar's state in a file view: shown, and how many times it was asked for (to focus it again) */
export interface FindRequest {
  open: boolean;
  seq: number;
}

const FILE_ROW_HEIGHT = 20;
const FILE_VIRTUAL_THRESHOLD = 80;
const FILE_BANNER_HEIGHT = 24;
const NO_MARKS: Mark[] = [];

/** Syntax tokens for the lines in view, made as they scroll into view. Null when the file has no grammar */
function useLineTokens(lang: string | null, lines: readonly string[], start: number, end: number, enabled: boolean): LineTokens | null {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const tokens = useMemo(() => (enabled && lang && lines.length > 0 ? new LineTokens(lang, lines, redraw) : null), [enabled, lang, lines]);
  useEffect(() => () => tokens?.dispose(), [tokens]);
  useEffect(() => tokens?.want(start, end), [tokens, start, end]);
  return tokens;
}

export function TextView({
  path,
  rel,
  lang,
  isMarkdown,
  raw,
  line,
  endLine,
  navSeq,
  refreshKey,
  initialFile,
  file: held,
  picked,
  onPick,
  find,
  onCloseFind,
}: {
  path: string;
  rel: string;
  lang: string | null;
  isMarkdown: boolean;
  raw: boolean;
  line?: number;
  endLine?: number;
  navSeq: number;
  refreshKey: number;
  initialFile?: TextFile;
  /** The file as its owner holds it (an editor's unsaved text): not read here. Null while the owner reads it */
  file?: TextFile | null;
  picked: PickedLines | null;
  /** Set when lines can be picked (the file belongs to a session) */
  onPick?: (p: PickedLines | null) => void;
  find: FindRequest;
  onCloseFind: () => void;
}) {
  const t = useT();
  const [read, setFile] = useState<TextFile | null>(initialFile ?? null);
  const file = held !== undefined ? held : read;
  const [error, setError] = useState<string | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  // Bumped on each step through matches, so the same match can be brought into view again
  const [aimSeq, setAimSeq] = useState(0);
  // Where a drag over the line numbers started
  const anchor = useRef<number | null>(null);
  const dragging = useRef(false);
  // Read only what can be seen: a file behind another tab is read when its tab is shown
  const seen = useVisible();

  useEffect(() => {
    if (initialFile !== undefined || held !== undefined || !inTauri || !seen) return;
    let alive = true;
    api.readTextFile(path).then(
      (next) => {
        if (!alive) return;
        setError(null);
        setFile((prev) => (sameTextFile(prev, next) ? prev : next));
      },
      (e) => alive && setError(String(e)),
    );
    return () => {
      alive = false;
    };
  }, [path, initialFile, held, refreshKey, navSeq, seen]);

  useEffect(() => {
    const stop = () => (dragging.current = false);
    window.addEventListener("mouseup", stop);
    return () => window.removeEventListener("mouseup", stop);
  }, []);

  const lines = useMemo(() => (file?.text != null ? file.text.replace(/\r?\n$/, "").split(/\r?\n/) : []), [file]);
  const shown = useMemo(() => (lines.length > MAX_LINES ? lines.slice(0, MAX_LINES) : lines), [lines]);
  const linesCount = useRef(0);
  linesCount.current = lines.length;
  const hasText = file?.text != null;
  const showRich = isMarkdown && !raw;
  const hasBanner = file != null && (file.truncated || lines.length > MAX_LINES);
  const finding = find.open && query !== "";

  const { start, end, topSpacer, bottomSpacer } = useVirtualRange({
    scrollEl,
    count: showRich ? 0 : shown.length,
    itemHeight: FILE_ROW_HEIGHT,
    overscan: 25,
    threshold: FILE_VIRTUAL_THRESHOLD,
    scrollMargin: hasBanner ? FILE_BANNER_HEIGHT : 0,
    initialIndex: line != null ? line - 1 : undefined,
  });
  const tokens = useLineTokens(lang, shown, start, end, !showRich);

  // Matches: across the text lines, or counted in the rendered Markdown (which marks them itself)
  const matches = useMemo(() => (finding && !showRich ? findInLines(shown, query) : []), [finding, showRich, shown, query]);
  const richCount = useMemo(() => (finding && showRich && file?.text ? spansIn(normalizeMath(file.text), query).length : 0), [finding, showRich, file, query]);
  const count = showRich ? richCount : matches.length;
  const current = active < count ? active : -1;
  const marksByLine = useMemo(() => {
    const byLine = new Map<number, Mark[]>();
    matches.forEach((m, i) => {
      const list = byLine.get(m.line) ?? [];
      list.push({ start: m.start, end: m.end, current: i === current });
      byLine.set(m.line, list);
    });
    return byLine;
  }, [matches, current]);

  /** The first line in view, so a new query starts from what is being read */
  const topLine = () => (scrollEl ? Math.max(0, Math.floor((scrollEl.scrollTop - (hasBanner ? FILE_BANNER_HEIGHT : 0)) / FILE_ROW_HEIGHT)) : 0);
  const onQuery = (q: string) => {
    setQuery(q);
    if (!q || showRich) {
      setActive(q ? 0 : -1);
    } else {
      const found = findInLines(shown, q);
      setActive(found.length ? firstMatchFrom(found, topLine()) : -1);
    }
    setAimSeq((n) => n + 1);
  };
  const step = (d: 1 | -1) => {
    if (count === 0) return;
    setActive((i) => (i < 0 || i >= count ? (d === 1 ? 0 : count - 1) : (i + d + count) % count));
    setAimSeq((n) => n + 1);
  };

  // Bring the current match into view: scroll to its line (it may not be rendered yet), then to the mark itself
  useEffect(() => {
    if (!scrollEl || current < 0) return;
    if (!showRich) {
      const m = matches[current];
      if (!m) return;
      const top = (hasBanner ? FILE_BANNER_HEIGHT : 0) + m.line * FILE_ROW_HEIGHT;
      const view = scrollEl.clientHeight || 400;
      if (top < scrollEl.scrollTop || top + FILE_ROW_HEIGHT > scrollEl.scrollTop + view) {
        scrollEl.scrollTop = Math.max(0, Math.round(top - view / 2 + FILE_ROW_HEIGHT / 2));
      }
    }
    const frame = requestAnimationFrame(() => {
      const el = scrollEl.querySelector<HTMLElement>(showRich ? `[data-find-hit="${current}"]` : "[data-find-current]");
      if (typeof el?.scrollIntoView === "function") el.scrollIntoView({ block: showRich ? "center" : "nearest", inline: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aimSeq, current, scrollEl]);

  useEffect(() => {
    if (showRich || line == null || !hasText || !scrollEl) return;
    const shownCount = Math.min(linesCount.current, MAX_LINES);
    if (shownCount === 0) return;
    const targetLine = Math.min(Math.max(1, line), shownCount);
    if (shownCount > FILE_VIRTUAL_THRESHOLD) {
      const topOffset = (hasBanner ? FILE_BANNER_HEIGHT : 0) + (targetLine - 1) * FILE_ROW_HEIGHT;
      const view = scrollEl.clientHeight || 400;
      scrollEl.scrollTop = Math.max(0, Math.round(topOffset - view / 2 + FILE_ROW_HEIGHT / 2));
      return;
    }
    const el = scrollEl.querySelector<HTMLElement>(`[data-line="${targetLine}"]`);
    if (typeof el?.scrollIntoView === "function") el.scrollIntoView({ block: "center" });
  }, [hasText, showRich, line, endLine, navSeq, scrollEl, hasBanner]);

  if (error) return <p className="px-4 py-3 text-xs whitespace-pre-wrap text-error">{t("pane.fileUnreadable", { error })}</p>;
  if (!file) return null;
  if (file.text === null) return <OpenElsewhere path={path} message={t("pane.fileBinary")} />;
  if (file.text === "") return <p className="px-4 py-3 text-xs text-muted-foreground">{t("pane.fileEmpty")}</p>;

  const findBar = find.open && (
    <FindBar
      query={query}
      onQuery={onQuery}
      count={count}
      current={current}
      capped={showRich ? false : count >= MAX_MATCHES}
      tooShort={showRich && query.trim().length < MIN_QUERY}
      onStep={step}
      onClose={() => {
        onCloseFind();
        setQuery("");
        setActive(-1);
        scrollEl?.focus({ preventScroll: true });
      }}
      focusSeq={find.seq}
    />
  );

  if (showRich) {
    return (
      <>
        {findBar}
        <div ref={setScrollEl} tabIndex={0} className="min-h-0 grow overflow-y-auto px-5 py-4 text-[13px] select-text">
          {file.truncated && <p className="mb-3 text-xs text-muted-foreground">{t("pane.fileTruncated")}</p>}
          <div className="mx-auto max-w-3xl">
            <Markdown
              text={file.text}
              base={parentDirOf(path)}
              openRelativeLinks
              needle={finding ? query : undefined}
              activeOccurrence={finding ? current : null}
            />
          </div>
        </div>
      </>
    );
  }

  const digits = String(shown.length).length;
  const hiEnd = endLine ?? line;
  const selection = picked && !picked.side ? picked : null;
  const visible = start === 0 && end === shown.length ? shown : shown.slice(start, end);
  const pickTo = (num: number, extend: boolean) => {
    if (!onPick) return;
    // Shift extends the current selection; with none, it starts one
    if (!extend || anchor.current === null || !selection) anchor.current = num;
    const from = Math.min(anchor.current, num);
    const to = Math.max(anchor.current, num);
    onPick({ path: rel, start: from, end: to, excerpt: excerptOf(shown, from, to), lang });
  };
  return (
    <>
      {findBar}
      <div ref={setScrollEl} tabIndex={0} className="min-h-0 grow overflow-auto py-1 font-mono text-xs leading-5 select-text">
        {hasBanner && (
          <p className="px-4 pb-1 font-sans text-muted-foreground">
            {lines.length > MAX_LINES ? t("pane.fileLines", { count: MAX_LINES }) : t("pane.fileTruncated")}
          </p>
        )}
        <div className="w-max min-w-full">
          {topSpacer > 0 && <div aria-hidden style={{ height: topSpacer }} />}
          {visible.map((l, offset) => {
            const i = start + offset;
            const num = i + 1;
            const highlighted = line != null && hiEnd != null && num >= line && num <= hiEnd;
            const selected = selection !== null && num >= selection.start && num <= selection.end;
            const lineTokens = tokens?.get(i);
            const marks = marksByLine.get(i) ?? NO_MARKS;
            return (
              <div
                key={i}
                data-line={num}
                data-highlighted={highlighted || undefined}
                onMouseEnter={onPick ? () => dragging.current && pickTo(num, true) : undefined}
                className={cn("flex hover:bg-foreground/[0.03]", (highlighted || selected) && "bg-foreground/10 hover:bg-foreground/12")}
              >
                {onPick ? (
                  <button
                    type="button"
                    aria-label={t("pane.selectLine", { number: num })}
                    aria-pressed={selected}
                    onMouseDown={(e) => {
                      if (e.button !== 0) return;
                      e.preventDefault();
                      dragging.current = true;
                      pickTo(num, e.shiftKey);
                    }}
                    onClick={(e) => {
                      // A mouse press was handled on mouse down; this is Enter or Space
                      if (e.detail === 0) pickTo(num, e.shiftKey);
                    }}
                    className={cn(
                      "shrink-0 cursor-pointer pr-3 pl-4 text-right tabular select-none hover:text-foreground focus-visible:bg-accent",
                      highlighted || selected ? "text-foreground" : "text-muted-foreground",
                    )}
                    style={{ width: `${digits + 3}ch` }}
                  >
                    {num}
                  </button>
                ) : (
                  <span
                    className={cn("shrink-0 pr-3 pl-4 text-right tabular select-none", highlighted ? "text-foreground" : "text-muted-foreground")}
                    style={{ width: `${digits + 3}ch` }}
                  >
                    {num}
                  </span>
                )}
                <span className="pr-4 whitespace-pre">{l ? <LineText text={l} tokens={lineTokens} marks={marks} /> : " "}</span>
              </div>
            );
          })}
          {bottomSpacer > 0 && <div aria-hidden style={{ height: bottomSpacer }} />}
        </div>
      </div>
    </>
  );
}

/** A line's text, coloured by its tokens and with its find marks */
function LineText({ text, tokens, marks }: { text: string; tokens: readonly { content: string; color?: string }[] | undefined; marks: readonly Mark[] }) {
  if (!tokens && marks.length === 0) return <>{text}</>;
  return (
    <>
      {segmentLine(text, tokens, marks).map((seg, i) =>
        seg.mark ? (
          <span
            key={i}
            data-find-current={seg.mark === "current" || undefined}
            style={seg.color ? { color: seg.color } : undefined}
            className={cn("rounded-sm bg-foreground/12", seg.mark === "current" && "bg-foreground/35 ring-1 ring-foreground/60")}
          >
            {seg.content}
          </span>
        ) : seg.color ? (
          <span key={i} style={{ color: seg.color }}>
            {seg.content}
          </span>
        ) : (
          seg.content
        ),
      )}
    </>
  );
}
