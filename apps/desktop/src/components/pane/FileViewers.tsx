// Viewers for files that are not plain text: SVG (as an image, never inline), video and audio (the webview's own
// players), CSV and TSV as a table, and a fallback that opens the file in its own app. PDF lives in PdfView, loaded
// only when one is opened.
import { ExternalLink } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";

import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { detectDelimiter, parseDelimited } from "@/lib/csv";
import { BYTE_LIMIT, mimeOf, type FileKind } from "@/lib/fileKind";
import type { TextFile } from "@/lib/types";
import { fileNameOf } from "@/lib/urls";
import { useVisible } from "@/lib/visibility";
import { useVirtualRange } from "@/lib/virtual";

const PdfView = lazy(() => import("./PdfView"));

/** A file's bytes, read once per path (and again when `refreshKey` changes, if given). Undefined while reading */
function useFileBytes(path: string, kind: FileKind, refreshKey?: number): { bytes?: ArrayBuffer; error?: string } {
  const seen = useVisible();
  const [state, setState] = useState<{ path: string; bytes?: ArrayBuffer; error?: string }>({ path });
  useEffect(() => {
    if (!inTauri || !seen) return;
    let alive = true;
    api.readFileBytes(path, BYTE_LIMIT[kind] ?? 0).then(
      (bytes) => alive && setState((prev) => (prev.path === path && prev.bytes && sameBytes(prev.bytes, bytes) ? prev : { path, bytes })),
      (e) => alive && setState({ path, error: String(e) }),
    );
    return () => {
      alive = false;
    };
  }, [path, kind, refreshKey, seen]);
  return state.path === path ? state : {};
}

function sameBytes(a: ArrayBuffer, b: ArrayBuffer): boolean {
  if (a.byteLength !== b.byteLength) return false;
  const x = new Uint8Array(a);
  const y = new Uint8Array(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
  return true;
}

/** A blob: URL for bytes, revoked when they change or the view goes */
function useBlobUrl(bytes: ArrayBuffer | undefined, type: string): string | null {
  const url = useMemo(() => (bytes ? URL.createObjectURL(new Blob([bytes], { type })) : null), [bytes, type]);
  useEffect(() => () => void (url && URL.revokeObjectURL(url)), [url]);
  return url;
}

/** A file shown in its own app: what is there, and a button to open it */
export function OpenElsewhere({ path, message }: { path: string; message?: string }) {
  const t = useT();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col items-start gap-3 px-4 py-3 text-xs">
      <p className="whitespace-pre-wrap text-muted-foreground">{message ?? t("pane.filePreviewNone")}</p>
      {inTauri && (
        <button
          type="button"
          onClick={() => {
            setError(null);
            void api.openFileDefault(path).catch((e) => setError(String(e)));
          }}
          className="flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-xs hover:bg-accent"
        >
          <ExternalLink className="size-3.5" aria-hidden />
          {t("pane.openDefault")}
        </button>
      )}
      {error && <p className="whitespace-pre-wrap text-error">{error}</p>}
    </div>
  );
}

/** SVG, PDF, video and audio: read as bytes, then shown by the right viewer */
export function BytesView({ path, kind, refreshKey }: { path: string; kind: FileKind; refreshKey: number }) {
  // Only an SVG is read again when files may have changed: re-reading a long video or PDF would restart it
  const { bytes, error } = useFileBytes(path, kind, kind === "svg" ? refreshKey : undefined);
  if (error) return <OpenElsewhere path={path} message={error} />;
  if (!bytes) return null;
  if (kind === "pdf") {
    return (
      <Suspense fallback={null}>
        <PdfView bytes={bytes} path={path} />
      </Suspense>
    );
  }
  if (kind === "svg") return <SvgView bytes={bytes} path={path} />;
  return <MediaView bytes={bytes} path={path} kind={kind} />;
}

/** An SVG drawn as an image from a blob, so its scripts and links never run in the app */
function SvgView({ bytes, path }: { bytes: ArrayBuffer; path: string }) {
  const url = useBlobUrl(bytes, "image/svg+xml");
  const [failed, setFailed] = useState(false);
  if (failed) return <OpenElsewhere path={path} />;
  return (
    <div className="flex min-h-0 grow items-center justify-center overflow-auto p-6">
      {url && <img src={url} alt={fileNameOf(path)} onError={() => setFailed(true)} className="max-h-full max-w-full object-contain" />}
    </div>
  );
}

function MediaView({ bytes, path, kind }: { bytes: ArrayBuffer; path: string; kind: FileKind }) {
  const t = useT();
  const url = useBlobUrl(bytes, mimeOf(path));
  const [failed, setFailed] = useState(false);
  if (failed) return <OpenElsewhere path={path} message={t("pane.mediaUnplayable")} />;
  if (!url) return null;
  return kind === "video" ? (
    <div className="flex min-h-0 grow items-center justify-center overflow-auto p-4">
      <video src={url} controls preload="metadata" onError={() => setFailed(true)} className="max-h-full max-w-full" />
    </div>
  ) : (
    <div className="flex min-h-0 grow items-start p-4">
      <audio src={url} controls preload="metadata" onError={() => setFailed(true)} className="w-full max-w-xl" />
    </div>
  );
}

const ROW_HEIGHT = 24;
const BANNER_HEIGHT = 24;
/** Characters a cell shows at most before it is cut (the full value is in its title) */
const MAX_CELL_CHARS = 200;

/** CSV or TSV as a read-only table: the first row as its header, rows drawn as they scroll into view */
export function TableView({ path, refreshKey, initialFile }: { path: string; refreshKey: number; initialFile?: TextFile }) {
  const t = useT();
  const seen = useVisible();
  const [file, setFile] = useState<TextFile | null>(initialFile ?? null);
  const [error, setError] = useState<string | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (initialFile !== undefined || !inTauri || !seen) return;
    let alive = true;
    api.readTextFile(path).then(
      (next) => {
        if (!alive) return;
        setError(null);
        setFile((prev) => (prev && prev.text === next.text && prev.truncated === next.truncated ? prev : next));
      },
      (e) => alive && setError(String(e)),
    );
    return () => {
      alive = false;
    };
  }, [path, refreshKey, seen, initialFile]);

  const rows = useMemo(() => {
    if (!file?.text) return [];
    return parseDelimited(file.text, detectDelimiter(file.text, path), file.truncated);
  }, [file, path]);
  const [header, ...body] = rows;
  const columns = Math.max(0, ...rows.slice(0, 200).map((r) => r.length));
  // The header row (and the note on a cut file) sit above the rows in the same scroller
  const above = ROW_HEIGHT + (file?.truncated ? BANNER_HEIGHT : 0);
  const { start, end, topSpacer, bottomSpacer } = useVirtualRange({
    scrollEl,
    count: body.length,
    itemHeight: ROW_HEIGHT,
    overscan: 20,
    threshold: 100,
    scrollMargin: above,
  });

  if (error) return <p className="px-4 py-3 text-xs whitespace-pre-wrap text-error">{t("pane.fileUnreadable", { error })}</p>;
  if (!file) return null;
  if (file.text === null) return <OpenElsewhere path={path} message={t("pane.fileBinary")} />;
  if (!header) return <p className="px-4 py-3 text-xs text-muted-foreground">{t("pane.fileEmpty")}</p>;
  const cells = (row: string[]) => Array.from({ length: columns }, (_, i) => row[i] ?? "");
  const cut = (v: string) => (v.length > MAX_CELL_CHARS ? `${v.slice(0, MAX_CELL_CHARS)}…` : v);
  return (
    <div ref={setScrollEl} tabIndex={0} className="min-h-0 grow overflow-auto text-xs select-text">
      {file.truncated && <p className="flex h-6 items-center px-4 text-muted-foreground">{t("pane.fileTruncated")}</p>}
      <table className="w-max min-w-full border-separate border-spacing-0 font-mono">
        <thead className="sticky top-0 z-10 bg-card">
          <tr style={{ height: ROW_HEIGHT }}>
            <th className="border-r border-b px-2 text-right font-normal text-muted-foreground tabular" aria-hidden />
            {cells(header).map((c, i) => (
              <th key={i} title={c} className="max-w-80 truncate border-r border-b px-2 text-left font-medium whitespace-pre">
                {cut(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {topSpacer > 0 && (
            <tr aria-hidden style={{ height: topSpacer }}>
              <td colSpan={columns + 1} />
            </tr>
          )}
          {body.slice(start, end).map((row, offset) => {
            const n = start + offset + 1;
            return (
              <tr key={n} style={{ height: ROW_HEIGHT }} className="hover:bg-foreground/[0.03]">
                <td className="border-r border-b px-2 text-right text-muted-foreground tabular select-none">{n}</td>
                {cells(row).map((c, i) => (
                  <td key={i} title={c.length > MAX_CELL_CHARS ? c : undefined} className="max-w-80 truncate border-r border-b px-2 whitespace-pre">
                    {cut(c)}
                  </td>
                ))}
              </tr>
            );
          })}
          {bottomSpacer > 0 && (
            <tr aria-hidden style={{ height: bottomSpacer }}>
              <td colSpan={columns + 1} />
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
