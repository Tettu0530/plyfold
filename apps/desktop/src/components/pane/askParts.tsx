// The look of what waits for the person's answer. No store here: the phone's page (src/remote) draws it too
import type { LucideIcon } from "lucide-react";

export const ASK_FRAME =
  "flex flex-col gap-2.5 nested-surface-3 border border-permission/35 bg-card/80 shadow-[0_8px_24px_var(--shadow-color),inset_0_1px_0_rgba(255,255,255,.06)] backdrop-blur-xl backdrop-saturate-150";

/** What goes with a command, or names the file when there is none: what is allowed beside what the title says. The agent's
 * own words about it and how long it may take change nothing about what is allowed (the phone's page leaves out the same) */
export function askDetails(input: Record<string, unknown> | undefined, commandKey: string | null, title: string): [string, string][] {
  const text = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
  const entries = Object.entries(input ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== "");
  if (commandKey) return entries.filter(([k]) => k !== commandKey && k !== "description" && k !== "timeout").map(([k, v]) => [k, text(v)]);
  const paths = ["file_path", "filePath", "path", "notebook_path"];
  return entries.filter(([k, v]) => paths.includes(k) && typeof v === "string" && !title.includes(v)).map(([k, v]) => [k, text(v)]);
}

/**
 * Whether declining ends the turn. It differs by agent (docs/probe-findings.md), and a card Plyfold shows for itself
 * (its id starts with "plyfold-") never does
 */
export const rejectEndsTurn = (agent: string, permissionId: string) => agent === "codex" && !permissionId.startsWith("plyfold-");

export function AskText({ Icon, title, command, details = [] }: { Icon: LucideIcon; title: string; command?: string | null; details?: [string, string][] }) {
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
      {details.length > 0 && (
        <dl className="flex shrink-0 flex-col gap-1 px-2.5 font-mono text-xs leading-relaxed">
          {details.map(([key, value]) => (
            <div key={key} className="flex min-w-0 gap-2">
              <dt className="shrink-0 text-muted-foreground">{key}</dt>
              <dd className="min-w-0 wrap-anywhere whitespace-pre-wrap">{value}</dd>
            </div>
          ))}
        </dl>
      )}
    </>
  );
}
