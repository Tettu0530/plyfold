// A diff for a narrow screen: one column of line numbers, and long lines wrap
import { useState } from "react";

import { ROW } from "@/components/PatchLines";
import { useT } from "@/i18n";
import type { PatchLine } from "@/lib/patch";
import { cn } from "@/lib/utils";

const PAGE = 300;

export function DiffLines({ lines }: { lines: PatchLine[] }) {
  const t = useT();
  const [shown, setShown] = useState(PAGE);
  return (
    <div className="font-mono text-xs leading-5">
      {lines.slice(0, shown).map((l, i) =>
        l.kind === "hunk" ? (
          <div key={i} className={cn("h-2", i > 0 && "border-t")} />
        ) : (
          <div key={i} className={cn("flex pr-3", ROW[l.kind])}>
            <span className="w-10 shrink-0 pr-1 text-right text-muted-foreground tabular-nums select-none">{l.new ?? l.old ?? ""}</span>
            <span className="w-4 shrink-0 text-center text-muted-foreground select-none">{l.kind === "add" ? "+" : l.kind === "del" ? "−" : ""}</span>
            <span className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{l.text}</span>
          </div>
        ),
      )}
      {lines.length > shown && (
        <button type="button" onClick={() => setShown((n) => n + PAGE)} className="h-11 w-full font-sans text-muted-foreground">
          {t("remote.more")}
        </button>
      )}
    </div>
  );
}
