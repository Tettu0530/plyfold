// Rendering of diff lines (shared by the diff screen and inline diffs in conversations)
import { memo, useMemo, type ReactNode } from "react";

import type { PatchLine } from "@/lib/patch";
import { cn } from "@/lib/utils";
import { useVirtualRange } from "@/lib/virtual";

export const ROW: Record<PatchLine["kind"], string> = {
  ctx: "text-foreground/85",
  add: "bg-working/10 text-foreground",
  del: "bg-error/10 text-foreground",
  hunk: "mt-2 bg-card text-muted-foreground first:mt-0",
  note: "text-muted-foreground",
};

export const LINE_HEIGHT = 20;
export const HUNK_HEIGHT = 28;

/** Where each row starts, in pixels, as Unified and the split view lay them out (a hunk after the first has a gap above) */
export function rowTops(kinds: PatchLine["kind"][]): number[] {
  const tops: number[] = [];
  let y = 0;
  kinds.forEach((kind, i) => {
    tops.push(y);
    y += kind === "hunk" && i > 0 ? HUNK_HEIGHT : LINE_HEIGHT;
  });
  return tops;
}

/** The outline that marks the line a search landed on */
export const FOUND = "outline outline-1 -outline-offset-1 outline-primary";
const VIRTUAL_THRESHOLD = 80;

export function Num({ n }: { n: number | null }) {
  return <span className="inline-block w-10 shrink-0 pr-2 text-right text-muted-foreground/70 select-none">{n ?? ""}</span>;
}

export type RenderDiffNumber = (side: "old" | "new", number: number) => ReactNode;

export const Unified = memo(function Unified({
  lines,
  scrollEl,
  fallbackHeight,
  renderNumber,
  found,
}: {
  lines: PatchLine[];
  renderNumber?: RenderDiffNumber;
  scrollEl?: HTMLElement | null;
  fallbackHeight?: number;
  /** A line to mark (a search result) */
  found?: PatchLine | null;
}) {
  const canVirtualize = scrollEl !== undefined;
  const itemHeights = useMemo(
    () => (canVirtualize && lines.length > VIRTUAL_THRESHOLD ? lines.map((l, i) => (l.kind === "hunk" && i > 0 ? HUNK_HEIGHT : LINE_HEIGHT)) : undefined),
    [canVirtualize, lines],
  );
  const { start, end, topSpacer, bottomSpacer } = useVirtualRange({
    scrollEl: scrollEl ?? null,
    count: lines.length,
    itemHeight: LINE_HEIGHT,
    itemHeights,
    overscan: 25,
    threshold: canVirtualize ? VIRTUAL_THRESHOLD : Number.POSITIVE_INFINITY,
    fallbackHeight,
  });
  const visible = start === 0 && end === lines.length ? lines : lines.slice(start, end);
  return (
    <div className="min-w-max">
      {topSpacer > 0 && <div aria-hidden style={{ height: topSpacer }} />}
      {visible.map((l, offset) => {
        const i = start + offset;
        return (
          <div key={i} className={cn("flex pr-4 pl-1", ROW[l.kind], i === 0 && "mt-0", l === found && FOUND)}>
            {l.old !== null && renderNumber ? renderNumber("old", l.old) : <Num n={l.old} />}
            {l.new !== null && renderNumber ? renderNumber("new", l.new) : <Num n={l.new} />}
            <span className="w-4 shrink-0 text-muted-foreground select-none">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : ""}</span>
            <span className="whitespace-pre">{l.text}</span>
          </div>
        );
      })}
      {bottomSpacer > 0 && <div aria-hidden style={{ height: bottomSpacer }} />}
    </div>
  );
});
