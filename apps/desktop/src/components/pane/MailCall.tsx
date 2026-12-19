// A message the agent sent to another session (plyfold-mailbox send_message), shown as its own card in the transcript:
// to whom, what it said, and whether it went, is waiting for the person, or was declined
import { useState } from "react";
import { Ban, ChevronRight, CircleCheck, CircleX, Send, ShieldQuestion } from "lucide-react";

import { useT, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";
import type { ToolCall } from "@/state/transcript";
import { useStore } from "@/state/store";
import { Spinner } from "../icons";

/** Plyfold's send_message tool, however the agent names its MCP tools */
export function isMailCall(tool: Pick<ToolCall, "toolName" | "title">): boolean {
  const name = `${tool.toolName ?? ""} ${tool.title}`;
  return /plyfold[-_]mailbox/.test(name) && /(?:^|[^a-z])send_message(?![a-z_])/i.test(name);
}

type MailState = "sending" | "asking" | "sent" | "declined" | "answered" | "failed";

/** What Plyfold answered: {status, session_id} or {error} */
export function mailOutcome(result: string): { status: string | null; session: string | null; error: string | null } {
  const text = result.trim();
  const start = text.indexOf("{");
  if (start < 0) return { status: null, session: null, error: text || null };
  try {
    const v = JSON.parse(text.slice(start)) as { status?: unknown; session_id?: unknown; error?: unknown };
    const str = (x: unknown) => (typeof x === "string" ? x : null);
    return { status: str(v.status), session: str(v.session_id), error: str(v.error) };
  } catch {
    return { status: null, session: null, error: null };
  }
}

const STATES: Record<MailState, { label: MessageKey; Icon: typeof Send; color: string }> = {
  sending: { label: "transcript.mailSending", Icon: Send, color: "text-muted-foreground" },
  asking: { label: "transcript.mailAsking", Icon: ShieldQuestion, color: "text-permission" },
  sent: { label: "transcript.mailSent", Icon: CircleCheck, color: "text-working" },
  declined: { label: "transcript.mailDeclined", Icon: Ban, color: "text-muted-foreground" },
  answered: { label: "transcript.mailAnsweredLater", Icon: CircleCheck, color: "text-muted-foreground" },
  failed: { label: "transcript.mailFailed", Icon: CircleX, color: "text-error" },
};

/** Longer than this, the text is folded to its first lines */
const FOLD_AT = 280;

export function MailCall({ tool, sessionId }: { tool: ToolCall; sessionId?: string }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const outcome = mailOutcome(tool.result);
  const to = tool.mail?.to ?? outcome.session;
  const text = tool.mail?.text ?? "";
  const title = useStore((s) => (to ? s.records[to]?.title : undefined));
  const waiting = useStore((s) => !!sessionId && (s.mailAsks[sessionId] ?? []).some((a) => a.to.id === to && a.text === text));
  const done = tool.status === "completed" || tool.status === "failed";
  const state: MailState =
    tool.status === "failed" || outcome.error
      ? "failed"
      : waiting
        ? "asking"
        : outcome.status === "queued"
          ? "sent"
          : outcome.status === "declined"
            ? "declined"
            : outcome.status === "awaiting_approval"
              ? "answered"
              : done
                ? "failed"
                : "sending";
  const { label, Icon, color } = STATES[state];
  const long = text.length > FOLD_AT || text.split("\n").length > 4;
  return (
    <div className="overflow-hidden rounded-[10px] border bg-card text-xs">
      <div className="flex min-w-0 items-center gap-2 px-2.5 py-2">
        <Send className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        {to && title ? (
          <button
            type="button"
            onClick={() => void useStore.getState().openInPane(to).catch(console.error)}
            className="min-w-0 truncate rounded-sm text-left font-medium hover:underline"
          >
            {t("transcript.mailTo", { title })}
          </button>
        ) : (
          <span className="min-w-0 truncate font-medium">{t("transcript.mailToUnknown")}</span>
        )}
        <span className="grow" />
        <span className={cn("flex shrink-0 items-center gap-1", color)}>
          {state === "sending" ? <Spinner className="size-3.5" aria-hidden /> : <Icon className="size-3.5" aria-hidden />}
          {t(label)}
        </span>
      </div>
      {text && (
        <div className="border-t px-3 py-2">
          <p className={cn("m-0 whitespace-pre-wrap text-muted-foreground wrap-anywhere", long && !open && "line-clamp-4")}>{text}</p>
          {long && (
            <button
              type="button"
              aria-expanded={open}
              onClick={() => setOpen((v) => !v)}
              className="mt-1 flex items-center gap-1 rounded-md px-1 text-muted-foreground hover:bg-accent hover:text-foreground"
            >
              <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", open && "rotate-90")} aria-hidden />
              {open ? t("transcript.mailLess") : t("transcript.mailMore")}
            </button>
          )}
        </div>
      )}
      {state === "failed" && outcome.error && <p className="m-0 border-t px-3 py-2 wrap-anywhere text-error">{outcome.error.slice(0, 300)}</p>}
    </div>
  );
}
