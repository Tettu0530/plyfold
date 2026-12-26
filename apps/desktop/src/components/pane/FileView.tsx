import { BYTE_KINDS, fileKindOf, findableKind } from "@/lib/fileKind";
import { fileNameOf, parentDirOf } from "@/lib/urls";
import { useVisible } from "@/lib/visibility";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GitFileState, MarkdownMode, TextFile } from "@/lib/types";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { useStore } from "@/state/store";
import { langForPath } from "@/lib/highlight";
import { actionFor } from "@/lib/keymap";
import { currentBindings } from "@/state/keys";
import { ArrowLeft, Check, ChevronLeft, ChevronRight, Code, Copy, Eye, PanelTopOpen } from "lucide-react";
import { cn } from "@/lib/utils";
import { relative } from "./PaneTools";
import { LineActions, type PickedLines, RemarkTray } from "./FileAsk";
import { type FindRequest, TextView } from "./TextView";
import { EDIT_MAX_BYTES, useEditableDoc } from "./useEditableDoc";
import { Segmented } from "../Segmented";
import { ChangeView } from "./ChangeView";
import { BytesView, OpenElsewhere, TableView } from "./FileViewers";
import { DocBars, RichEditor } from "./MarkdownFile";
import { SourceEditor } from "./SourceEditor";
import { useFileImage } from "../ImagePreview";
import { Thumb } from "./Attachments";

const REFRESH_DEBOUNCE_MS = 150;
const FOCUS_DEBOUNCE_MS = 50;

export const isMarkdownPath = (path: string) => fileKindOf(path) === "markdown";

/** Split a path (relative to `base` when inside it) into its file name and parent directory so narrow columns keep the file name readable */
export function splitDisplayPath(path: string, base: string | null): { name: string; dir: string } {
  const rel = relative(path, base);
  return { name: fileNameOf(rel), dir: parentDirOf(rel) ?? "" };
}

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
    // The next Markdown file opens the same way
    if (v !== preferredMode) void useStore.getState().saveSettings({ markdown_mode: v });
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
