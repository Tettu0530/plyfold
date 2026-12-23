import { ArrowLeft, Check, ChevronLeft, ChevronRight, Code, Copy, Eye, PanelLeftClose, PanelLeftOpen, PanelTopOpen } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useReducer, useRef, useState } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { diffAnchor, type DiffSide } from "@/lib/diffAnnotations";
import { findInLines, firstMatchFrom, MAX_MATCHES, segmentLine, type Mark } from "@/lib/fileFind";
import { langForPath, LineTokens } from "@/lib/highlight";
import { actionFor } from "@/lib/keymap";
import { excerptOf } from "@/lib/lineQuote";
import { normalizeMath } from "@/lib/math";
import { BYTE_KINDS, fileKindOf, findableKind } from "@/lib/fileKind";
import { parsePatch } from "@/lib/patch";
import type { GitFileState, MarkdownMode, TextFile } from "@/lib/types";
import { fileNameOf, parentDirOf } from "@/lib/urls";
import { cn } from "@/lib/utils";
import { useVisible } from "@/lib/visibility";
import { useVirtualRange } from "@/lib/virtual";
import { MIN_QUERY, spansIn } from "@/state/find";
import { currentBindings } from "@/state/keys";
import { filePathOf, filesSessionOf, useStore } from "@/state/store";
import { joinPath } from "@/state/recentFiles";
import { useFileImage } from "../ImagePreview";
import { Thumb } from "./Attachments";
import { ColumnResizer, NARROW_PX, useColumnWidth, useWidth } from "./columnLayout";
import { FileExplorer } from "./FileExplorer";
import { BytesView, OpenElsewhere, TableView } from "./FileViewers";
import { FindBar, LineActions, RemarkTray, type PickedLines } from "./FileAsk";
import { Unified } from "../PatchLines";
import { Segmented } from "../Segmented";
import { Markdown } from "./Markdown";
import { DocBars, RichEditor } from "./MarkdownFile";
import { SourceEditor } from "./SourceEditor";
import { EDIT_MAX_BYTES, useEditableDoc } from "./useEditableDoc";
import { PaneActions } from "./PaneActions";
import { relative } from "./PaneTools";

/** Lines shown at most; a longer file says so (rendering more makes scrolling heavy) */
const MAX_LINES = 5000;
const REFRESH_DEBOUNCE_MS = 150;
const FOCUS_DEBOUNCE_MS = 50;

export const isMarkdownPath = (path: string) => fileKindOf(path) === "markdown";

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

/** The file opened from the explorer, with its change when it has one, and the line to show (a content search hit) */
interface Opened {
  rel: string;
  state: GitFileState | null;
  line?: number;
  /** Incremented on each opening, so the same line is brought into view again */
  seq: number;
}

/** Open what quick open (⌘P) asked the session's Files view to show */
function useFileTarget(sid: string, base: string | null, open: (rel: string, state: GitFileState | null, line?: number) => void) {
  const target = useStore((s) => s.fileTargets[sid]);
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    if (!target || !base) return;
    let alive = true;
    // Its git state, so a changed file opens on its change as it does from the tree
    void api
      .fileStates(base)
      .then(
        (states) => states.find((x) => x.path === target.rel)?.state ?? null,
        () => null,
      )
      .then((state) => alive && openRef.current(target.rel, state, target.line));
    return () => {
      alive = false;
    };
  }, [target, base]);
}

/** A session's change marker for the explorer: tools ran, or the session's status moved */
function useSessionRefresh(sid: string): string {
  return useStore((s) => {
    const v = s.sessions[sid];
    return v ? `${v.historyLoaded ? 1 : 0}:${v.transcript.toolsVersion}:${v.record.status}` : "";
  });
}

function openedView(sessionId: string, base: string, opened: Opened, refreshVersion: string, onBack?: () => void) {
  const path = `${base.replace(/[\\/]+$/, "")}/${opened.rel}`;
  return (
    <FileView
      key={opened.rel}
      sessionId={sessionId}
      path={path}
      base={base}
      refreshVersion={refreshVersion}
      onBack={onBack}
      line={opened.line}
      navSeq={opened.seq}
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
  const base = r ? (r.worktree_path ?? r.repo_path) : null;
  const open = (rel: string, state: GitFileState | null, line?: number) => {
    setOpened((prev) => ({ rel, state, line, seq: (prev?.seq ?? 0) + 1 }));
    if (narrow) setReading(true);
  };
  useFileTarget(sid, base, (rel, state, line) => {
    open(rel, state, line);
    setSidebarOpen(true);
  });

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
  const sidebarLabel = t(sidebarOpen ? "pane.hideFileList" : "pane.showFileList");
  const explorer = base ? (
    <FileExplorer base={base} refreshVersion={refreshVersion} selected={opened?.rel ?? null} onPick={open} />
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
          openedView(sid, base, opened, refreshVersion, () => setReading(false))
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
            {opened && base ? openedView(sid, base, opened, refreshVersion) : <p className="p-4 text-xs text-muted-foreground">{t("pane.filesPick")}</p>}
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
  const base = r ? (r.worktree_path ?? r.repo_path) : null;
  const open = (rel: string, state: GitFileState | null, line?: number) => {
    setOpened((prev) => ({ rel, state, line, seq: (prev?.seq ?? 0) + 1 }));
    setReading(true);
  };
  useFileTarget(sessionId, base, open);

  if (!r) return null;
  if (!base) return <p className="p-4 text-xs text-muted-foreground">{t("pane.filesEmpty")}</p>;
  if (reading && opened) {
    return <div className="flex min-h-0 grow flex-col">{openedView(sessionId, base, opened, refreshVersion, () => setReading(false))}</div>;
  }
  return <FileExplorer base={base} refreshVersion={refreshVersion} selected={opened?.rel ?? null} onPick={open} />;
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

/** The find bar's state in a file view: shown, and how many times it was asked for (to focus it again) */
interface FindRequest {
  open: boolean;
  seq: number;
}

/**
 * One file: its path and actions, then an image, rendered Markdown (with rich/raw toggle), or text with line numbers.
 * In a session's view, lines can be picked by their numbers to ask the session's agent about them.
 */
export function FileView({
  path,
  base,
  sessionId,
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
  /** The session the file belongs to. Without one, lines cannot be picked to ask about */
  sessionId?: string;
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
  const kind = fileKindOf(path);
  const markdown = kind === "markdown";
  // Markdown and tables can also be shown as their source text
  const hasSource = markdown || kind === "table";
  const refreshKey = useFileRefreshKey(refreshVersion);
  // Markdown opens in rich view by default unless jumping to a specific `#L...` line anchor
  const [raw, setRaw] = useState(() => line != null);
  // A changed file opens on its change; a deleted one has nothing else to show
  const [showChange, setShowChange] = useState(change !== undefined);
  const changeOnly = change?.state === "deleted";
  const [picked, setPicked] = useState<PickedLines | null>(null);
  // The remark just queued, so the list opens on it
  const [queued, setQueued] = useState<string | null>(null);
  const [find, setFind] = useState<FindRequest>({ open: false, seq: 0 });
  // In a session's view a Markdown file can be edited: rendered, in the rich editor, or as its source text
  const editable = markdown && !!sessionId && !!base && inTauri && initialFile === undefined;
  const preferredMode = useStore((s): MarkdownMode => {
    const m = s.settings.markdown_mode;
    return m === "edit" || m === "source" ? m : "preview";
  });
  const [mode, setMode] = useState<MarkdownMode>(() => (line != null ? "source" : preferredMode));
  const doc = useEditableDoc(path, sessionId ?? "", base ?? "", editable);
  const tooLarge = (doc.file?.size ?? 0) > EDIT_MAX_BYTES;
  const richOk = doc.file === null || (doc.editable && !tooLarge);
  // Too large (or not text in full) for the rich editor: its source instead
  const mdMode: MarkdownMode = mode === "edit" && !richOk ? "source" : mode;
  // The preview shows the editor's text, saved or not
  const heldFile = useMemo(() => doc.file && { ...doc.file, text: doc.file.text === null ? null : doc.text }, [doc.file, doc.text]);
  useEffect(() => {
    setCopied(false);
    setError(null);
    setRaw(line != null);
    if (line != null) setMode("source");
  }, [path, line, navSeq]);
  const act = (p: Promise<unknown>) => void p.catch((e) => setError(String(e)));
  const { name, dir } = splitDisplayPath(path, base);
  const rel = change?.rel ?? relative(path, base);
  const lang = useMemo(() => langForPath(path), [path]);
  const changeShown = !!change && (showChange || changeOnly);
  const pick = sessionId ? setPicked : undefined;
  const closeFind = useCallback(() => setFind((f) => ({ open: false, seq: f.seq })), []);
  const rootRef = useRef<HTMLDivElement>(null);
  // Bumped when ⌘⇧M switched the mode: the new editor takes the focus once it is there
  const [focusSeq, setFocusSeq] = useState(0);
  const switchMode = (v: MarkdownMode) => {
    // The editor being left gives up its text first
    doc.flush();
    doc.saveNow();
    setMode(v);
    setPicked(null);
  };
  useEffect(() => {
    if (focusSeq === 0) return;
    let frame = 0;
    let tries = 0;
    const seek = () => {
      const el = rootRef.current?.querySelector<HTMLElement>(mdMode === "edit" ? ".ProseMirror" : "textarea");
      if (el) el.focus({ preventScroll: true });
      // The rich editor loads on demand: wait for it a little
      else if (tries++ < 60) frame = requestAnimationFrame(seek);
    };
    seek();
    return () => cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once per switch, for the mode it switched to
  }, [focusSeq]);
  return (
    <div
      ref={rootRef}
      className="flex min-h-0 min-w-0 grow flex-col"
      onKeyDown={(e) => {
        // ⌘⇧M switches a Markdown file between the rich editor and its source
        if (editable && !changeShown && actionFor(e.nativeEvent, currentBindings()) === "markdownSource") {
          e.preventDefault();
          e.stopPropagation();
          const next: MarkdownMode = mdMode === "edit" || !richOk ? "source" : "edit";
          if (next !== mdMode) {
            switchMode(next);
            setFocusSeq((n) => n + 1);
          }
          return;
        }
        // ⌘F with the file focused finds in the file rather than in the session's conversation
        const findable = (findableKind(kind) || (kind === "table" && raw)) && !(editable && mdMode !== "preview");
        if (changeShown || !findable || actionFor(e.nativeEvent, currentBindings()) !== "find") return;
        e.preventDefault();
        e.stopPropagation();
        setFind((f) => ({ open: true, seq: f.seq + 1 }));
      }}
    >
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
            onChange={(v) => {
              setShowChange(v === "change");
              setPicked(null);
            }}
          />
        )}
        {editable && !changeShown ? (
          <Segmented<MarkdownMode>
            label={t("pane.mdMode")}
            value={mdMode}
            options={[
              { value: "preview", label: t("pane.mdPreview") },
              { value: "edit", label: t("pane.mdEdit"), disabled: !richOk, title: tooLarge ? t("pane.mdTooLarge") : undefined },
              { value: "source", label: t("pane.mdSource") },
            ]}
            onChange={switchMode}
          />
        ) : (
          hasSource &&
          !changeShown && (
            <Action
              label={t(raw ? (kind === "table" ? "pane.showTable" : "pane.showRich") : "pane.showRaw")}
              pressed={raw}
              onClick={() => {
                setRaw((v) => !v);
                setPicked(null);
              }}
            >
              {raw ? <Eye className="size-3.5" aria-hidden /> : <Code className="size-3.5" aria-hidden />}
            </Action>
          )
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
      {change && changeShown ? (
        <ChangeView root={change.root} rel={change.rel} lang={lang} refreshKey={refreshKey} picked={picked} onPick={pick} />
      ) : kind === "image" ? (
        <ImageView path={path} refreshKey={refreshKey} />
      ) : BYTE_KINDS.has(kind) ? (
        <BytesView key={`${path}:${navSeq}`} path={path} kind={kind} refreshKey={refreshKey} />
      ) : kind === "office" || kind === "binary" ? (
        <OpenElsewhere path={path} />
      ) : editable ? (
        <>
          <DocBars doc={doc} />
          {doc.error ? (
            <p className="px-4 py-3 text-xs whitespace-pre-wrap text-error">{t("pane.fileUnreadable", { error: doc.error })}</p>
          ) : mdMode === "edit" ? (
            <RichEditor doc={doc} dir={parentDirOf(path) ?? null} />
          ) : mdMode === "source" && doc.text !== null && doc.file?.text != null ? (
            <>
              {doc.file.truncated && <p className="px-4 pt-2 pb-1 text-xs text-muted-foreground">{t("pane.fileTruncated")}</p>}
              <SourceEditor
                text={doc.text}
                seq={doc.seq}
                readOnly={doc.readOnly}
                label={t("pane.mdSource")}
                rel={rel}
                lang={lang}
                line={line}
                endLine={endLine}
                picked={picked}
                onPick={pick}
                onEdit={doc.edit}
                onBlur={doc.saveNow}
              />
            </>
          ) : (
            <TextView
              key={path}
              path={path}
              rel={rel}
              lang={lang}
              isMarkdown
              raw={false}
              navSeq={navSeq}
              refreshKey={refreshKey}
              file={heldFile}
              picked={picked}
              onPick={pick}
              find={find}
              onCloseFind={closeFind}
            />
          )}
        </>
      ) : kind === "table" && !raw ? (
        <TableView path={path} refreshKey={refreshKey} initialFile={initialFile} />
      ) : (
        <TextView
          key={path}
          path={path}
          rel={rel}
          lang={lang}
          isMarkdown={markdown}
          raw={raw}
          line={line}
          endLine={endLine}
          navSeq={navSeq}
          refreshKey={refreshKey}
          initialFile={initialFile}
          picked={picked}
          onPick={pick}
          find={find}
          onCloseFind={closeFind}
        />
      )}
      {sessionId && picked && (
        <LineActions
          sessionId={sessionId}
          picked={picked}
          onDone={(id) => {
            setPicked(null);
            if (id) setQueued(id);
          }}
        />
      )}
      {sessionId && <RemarkTray sessionId={sessionId} focus={queued} />}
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

/** One file's change against the last commit. In a session's view, line numbers on either side can be picked */
function ChangeView({
  root,
  rel,
  lang,
  refreshKey,
  picked,
  onPick,
}: {
  root: string;
  rel: string;
  lang: string | null;
  refreshKey: number;
  picked: PickedLines | null;
  onPick?: (p: PickedLines | null) => void;
}) {
  const t = useT();
  const [patch, setPatch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  // Where a range started: Shift+click on the same side extends from here
  const origin = useRef<{ side: DiffSide; number: number } | null>(null);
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
  const renderNumber = onPick
    ? (side: DiffSide, number: number) => {
        const selected = picked?.side === side && number >= picked.start && number <= picked.end;
        return (
          <button
            type="button"
            aria-label={t(side === "old" ? "diff.commentSelectOldLine" : "diff.commentSelectNewLine", { number })}
            aria-pressed={selected}
            onClick={(e) => {
              const from = e.shiftKey && origin.current?.side === side ? origin.current.number : number;
              if (from === number) origin.current = { side, number };
              const a = diffAnchor(lines, "", rel, side, number, from);
              onPick({ path: rel, start: a.start, end: a.end, side, excerpt: a.excerpt, lang });
            }}
            className={cn(
              "w-10 shrink-0 pr-2 text-right select-none hover:bg-accent hover:text-foreground focus-visible:bg-accent",
              selected ? "bg-primary text-primary-foreground" : "text-muted-foreground/70",
            )}
          >
            {number}
          </button>
        );
      }
    : undefined;
  return (
    <div ref={setScrollEl} className="min-h-0 grow overflow-auto py-2 font-mono text-xs leading-5">
      <Unified lines={lines} scrollEl={scrollEl} renderNumber={renderNumber} />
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
const NO_MARKS: Mark[] = [];

/** Syntax tokens for the lines in view, made as they scroll into view. Null when the file has no grammar */
function useLineTokens(lang: string | null, lines: readonly string[], start: number, end: number, enabled: boolean): LineTokens | null {
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const tokens = useMemo(() => (enabled && lang && lines.length > 0 ? new LineTokens(lang, lines, redraw) : null), [enabled, lang, lines]);
  useEffect(() => () => tokens?.dispose(), [tokens]);
  useEffect(() => tokens?.want(start, end), [tokens, start, end]);
  return tokens;
}

function TextView({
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
                className={cn("flex hover:bg-white/[0.02]", (highlighted || selected) && "bg-foreground/10 hover:bg-foreground/12")}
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
