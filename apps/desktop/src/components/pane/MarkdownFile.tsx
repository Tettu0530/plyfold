// A Markdown file edited in a session's file view: the rich editor (loaded on demand), and the bars that say what the
// agent is doing to the file and what happened to unsaved edits.
import { Check, FileDiff, RotateCcw, Save, TriangleAlert } from "lucide-react";
import { lazy, Suspense, useMemo, useState } from "react";

import { useT } from "@/i18n";
import { lineDiff } from "@/lib/lineDiff";
import { Spinner } from "../icons";
import { Unified } from "../PatchLines";
import type { EditableDoc } from "./useEditableDoc";

const MarkdownEditor = lazy(() => import("./MarkdownEditor"));

export function RichEditor({ doc, dir }: { doc: EditableDoc; dir: string | null }) {
  if (doc.text === null) return null;
  return (
    <Suspense fallback={null}>
      <MarkdownEditor text={doc.text} seq={doc.seq} readOnly={doc.readOnly} dir={dir} onEdit={doc.edit} onBlur={doc.saveNow} />
    </Suspense>
  );
}

function BarButton({ onClick, pressed, children }: { onClick: () => void; pressed?: boolean; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground aria-pressed:bg-accent aria-pressed:text-foreground"
    >
      {children}
    </button>
  );
}

/** What the editor is waiting on or just did, between the header and the text. Nothing when all is quiet */
export function DocBars({ doc }: { doc: EditableDoc }) {
  const t = useT();
  const [showDiff, setShowDiff] = useState(false);
  const conflict = doc.conflict;
  const current = doc.current;
  const diff = useMemo(() => (showDiff && conflict ? lineDiff(conflict.disk, current()).lines : null), [showDiff, conflict, current]);
  if (conflict) {
    return (
      <div className="shrink-0 border-b">
        <div role="alert" className="flex min-h-9 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs">
          <TriangleAlert className="size-3.5 shrink-0 text-permission" aria-hidden />
          <span className="min-w-0 grow">{t("pane.mdConflict")}</span>
          <BarButton pressed={showDiff} onClick={() => setShowDiff((v) => !v)}>
            <FileDiff className="size-3.5" aria-hidden />
            {t("pane.mdShowDiff")}
          </BarButton>
          <BarButton
            onClick={() => {
              setShowDiff(false);
              doc.takeDisk();
            }}
          >
            <RotateCcw className="size-3.5" aria-hidden />
            {t("pane.mdUseDisk")}
          </BarButton>
          <BarButton
            onClick={() => {
              setShowDiff(false);
              doc.overwrite();
            }}
          >
            <Save className="size-3.5" aria-hidden />
            {t("pane.mdOverwrite")}
          </BarButton>
        </div>
        {diff && (
          <div className="max-h-72 overflow-auto border-t py-1 font-mono text-xs leading-5">
            <p className="px-3 pb-1 font-sans text-muted-foreground">{t("pane.mdDiffCaption")}</p>
            {diff.length > 0 ? <Unified lines={diff} /> : <p className="px-3 font-sans text-muted-foreground">{t("pane.fileNoChange")}</p>}
          </div>
        )}
      </div>
    );
  }
  if (doc.agentEditing) {
    return (
      <p role="status" className="flex h-8 shrink-0 items-center gap-2 border-b px-3 text-xs text-muted-foreground">
        <Spinner className="size-3.5 text-working" aria-hidden />
        {t("pane.mdAgentEditing")}
      </p>
    );
  }
  if (doc.saveError) {
    return (
      <p role="alert" className="shrink-0 border-b px-3 py-2 text-xs whitespace-pre-wrap text-error">
        {t("pane.mdSaveFailed", { error: doc.saveError })}
      </p>
    );
  }
  if (doc.merged) {
    return (
      <p role="status" className="flex h-8 shrink-0 items-center gap-2 border-b px-3 text-xs text-muted-foreground">
        <Check className="size-3.5" aria-hidden />
        {t("pane.mdMerged")}
      </p>
    );
  }
  return null;
}
