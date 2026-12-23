import { ArrowLeft, Check, ChevronLeft, ChevronRight, Code, Copy, Eye, PanelLeftClose, PanelLeftOpen, PanelTopOpen } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { isImagePath } from "@/lib/paths";
import { parsePatch } from "@/lib/patch";
import type { GitFileState, TextFile } from "@/lib/types";
import { fileNameOf, parentDirOf } from "@/lib/urls";
import { cn } from "@/lib/utils";
import { useVisible } from "@/lib/visibility";
import { useVirtualRange } from "@/lib/virtual";
import { filePathOf, filesSessionOf, useStore } from "@/state/store";
import { joinPath } from "@/state/recentFiles";
import { useFileImage } from "../ImagePreview";
import { Thumb } from "./Attachments";
import { ColumnResizer, NARROW_PX, useColumnWidth, useWidth } from "./columnLayout";
import { FileExplorer } from "./FileExplorer";
import { Unified } from "../PatchLines";
import { Segmented } from "../Segmented";
import { Markdown } from "./Markdown";
import { PaneActions } from "./PaneActions";
import { relative } from "./PaneTools";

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

/** The file opened from the explorer, with its change when it has one */
interface Opened {
  rel: string;
  state: GitFileState | null;
}

/** A session's change marker for the explorer: tools ran, or the session's status moved */
function useSessionRefresh(sid: string): string {
  return useStore((s) => {
    const v = s.sessions[sid];
    return v ? `${v.historyLoaded ? 1 : 0}:${v.transcript.toolsVersion}:${v.record.status}` : "";
  });
}

function openedView(base: string, opened: Opened, refreshVersion: string, onBack?: () => void) {
  const path = `${base.replace(/[\\/]+$/, "")}/${opened.rel}`;
  return (
    <FileView
      key={opened.rel}
      path={path}
      base={base}
      refreshVersion={refreshVersion}
      onBack={onBack}
      change={opened.state ? { root: base, rel: opened.rel, state: opened.state } : undefined}
    />
  );
}

/**
 * A session's working folder as a pane beside it: the file explorer in a resizable column, the opened file beside it.
 * Narrow: the explorer, then the file in its place.
 */
export function FilesPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const sid = filesSessionOf(id);
  const r = useStore((s) => s.records[sid]);
  const refreshVersion = useSessionRefresh(sid);
  const focused = useStore((s) => s.focusedPane === index);
  const { focusPane, closeTab } = useStore.getState();
  const pane = useRef<HTMLElement>(null);
  const width = useWidth(pane);
  const narrow = width < NARROW_PX;
  const [columnWidth, setColumnWidth] = useColumnWidth("plyfold.filesColumnWidth");
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const sidebarId = useId();
  const [opened, setOpened] = useState<Opened | null>(null);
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
  const sidebarLabel = t(sidebarOpen ? "pane.hideFileList" : "pane.showFileList");
  const explorer = base ? (
    <FileExplorer
      base={base}
      refreshVersion={refreshVersion}
      selected={opened?.rel ?? null}
      onPick={(rel, state) => {
        setOpened({ rel, state });
        if (narrow) setReading(true);
        useStore.getState().noteRecentFile(joinPath(base, rel), sid);
      }}
    />
  ) : (
    <p className="p-4 text-xs text-muted-foreground">{t("pane.filesEmpty")}</p>
  );

  return (
    <section
      ref={pane}
      aria-label={t("pane.filesOf", { title: r.title })}
      onMouseDown={() => focusPane(index)}
      className={cn("@container flex min-w-0 flex-col", focused && "bg-white/[0.01]")}
    >
      <PaneActions slot={index} id={id}>
        {!narrow && (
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

      {narrow ? (
        reading && opened && base ? (
          openedView(base, opened, refreshVersion, () => setReading(false))
        ) : (
          explorer
        )
      ) : (
        <div className="flex min-h-0 grow">
          <div
            id={sidebarId}
            hidden={!sidebarOpen}
            className={cn("relative shrink-0", sidebarOpen && "flex")}
            style={{ width: Math.min(columnWidth, Math.round(width * 0.6)) }}
          >
            <aside aria-label={t("pane.files")} className="flex min-w-0 grow flex-col border-r">
              {explorer}
            </aside>
            <ColumnResizer width={columnWidth} onChange={setColumnWidth} />
          </div>
          <div className="flex min-w-0 grow flex-col">
            {opened && base ? openedView(base, opened, refreshVersion) : <p className="p-4 text-xs text-muted-foreground">{t("pane.filesPick")}</p>}
          </div>
        </div>
      )}
    </section>
  );
}

/** The file explorer inside a session's side panel (explorer ⇔ file viewer) */
export function SessionFilesPanel({ sessionId }: { sessionId: string }) {
  const t = useT();
  const r = useStore((s) => s.records[sessionId]);
  const refreshVersion = useSessionRefresh(sessionId);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [reading, setReading] = useState(false);

  if (!r) return null;
  const base = r.worktree_path ?? r.repo_path;
  if (!base) return <p className="p-4 text-xs text-muted-foreground">{t("pane.filesEmpty")}</p>;
  if (reading && opened) {
    return <div className="flex min-h-0 grow flex-col">{openedView(base, opened, refreshVersion, () => setReading(false))}</div>;
  }
  return (
    <FileExplorer
      base={base}
      refreshVersion={refreshVersion}
      selected={opened?.rel ?? null}
      onPick={(rel, state) => {
        setOpened({ rel, state });
        setReading(true);
        useStore.getState().noteRecentFile(joinPath(base, rel), sessionId);
      }}
    />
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
  change,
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
  /** The file differs from the last commit: its change can be shown in place of its contents */
  change?: { root: string; rel: string; state: GitFileState };
}) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const image = isImagePath(path);
  const markdown = !image && isMarkdownPath(path);
  const refreshKey = useFileRefreshKey(refreshVersion);
  // Markdown opens in rich view by default unless jumping to a specific `#L...` line anchor
  const [raw, setRaw] = useState(() => line != null);
  // A changed file opens on its change; a deleted one has nothing else to show
  const [showChange, setShowChange] = useState(change !== undefined);
  const changeOnly = change?.state === "deleted";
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
        {change && !changeOnly && (
          <Segmented<"file" | "change">
            label={t("pane.fileViewMode")}
            value={showChange ? "change" : "file"}
            options={[
              { value: "change", label: t("pane.fileChange") },
              { value: "file", label: t("pane.fileContents") },
            ]}
            onChange={(v) => setShowChange(v === "change")}
          />
        )}
        {markdown && !(change && (showChange || changeOnly)) && (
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
      {change && (showChange || changeOnly) ? (
        <ChangeView root={change.root} rel={change.rel} refreshKey={refreshKey} />
      ) : image ? (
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

/** One file's change against the last commit */
function ChangeView({ root, rel, refreshKey }: { root: string; rel: string; refreshKey: number }) {
  const t = useT();
  const [patch, setPatch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    let alive = true;
    void api.filePatch(root, rel).then(
      (p) => {
        if (!alive) return;
        setPatch(p);
        setError(null);
      },
      (e) => alive && setError(String(e)),
    );
    return () => {
      alive = false;
    };
  }, [root, rel, refreshKey]);
  const lines = useMemo(() => (patch ? (parsePatch(patch)[0]?.lines ?? []) : []), [patch]);
  if (error) return <p className="px-4 pt-3 text-xs whitespace-pre-wrap text-error">{error}</p>;
  if (patch === null) return null;
  if (lines.length === 0) return <p className="p-4 text-xs text-muted-foreground">{t("pane.fileNoChange")}</p>;
  return (
    <div ref={setScrollEl} className="min-h-0 grow overflow-auto py-2 font-mono text-xs leading-5">
      <Unified lines={lines} scrollEl={scrollEl} />
    </div>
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
