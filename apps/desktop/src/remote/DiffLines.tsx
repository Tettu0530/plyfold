// A diff for a narrow screen: one column of line numbers, and long lines wrap. A line is pressed to say something about it
import { memo, useEffect, useMemo, useState } from "react";

import { ROW } from "@/components/PatchLines";
import { useT } from "@/i18n";
import type { DiffComment, DiffSide } from "@/lib/diffAnnotations";
import { highlightCode, langForPath, type Token } from "@/lib/highlight";
import type { PatchLine } from "@/lib/patch";
import { cn } from "@/lib/utils";

const PAGE = 300;
/** Longer ones stay plain: they are scrolled through, not read */
const HIGHLIGHTED = 1500;

/** Each side is code of its own: a removed line does not carry on from the added one before it */
function useTokens(path: string, lines: PatchLine[]): Map<PatchLine, Token[]> | null {
  const [tokens, setTokens] = useState<Map<PatchLine, Token[]> | null>(null);
  useEffect(() => {
    const lang = langForPath(path);
    if (!lang || lines.length > HIGHLIGHTED) return;
    let gone = false;
    const sides = [lines.filter((l) => l.kind === "ctx" || l.kind === "del"), lines.filter((l) => l.kind === "ctx" || l.kind === "add")];
    void Promise.all(sides.map((side) => highlightCode(side.map((l) => l.text).join("\n"), lang)))
      .then((read) => {
        if (gone) return;
        const all = new Map<PatchLine, Token[]>();
        read.forEach((of, i) => of?.forEach((line, n) => sides[i][n] && all.set(sides[i][n], line)));
        setTokens(all);
      })
      // Plain, as it is drawn already
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [path, lines]);
  return tokens;
}

export const DiffLines = memo(function DiffLines({
  path,
  lines,
  comments,
  onLine,
  onComment,
}: {
  path: string;
  lines: PatchLine[];
  comments: DiffComment[];
  /** Null: nothing can be said from here */
  onLine: ((side: DiffSide, number: number) => void) | null;
  onComment: (comment: DiffComment) => void;
}) {
  const t = useT();
  const [shown, setShown] = useState(PAGE);
  const tokens = useTokens(path, lines);
  const said = useMemo(() => {
    const at = new Map<string, DiffComment[]>();
    for (const c of comments) at.set(`${c.side}${c.end}`, [...(at.get(`${c.side}${c.end}`) ?? []), c]);
    return at;
  }, [comments]);
  return (
    <div className="pb-2 font-mono text-xs leading-5">
      {lines.slice(0, shown).map((l, i) => {
        if (l.kind === "hunk") return <div key={i} className={cn("h-2", i > 0 && "border-t")} />;
        const side: DiffSide = l.new !== null ? "new" : "old";
        const number = l[side];
        const parts = tokens?.get(l);
        const row = (
          <>
            <span className="w-10 shrink-0 pr-1 text-right text-muted-foreground tabular-nums select-none">{number ?? ""}</span>
            <span className="w-4 shrink-0 text-center text-muted-foreground select-none">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : ""}</span>
            <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">
              {parts
                ? parts.map((part, n) => (
                    <span key={n} style={part.color ? { color: part.color } : undefined}>
                      {part.content}
                    </span>
                  ))
                : l.text}
            </span>
          </>
        );
        const look = cn("flex w-full pr-3 text-left", ROW[l.kind]);
        return (
          <div key={i}>
            {onLine && number !== null ? (
              <button type="button" onClick={() => onLine(side, number)} className={cn(look, "active:bg-accent")}>
                {row}
              </button>
            ) : (
              <div className={look}>{row}</div>
            )}
            {(said.get(`${side}${number}`) ?? []).map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => onComment(c)}
                className="mx-3 my-1.5 block w-[calc(100%-1.5rem)] rounded-lg border bg-card px-3 py-2 text-left font-sans leading-relaxed whitespace-pre-wrap wrap-anywhere active:bg-accent"
              >
                {c.text}
              </button>
            ))}
          </div>
        );
      })}
      {lines.length > shown && (
        <button type="button" onClick={() => setShown((n) => n + PAGE)} className="h-11 w-full font-sans text-muted-foreground active:bg-accent">
          {t("remote.more")}
        </button>
      )}
    </div>
  );
});
