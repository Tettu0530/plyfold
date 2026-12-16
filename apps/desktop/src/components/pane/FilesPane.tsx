import {
  ArrowLeft,
  Check,
  ChevronLeft,
  ChevronRight,
  Code,
  Copy,
  Eye,
  FileText,
  ImageIcon,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTopOpen,
  Pencil,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import type { TextFile } from "@/lib/types";
import { fileNameOf, parentDirOf } from "@/lib/urls";
import { cn } from "@/lib/utils";
import { useVisible } from "@/lib/visibility";
import { useVirtualRange } from "@/lib/virtual";
import { touchedFiles, type TouchedFile } from "@/state/paneData";
import { filePathOf, filesSessionOf, useStore } from "@/state/store";
import { isImagePreviewOpen, useFileImage } from "../ImagePreview";
import { Thumb } from "./Attachments";
import { ColumnResizer, NARROW_PX, useColumnWidth, useWidth } from "./columnLayout";
import { Markdown } from "./Markdown";
import { PaneActions } from "./PaneActions";
import { relative } from "./PaneTools";

const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const MARKDOWN = /\.(md|markdown)$/i;
/** Lines shown at most; a longer file says so (rendering more makes scrolling heavy) */
const MAX_LINES = 5000;
const REFRESH_DEBOUNCE_MS = 150;
const FOCUS_DEBOUNCE_MS = 50;

export const isMarkdownPath = (path: string) => MARKDOWN.test(path);

/** Split a path (relative to `base` when inside it) into its file name and parent directory so narrow columns keep the file name readable */
export function splitDisplayPath(path: string, base: string | null): { name: string; dir: string } {
  const rel = relative(path, base);
  return { name: fileNameOf(rel), dir: parentDirOf(rel) ?? "" };
}

/** Identical file snapshot — returning the previous state avoids re-rendering and preserves scroll/selection */
export const sameTextFile = (a: TextFile | null, b: TextFile) => a !== null && a.text === b.text && a.size === b.size && a.truncated === b.truncated;

/** Increments when the file may have changed on disk (agent tool updates or returning to the window). Only while it
 * can be seen: a view behind another tab or in a hidden window re-reads once when it is shown again */
function useFileRefreshKey(version: string | number): number {
  const visible = useVisible();
  const [key, setKey] = useState(0);
  const prevVersion = useRef(version);
  const wasHidden = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const schedule = (delay: number) => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setKey((n) => n + 1);
    }, delay);
  };
  useEffect(() => {
    if (!visible || prevVersion.current === version) return;
    prevVersion.current = version;
    schedule(REFRESH_DEBOUNCE_MS);
  }, [version, visible]);
  useEffect(() => {
    if (!visible) {
      wasHidden.current = true;
      return;
    }
    const bump = () => schedule(FOCUS_DEBOUNCE_MS);
    if (wasHidden.current) {
      wasHidden.current = false;
      bump();
    }
    window.addEventListener("focus", bump);
    return () => {
      window.removeEventListener("focus", bump);
      if (timer.current !== null) {
        clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [visible]);
  return key;
}

/**
 * The files a session read or edited, as a pane beside it (it opens out of the touched-files button).
 * Wide: the list in a resizable column, the picked file's contents beside it. Narrow: the list, then the file in its
 * place. Markdown files toggle between rich and raw views; any file can be opened in the editor or its path copied.
 */
export function FilesPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const sid = filesSessionOf(id);
  const r = useStore((s) => s.records[sid]);
  const toolsKey = useStore((s) => {
    const v = s.sessions[sid];
    return v ? `${v.historyLoaded ? 1 : 0}:${v.transcript.toolsVersion}` : "";
  });
  const focused = useStore((s) => s.focusedPane === index);
  const { focusPane, closeTab } = useStore.getState();
  const pane = useRef<HTMLElement>(null);
  const width = useWidth(pane);
  const narrow = width < NARROW_PX;
  const [columnWidth, setColumnWidth] = useColumnWidth("plyfold.filesColumnWidth");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const sidebarId = useId();
  const files = useMemo(() => {
    void toolsKey;
    const items = useStore.getState().sessions[sid]?.transcript.items;
    return items ? touchedFiles(items) : [];
  }, [sid, toolsKey]);
  const [picked, setPicked] = useState<string | null>(null);
  const [reading, setReading] = useState(false);

  if (!r) {
    return (
      <section ref={pane} className="flex min-w-0 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
        <p>{t("diff.sessionGone")}</p>
        <button type="button" onClick={() => closeTab(index, id)} className="rounded-md px-2 py-1 hover:bg-accent hover:text-foreground">
          {t("pane.closePane")}
        </button>
      </section>
    );
  }
  const base = r.worktree_path ?? r.repo_path;
  const current = files.find((f) => f.path === picked) ?? files[0];
  const pick = (f: TouchedFile) => {
    setPicked(f.path);
    if (narrow) setReading(true);
  };
  const at = current ? files.findIndex((f) => f.path === current.path) : -1;
  // Previous or next file in the list (stops at the ends)
  const step = (d: number) => {
    const next = files[at + d];
    if (next) setPicked(next.path);
  };
  const stepping = { index: at, count: files.length, onStep: step };
  const sidebarLabel = t(sidebarOpen ? "pane.hideFileList" : "pane.showFileList");

  const list = (
    <FileList
      files={files}
      base={base}
      sel={narrow ? null : (current?.path ?? null)}
      onPick={pick}
      onMove={(d) => {
        const i = files.findIndex((f) => f.path === current?.path);
        const next = files[Math.min(files.length - 1, Math.max(0, i + d))];
        if (next) setPicked(next.path);
      }}
    />
  );

  return (
    <section
      ref={pane}
      aria-label={t("pane.filesOf", { title: r.title })}
      onMouseDown={() => focusPane(index)}
      className={cn("@container flex min-w-0 flex-col", focused && "bg-white/[0.01]")}
    >
      {focused && (!narrow || reading) && <StepKeys onStep={step} />}
      <PaneActions slot={index} id={id}>
        {files.length > 0 && <span className="shrink-0 px-1 font-mono text-xs text-muted-foreground tabular">{files.length}</span>}
        {!narrow && files.length > 0 && (
          <button
            type="button"
            aria-label={sidebarLabel}
            title={sidebarLabel}
            aria-expanded={sidebarOpen}
            aria-controls={sidebarId}
            onClick={() => setSidebarOpen((open) => !open)}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {sidebarOpen ? <PanelLeftClose className="size-3.5" aria-hidden /> : <PanelLeftOpen className="size-3.5" aria-hidden />}
          </button>
        )}
      </PaneActions>

      {files.length === 0 ? (
        <p className="p-4 text-xs text-muted-foreground">{t("pane.filesEmpty")}</p>
      ) : narrow ? (
        reading && current ? (
          <FileView path={current.path} base={base} refreshVersion={`${toolsKey}:${r.status}`} onBack={() => setReading(false)} {...stepping} />
        ) : (
          <div className="flex min-h-0 grow flex-col overflow-y-auto pt-2">{list}</div>
        )
      ) : (
        <div className="flex min-h-0 grow">
          <div
            id={sidebarId}
            hidden={!sidebarOpen}
            className={cn("relative shrink-0", sidebarOpen && "flex")}
            style={{ width: Math.min(columnWidth, Math.round(width * 0.6)) }}
          >
            <aside aria-label={t("pane.files")} className="flex min-w-0 grow flex-col overflow-y-auto border-r pt-2">
              {list}
            </aside>
            <ColumnResizer width={columnWidth} onChange={setColumnWidth} />
          </div>
          <div className="flex min-w-0 grow flex-col">
            {current ? <FileView path={current.path} base={base} refreshVersion={`${toolsKey}:${r.status}`} {...stepping} /> : null}
          </div>
        </div>
      )}
    </section>
  );
}

/** Compact touched-files browser embedded inside a session's right subpanel (list ⇔ file viewer). */
export function SessionFilesPanel({ sessionId }: { sessionId: string }) {
  const t = useT();
  const r = useStore((s) => s.records[sessionId]);
  const toolsKey = useStore((s) => {
    const v = s.sessions[sessionId];
    return v ? `${v.historyLoaded ? 1 : 0}:${v.transcript.toolsVersion}` : "";
  });
  const files = useMemo(() => {
    void toolsKey;
    const items = useStore.getState().sessions[sessionId]?.transcript.items;
    return items ? touchedFiles(items) : [];
  }, [sessionId, toolsKey]);
  const [picked, setPicked] = useState<string | null>(null);
  const [reading, setReading] = useState(false);

  if (!r) return null;
  if (files.length === 0) {
    return <p className="p-4 text-xs text-muted-foreground">{t("pane.filesEmpty")}</p>;
  }
  const base = r.worktree_path ?? r.repo_path;
  const current = files.find((f) => f.path === picked) ?? files[0];
  const at = current ? files.findIndex((f) => f.path === current.path) : -1;
  const step = (d: number) => {
    const next = files[at + d];
    if (next) setPicked(next.path);
  };

  if (reading && current) {
    return (
      <div className="flex min-h-0 grow flex-col">
        <FileView
          path={current.path}
          base={base}
          refreshVersion={`${toolsKey}:${r.status}`}
          onBack={() => setReading(false)}
          index={at}
          count={files.length}
          onStep={step}
        />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 grow flex-col overflow-y-auto pt-2">
      <FileList
        files={files}
        base={base}
        sel={null}
        onPick={(f) => {
          setPicked(f.path);
          setReading(true);
        }}
        onMove={(d) => {
          const i = files.findIndex((f) => f.path === current?.path);
          const next = files[Math.min(files.length - 1, Math.max(0, i + d))];
          if (next) setPicked(next.path);
        }}
      />
    </div>
  );
}

/** A single local file opened from a `file://` link, sharing the same viewer as the touched-files pane */
export function FilePane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const page = useStore((s) => s.filePages[id]);
  const focused = useStore((s) => s.focusedPane === index);
  const refreshVersion = useStore((s) => {
    let tools = 0;
    let busy = 0;
    for (const sid in s.sessions) {
      const v = s.sessions[sid];
      tools += v.transcript.toolsVersion;
      if (v.record.status === "working") busy += 1;
    }
    return `${tools}:${busy}`;
  });
  const focusPane = useStore.getState().focusPane;
  const path = page?.path ?? filePathOf(id);
  return (
    <section
      aria-label={t("pane.fileLabel", { name: fileNameOf(path) })}
      onMouseDown={() => focusPane(index)}
      className={cn("@container flex min-w-0 flex-col", focused && "bg-white/[0.01]")}
    >
      <FileView path={path} base={null} line={page?.line} endLine={page?.endLine} navSeq={page?.navSeq ?? 0} refreshVersion={refreshVersion} />
    </section>
  );
}

export function FileList({
  files,
  base,
  sel,
  onPick,
  onMove,
}: {
  files: TouchedFile[];
  base: string | null;
  sel: string | null;
  onPick: (f: TouchedFile) => void;
  onMove: (d: number) => void;
}) {
  const t = useT();
  return (
    <div
      role="listbox"
      aria-label={t("pane.files")}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (sel !== null && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
          e.preventDefault();
          onMove(e.key === "ArrowDown" ? 1 : -1);
        }
      }}
      className="flex flex-col gap-0.5 px-2 pb-2 outline-none"
    >
      {files.map((f) => {
        const { name, dir } = splitDisplayPath(f.path, base);
        return (
          <button
            key={f.path}
            type="button"
            role="option"
            aria-selected={f.path === sel}
            title={f.path}
            onClick={() => onPick(f)}
            className={cn("flex h-7 w-full shrink-0 items-center gap-2 rounded-lg px-2 text-left hover:bg-accent", f.path === sel && "bg-muted")}
          >
            {f.edited ? (
              <Pencil className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("pane.fileEdited")} />
            ) : IMAGE.test(f.path) ? (
              <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("pane.fileRead")} />
            ) : (
              <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("pane.fileRead")} />
            )}
            <span className="flex min-w-0 grow items-baseline gap-1.5 font-mono text-xs">
              <span className="max-w-full shrink-0 truncate">{name}</span>
              {dir && <span className="min-w-0 truncate text-muted-foreground">{dir}</span>}
            </span>
            {f.count > 1 && <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">{f.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** ← and → step through the files while this pane is focused, unless typing or the image preview has them */
function StepKeys({ onStep }: { onStep: (d: number) => void }) {
  const latest = useRef(onStep);
  latest.current = onStep;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.key !== "ArrowLeft" && e.key !== "ArrowRight") || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest("input, textarea, [contenteditable=true]") || isImagePreviewOpen()) return;
      // Text selected in the file: the arrows are left alone
      if (window.getSelection()?.toString()) return;
      e.preventDefault();
      latest.current(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return null;
}

/** One file: its path and actions, then an image, rendered Markdown (with rich/raw toggle), or text with line numbers. */
export function FileView({
  path,
  base,
  onBack,
  index = 0,
  count = 1,
  onStep,
  line,
  endLine,
  navSeq = 0,
  refreshVersion = 0,
  initialFile,
}: {
  path: string;
  base: string | null;
  onBack?: () => void;
  index?: number;
  count?: number;
  onStep?: (d: number) => void;
  line?: number;
  endLine?: number;
  navSeq?: number;
  /** External change signal (e.g. session tool version) that triggers a debounced re-read */
  refreshVersion?: string | number;
  /** Optional preloaded file content (used by tests) */
  initialFile?: TextFile;
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const image = IMAGE.test(path);
  const markdown = !image && isMarkdownPath(path);
  const refreshKey = useFileRefreshKey(refreshVersion);
  // Markdown opens in rich view by default unless jumping to a specific `#L...` line anchor
  const [raw, setRaw] = useState(() => line != null);
  useEffect(() => {
    setCopied(false);
    setError(null);
    setRaw(line != null);
  }, [path, line, navSeq]);
  const act = (p: Promise<unknown>) => void p.catch((e) => setError(String(e)));
  const { name, dir } = splitDisplayPath(path, base);
  return (
    <div className="flex min-h-0 min-w-0 grow flex-col">
      <div className="flex h-10 shrink-0 items-center gap-1 border-b px-2">
        {onBack && (
          <button
            type="button"
            onClick={onBack}
            className="flex h-7 shrink-0 items-center gap-1 rounded-md pr-2 pl-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <ArrowLeft className="size-3.5" aria-hidden />
            {t("diff.backToFiles")}
          </button>
        )}
        <span className={cn("flex min-w-0 items-baseline gap-1.5 font-mono text-xs", !onBack && "pl-2")} title={path}>
          <span className="max-w-full shrink-0 truncate">
            {name}
            {line != null && <span className="text-muted-foreground">:{endLine && endLine > line ? `${line}–${endLine}` : line}</span>}
          </span>
          {dir && <span className="min-w-0 truncate text-muted-foreground">{dir}</span>}
        </span>
        <span className="grow" />
        {count > 1 && onStep && (
          <span className="flex shrink-0 items-center">
            <Action label={t("pane.previousFile")} disabled={index <= 0} onClick={() => onStep(-1)}>
              <ChevronLeft className="size-3.5" aria-hidden />
            </Action>
            <span className="px-0.5 font-mono text-xs text-muted-foreground tabular">
              {index + 1} / {count}
            </span>
            <Action label={t("pane.nextFile")} disabled={index >= count - 1} onClick={() => onStep(1)}>
              <ChevronRight className="size-3.5" aria-hidden />
            </Action>
          </span>
        )}
        {markdown && (
          <Action label={t(raw ? "pane.showRich" : "pane.showRaw")} pressed={raw} onClick={() => setRaw((v) => !v)}>
            {raw ? <Eye className="size-3.5" aria-hidden /> : <Code className="size-3.5" aria-hidden />}
          </Action>
        )}
        {inTauri && (
          <Action label={t("pane.openFile")} onClick={() => act(api.openFileInEditor(path))}>
            <PanelTopOpen className="size-3.5" aria-hidden />
          </Action>
        )}
        <Action
          label={copied ? t("pane.pathCopied") : t("pane.copyPath")}
          onClick={() =>
            act(
              navigator.clipboard.writeText(path).then(() => {
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
              }),
            )
          }
        >
          {copied ? <Check className="size-3.5" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
        </Action>
      </div>
      {error && <p className="px-4 pt-3 text-xs whitespace-pre-wrap text-error">{error}</p>}
      {image ? (
        <ImageView path={path} refreshKey={refreshKey} />
      ) : (
        <TextView
          key={path}
          path={path}
          isMarkdown={markdown}
          raw={raw}
          line={line}
          endLine={endLine}
          navSeq={navSeq}
          refreshKey={refreshKey}
          initialFile={initialFile}
        />
      )}
    </div>
  );
}

function Action({
  label,
  onClick,
  disabled,
  pressed,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  pressed?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-pressed={pressed}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
    >
      {children}
    </button>
  );
}

function ImageView({ path, refreshKey }: { path: string; refreshKey: number }) {
  const t = useT();
  const src = useFileImage(path, refreshKey);
  return (
    <div className="flex min-h-0 grow items-center justify-center overflow-auto p-6">
      {src ? (
        <Thumb src={src} name={fileNameOf(path)} anchor={`files-img:${path}`} className="max-h-[70vh] max-w-full object-contain" />
      ) : src === null ? (
        <p className="text-xs text-muted-foreground">{t("pane.fileUnreadable", { error: path })}</p>
      ) : null}
    </div>
  );
}

const FILE_ROW_HEIGHT = 20;
const FILE_VIRTUAL_THRESHOLD = 80;
const FILE_BANNER_HEIGHT = 24;

function TextView({
  path,
  isMarkdown,
  raw,
  line,
  endLine,
  navSeq,
  refreshKey,
  initialFile,
}: {
  path: string;
  isMarkdown: boolean;
  raw: boolean;
  line?: number;
  endLine?: number;
  navSeq: number;
  refreshKey: number;
  initialFile?: TextFile;
}) {
  const t = useT();
  const [file, setFile] = useState<TextFile | null>(initialFile ?? null);
  const [error, setError] = useState<string | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  // Read only what can be seen: a file behind another tab is read when its tab is shown
  const seen = useVisible();

  useEffect(() => {
    if (initialFile !== undefined || !inTauri || !seen) return;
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
  }, [path, initialFile, refreshKey, navSeq, seen]);

  const lines = useMemo(() => (file?.text != null ? file.text.replace(/\r?\n$/, "").split(/\r?\n/) : []), [file]);
  const shown = useMemo(() => (lines.length > MAX_LINES ? lines.slice(0, MAX_LINES) : lines), [lines]);
  const linesCount = useRef(0);
  linesCount.current = lines.length;
  const hasText = file?.text != null;
  const showRich = isMarkdown && !raw;
  const hasBanner = file != null && (file.truncated || lines.length > MAX_LINES);

  const { start, end, topSpacer, bottomSpacer } = useVirtualRange({
    scrollEl,
    count: showRich ? 0 : shown.length,
    itemHeight: FILE_ROW_HEIGHT,
    overscan: 25,
    threshold: FILE_VIRTUAL_THRESHOLD,
    scrollMargin: hasBanner ? FILE_BANNER_HEIGHT : 0,
    initialIndex: line != null ? line - 1 : undefined,
  });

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
  if (file.text === null) return <p className="px-4 py-3 text-xs text-muted-foreground">{t("pane.fileBinary")}</p>;
  if (file.text === "") return <p className="px-4 py-3 text-xs text-muted-foreground">{t("pane.fileEmpty")}</p>;

  if (showRich) {
    return (
      <div className="min-h-0 grow overflow-y-auto px-5 py-4 text-[13px] select-text">
        {file.truncated && <p className="mb-3 text-xs text-muted-foreground">{t("pane.fileTruncated")}</p>}
        <div className="mx-auto max-w-3xl">
          <Markdown text={file.text} base={parentDirOf(path)} openRelativeLinks />
        </div>
      </div>
    );
  }

  const digits = String(shown.length).length;
  const hiEnd = endLine ?? line;
  const visible = start === 0 && end === shown.length ? shown : shown.slice(start, end);
  return (
    <div ref={setScrollEl} className="min-h-0 grow overflow-auto py-1 font-mono text-xs leading-5 select-text">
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
          return (
            <div
              key={i}
              data-line={num}
              data-highlighted={highlighted || undefined}
              className={cn("flex hover:bg-white/[0.02]", highlighted && "bg-foreground/10 hover:bg-foreground/12")}
            >
              <span
                className={cn("shrink-0 pr-3 pl-4 text-right tabular select-none", highlighted ? "text-foreground" : "text-muted-foreground")}
                style={{ width: `${digits + 3}ch` }}
              >
                {num}
              </span>
              <span className="pr-4 whitespace-pre">{l || " "}</span>
            </div>
          );
        })}
        {bottomSpacer > 0 && <div aria-hidden style={{ height: bottomSpacer }} />}
      </div>
    </div>
  );
}
