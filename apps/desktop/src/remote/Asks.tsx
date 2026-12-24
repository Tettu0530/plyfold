import { CircleQuestionMark, Shield } from "lucide-react";
import { useState } from "react";

import { QuestionForm } from "@/components/pane/QuestionForm";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import type { RemoteSession, Waiting } from "./feed";
import { send, type Failure } from "./send";

/** What the session waits for. The buttons come after the whole command, so it is scrolled past before it is allowed */
export function Asks({
  session,
  waiting,
  operate,
  onFailure,
}: {
  session: RemoteSession;
  waiting: Waiting[];
  operate: boolean;
  onFailure: (failure: Failure | null) => void;
}) {
  if (waiting.length === 0) return null;
  return (
    <div className="remote-asks flex max-h-[60%] shrink-0 flex-col gap-4 overflow-y-auto overscroll-contain border-t px-4 py-3">
      {waiting.map((w) => (
        <Ask key={w.id} session={session} asked={w} operate={operate} onFailure={onFailure} />
      ))}
    </div>
  );
}

interface AskProps {
  session: RemoteSession;
  asked: Waiting;
  operate: boolean;
  onFailure: (failure: Failure | null) => void;
}

/** One thing to answer */
export function Ask(props: AskProps) {
  const { session, asked, operate, onFailure } = props;
  if (asked.kind !== "question" || !asked.schema || !operate) return <Permission {...props} />;
  return (
    <QuestionForm
      form={{ id: asked.id, message: asked.title, schema: asked.schema }}
      className="shrink-0 rounded-none border-0 bg-transparent p-0"
      onAnswer={async (answer) => {
        const failure = await send.form(session.id, asked.id, answer);
        onFailure(failure);
        // Lets the form be sent again. The reason is shown on the page
        if (failure) throw new Error();
      }}
    />
  );
}

function Permission({ session, asked, operate, onFailure }: AskProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const Icon = asked.kind === "question" ? CircleQuestionMark : Shield;
  const what = asked.command ?? asked.detail;
  const answer = async (option: string) => {
    setBusy(true);
    const failure = await send.permission(session.id, asked.id, option);
    onFailure(failure);
    // Once done, the card goes with the next update from the computer
    if (failure) setBusy(false);
  };
  return (
    <div className="flex shrink-0 flex-col gap-3">
      <p className="flex gap-2 font-medium">
        <Icon className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
        <span className="min-w-0 break-words">{asked.title}</span>
      </p>
      {what && <pre className="rounded-md bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{what}</pre>}
      {asked.kind === "permission" && operate && (
        <>
          {!asked.answers.some((a) => a.kind === "allow_once") && (
            <p className="text-xs text-muted-foreground">{t(asked.cut ? "remote.tooLong" : "remote.allowOnComputer")}</p>
          )}
          <div className="flex gap-2">
            {asked.answers.map((a) => {
              const allow = a.kind === "allow_once";
              return (
                <button
                  key={a.id}
                  type="button"
                  disabled={busy}
                  onClick={() => void answer(a.id)}
                  className={cn("h-11 grow basis-0 rounded-md px-3 font-medium disabled:opacity-50", allow ? "bg-primary text-primary-foreground" : "border")}
                >
                  {t(allow ? "permission.allow" : session.agent === "codex" ? "permission.denyAndEndTurn" : "permission.deny")}
                </button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
