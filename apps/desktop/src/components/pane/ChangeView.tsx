import { useT } from "@/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import { diffAnchor, type DiffSide } from "@/lib/diffAnnotations";
import { api } from "@/lib/api";
import { parsePatch } from "@/lib/patch";
import { cn } from "@/lib/utils";
import type { PickedLines } from "./FileAsk";
import { Unified } from "../PatchLines";

/** One file's change against the last commit. In a session's view, line numbers on either side can be picked */
export function ChangeView({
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
