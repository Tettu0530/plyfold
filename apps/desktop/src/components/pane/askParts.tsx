// The look of what waits for the person's answer. No store here: the phone's page (src/remote) draws it too
import type { LucideIcon } from "lucide-react";

export const ASK_FRAME =
  "flex flex-col gap-2.5 nested-surface-3 border border-permission/35 bg-card/80 shadow-[0_8px_24px_var(--shadow-color),inset_0_1px_0_rgba(255,255,255,.06)] backdrop-blur-xl backdrop-saturate-150";

export function AskText({ Icon, title, command }: { Icon: LucideIcon; title: string; command?: string | null }) {
  return (
    <>
      <div className="flex shrink-0 items-start gap-2">
        <Icon className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
        <span className="min-w-0 font-medium wrap-anywhere">{title}</span>
      </div>
      {command && (
        <code className="block shrink-0 rounded-lg bg-background px-2.5 py-1.5 font-mono text-xs leading-relaxed wrap-anywhere whitespace-pre-wrap">
          {command}
        </code>
      )}
    </>
  );
}
