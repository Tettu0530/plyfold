// Parts of the message box that need no store: the phone's page (src/remote) draws them too
import { ChevronsUpDown } from "lucide-react";

import { cn } from "@/lib/utils";

/** The box's frame: what is written, and its controls under it */
export const COMPOSER_FRAME =
  "@container flex flex-col nested-radius border border-input bg-card transition-colors [--nested-padding:calc(var(--spacing)*1.5)] focus-within:border-ring";

export function ContextRing({ pct }: { pct: number }) {
  return (
    <svg viewBox="0 0 16 16" className="size-3.5 shrink-0 -rotate-90" fill="none" strokeWidth={2.5} aria-hidden>
      <circle cx={8} cy={8} r={6} className="stroke-foreground/20" />
      <circle cx={8} cy={8} r={6} className="stroke-foreground" pathLength={100} strokeDasharray={`${Math.min(pct, 100)} 100`} />
    </svg>
  );
}

/** Model and effort in one chip. `inside`: in the box's own row, where the room decides what is left out */
export function ModelLabel({
  logo,
  model,
  effort,
  inside = false,
}: {
  logo: React.ReactNode;
  model: string | null | undefined;
  effort: string | null | undefined;
  inside?: boolean;
}) {
  return (
    <>
      {model != null && (
        // The model name matters more than the effort, so it keeps its room and the effort gives way first
        <span className={cn("flex shrink items-center gap-1", inside ? "min-w-3 @[14rem]:min-w-12" : "min-w-12")}>
          {logo}
          <span className={cn("truncate font-semibold", inside && "hidden @[11rem]:inline")}>{model}</span>
        </span>
      )}
      {effort != null && (
        <span className={cn("min-w-0 shrink-[100] truncate text-muted-foreground", inside && model != null && "hidden @[18rem]:inline")}>{effort}</span>
      )}
      {/* Wrapped: the chip style hides a trailing svg (meant for Select's own chevron) */}
      <span className={cn("flex shrink-0", inside && "hidden @[18rem]:flex")}>
        <ChevronsUpDown className="size-3 text-muted-foreground" aria-hidden />
      </span>
    </>
  );
}
