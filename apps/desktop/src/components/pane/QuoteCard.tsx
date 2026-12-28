// What the message being written replies to, inside the message box
import { Reply, X } from "lucide-react";

import { useT } from "@/i18n";
import { compactQuote } from "@/lib/quote";
import { cn } from "@/lib/utils";

export function QuoteCard({ quote, onRemove, className }: { quote: string; onRemove: () => void; className?: string }) {
  const t = useT();
  return (
    <div data-quote className={cn("flex items-start gap-2 rounded-md bg-muted px-2.5 py-1.5", className)}>
      <Reply className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <p className="m-0 line-clamp-3 min-w-0 grow text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap text-muted-foreground">{compactQuote(quote)}</p>
      <button
        type="button"
        aria-label={t("side.removeQuote")}
        title={t("side.removeQuote")}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onRemove}
        className="flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground pointer-coarse:-my-1.5 pointer-coarse:-mr-2 pointer-coarse:size-9 hover:bg-accent hover:text-foreground"
      >
        <X className="size-3" aria-hidden />
      </button>
    </div>
  );
}
