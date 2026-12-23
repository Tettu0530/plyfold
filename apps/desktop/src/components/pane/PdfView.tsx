// A PDF in the file viewer, drawn with pdf.js: pages fit the width by default and can be zoomed, each page is drawn
// when it comes near the view, and a text layer over it lets its text be selected and copied. This module (and pdf.js
// with it) loads only when a PDF is opened.
import { MoveHorizontal, ZoomIn, ZoomOut } from "lucide-react";
import { getDocument, GlobalWorkerOptions, TextLayer, type PDFDocumentProxy, type PDFPageProxy } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { clampZoom, stepZoom } from "@/lib/pdfZoom";
import { cn } from "@/lib/utils";
import { OpenElsewhere } from "./FileViewers";
import "./pdf.css";

GlobalWorkerOptions.workerSrc = workerUrl;

const PAGE_GAP = 12;
const PADDING = 16;
/** Pages are drawn this far ahead of the view */
const DRAW_AHEAD = "800px 0px";

interface Size {
  width: number;
  height: number;
}

export default function PdfView({ bytes, path }: { bytes: ArrayBuffer; path: string }) {
  const t = useT();
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [first, setFirst] = useState<Size | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  // null fits the width
  const [zoom, setZoom] = useState<number | null>(null);

  useEffect(() => {
    // pdf.js takes the buffer it is given (it moves it to its worker), so it gets a copy
    const task = getDocument({ data: new Uint8Array(bytes.slice(0)), enableXfa: false });
    let alive = true;
    task.promise.then(
      async (d) => {
        const page = await d.getPage(1);
        const v = page.getViewport({ scale: 1 });
        if (!alive) return;
        setFirst({ width: v.width, height: v.height });
        setDoc(d);
      },
      (e) => alive && setError(String(e)),
    );
    return () => {
      alive = false;
      void task.destroy();
    };
  }, [bytes]);

  useEffect(() => {
    if (!scrollEl) return;
    const measure = () => setWidth(scrollEl.clientWidth);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(scrollEl);
    return () => ro.disconnect();
  }, [scrollEl]);

  if (error) return <OpenElsewhere path={path} message={t("pane.fileUnreadable", { error })} />;
  const fit = first && width > 0 ? clampZoom((width - PADDING * 2) / first.width) : 1;
  const scale = zoom ?? fit;

  return (
    <div className="flex min-h-0 grow flex-col">
      <div className="flex h-8 shrink-0 items-center gap-1 border-b px-2">
        <ZoomButton label={t("pane.zoomOut")} onClick={() => setZoom(stepZoom(scale, -1))}>
          <ZoomOut className="size-3.5" aria-hidden />
        </ZoomButton>
        <span className="w-12 text-center font-mono text-xs text-muted-foreground tabular">{Math.round(scale * 100)}%</span>
        <ZoomButton label={t("pane.zoomIn")} onClick={() => setZoom(stepZoom(scale, 1))}>
          <ZoomIn className="size-3.5" aria-hidden />
        </ZoomButton>
        <ZoomButton label={t("pane.fitWidth")} pressed={zoom === null} onClick={() => setZoom(null)}>
          <MoveHorizontal className="size-3.5" aria-hidden />
        </ZoomButton>
        <span className="grow" />
        {doc && <span className="px-1 text-xs text-muted-foreground tabular">{t("pane.pdfPages", { count: doc.numPages })}</span>}
      </div>
      <div ref={setScrollEl} tabIndex={0} className="min-h-0 grow overflow-auto bg-muted/40" style={{ padding: PADDING }}>
        {doc && first && (
          <div className="mx-auto flex w-max flex-col" style={{ gap: PAGE_GAP }}>
            {Array.from({ length: doc.numPages }, (_, i) => (
              <PdfPage key={i} doc={doc} number={i + 1} scale={scale} guess={first} root={scrollEl} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function ZoomButton({ label, onClick, pressed, children }: { label: string; onClick: () => void; pressed?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      onClick={onClick}
      className={cn(
        "flex size-6 shrink-0 items-center justify-center rounded-md hover:bg-accent hover:text-foreground",
        pressed ? "bg-muted text-foreground" : "text-muted-foreground",
      )}
    >
      {children}
    </button>
  );
}

/** One page: a placeholder of its size until it comes near the view, then its picture and its text */
function PdfPage({ doc, number, scale, guess, root }: { doc: PDFDocumentProxy; number: number; scale: number; guess: Size; root: HTMLElement | null }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [page, setPage] = useState<PDFPageProxy | null>(null);
  const size = page ? page.getViewport({ scale: 1 }) : guess;

  useEffect(() => {
    const el = box.current;
    if (!el || !root) return;
    const io = new IntersectionObserver(([e]) => setNear(e.isIntersecting), { root, rootMargin: DRAW_AHEAD });
    io.observe(el);
    return () => io.disconnect();
  }, [root]);

  useEffect(() => {
    if (!near || page) return;
    let alive = true;
    void doc.getPage(number).then((p) => alive && setPage(p));
    return () => {
      alive = false;
    };
  }, [near, page, doc, number]);

  useEffect(() => {
    const c = canvas.current;
    const layer = text.current;
    if (!near || !page || !c || !layer) return;
    const viewport = page.getViewport({ scale });
    const ratio = window.devicePixelRatio || 1;
    c.width = Math.floor(viewport.width * ratio);
    c.height = Math.floor(viewport.height * ratio);
    const render = page.render({ canvas: c, viewport, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined });
    render.promise.catch(() => {});
    layer.replaceChildren();
    const textLayer = new TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport });
    textLayer.render().catch(() => {});
    return () => {
      render.cancel();
      textLayer.cancel();
    };
  }, [near, page, scale]);

  const w = Math.floor(size.width * scale);
  const h = Math.floor(size.height * scale);
  return (
    <div ref={box} className="pdf-page relative shrink-0 bg-white" style={{ width: w, height: h, ["--scale-factor" as string]: scale }} data-page={number}>
      {near && (
        <>
          <canvas ref={canvas} className="absolute inset-0" style={{ width: w, height: h }} />
          <div ref={text} className="textLayer" />
        </>
      )}
    </div>
  );
}
