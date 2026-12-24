// The parts of a message that need no store: the phone's page (src/remote) draws them too. Where there is no hover (a
// finger), what appears on hover is always there, and small buttons are larger
import { Check, Clock, Copy } from "lucide-react";
import { useEffect, useState } from "react";

import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { lastConversationItemIndex, waitingOnSubagents, type TranscriptItem } from "@/state/transcript";

export const ICON_BUTTON =
  "flex size-6 pointer-coarse:size-9 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40";

/** Copies the text on click and swaps the icon briefly */
export function CopyButton({ text, label }: { text: string; label?: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button
      type="button"
      aria-label={done ? t("message.copied") : (label ?? t("message.copy"))}
      title={done ? t("message.copied") : (label ?? t("message.copy"))}
      onClick={() => void navigator.clipboard.writeText(text).then(() => setDone(true))}
      className={ICON_BUTTON}
    >
      {done ? <Check className="size-3.5 text-working" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </button>
  );
}

export function ActionRow({ align, children }: { align: "start" | "end"; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        "flex gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 pointer-coarse:opacity-100 focus-within:opacity-100 has-data-[state=open]:opacity-100",
        align === "end" ? "justify-end" : "justify-start",
      )}
    >
      {children}
    </div>
  );
}

/** Label for the generating indicator: what's happening now, based on the last thing received */
export function workingLabel(items: TranscriptItem[], quiet = false) {
  // If a tool is running in this turn, show "running" whatever arrived last
  for (let i = items.length - 1; i >= 0 && items[i].kind !== "user" && items[i].kind !== "session_received"; i--) {
    const it = items[i];
    if (it.kind === "tool" && (it.status === "pending" || it.status === "in_progress")) return "message.running";
  }
  // The main agent is idle while its subagents work: say so instead of "thinking"
  if (waitingOnSubagents(items, quiet)) return "message.waitingSubagents";
  const last = items[lastConversationItemIndex(items)];
  if (!last || last.kind === "user") return "message.thinking";
  if (last.kind === "thought") return "message.thinking";
  if (last.kind === "tool") return last.status === "pending" || last.status === "in_progress" ? "message.running" : "message.thinking";
  if (last.kind === "agent") return "message.writing";
  if (last.kind === "plan") return "message.planning";
  return "message.thinking";
}

/** `resting`: the turn is open but nothing in it is moving (waiting for subagents): no shimmer, a clock instead */
export function Working({ label, resting = false }: { label: string; resting?: boolean }) {
  if (resting) {
    return (
      <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Clock className="size-3.5 shrink-0" aria-hidden />
        {label}
      </span>
    );
  }
  return (
    // Keyed by the label so the sweep restarts at the new width when it changes (see ToolCalls)
    <span key={label} role="status" className="shimmer text-xs">
      {label}
    </span>
  );
}
