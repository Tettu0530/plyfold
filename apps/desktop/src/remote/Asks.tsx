import { CircleQuestionMark, Shield } from "lucide-react";
import { useState } from "react";

import { ASK_FRAME, AskText, rejectEndsTurn } from "@/components/pane/askParts";
import { QuestionForm } from "@/components/pane/QuestionForm";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { useSend } from "./computers";
import type { RemoteSession, RemoteWorkflow, Waiting } from "./feed";
import type { Failure } from "./send";
import { WorkflowAsk } from "./Workflows";

export interface AskProps {
  operate: boolean;
  onFailure: (failure: Failure | null) => void;
}

/** What the session waits for, above the message box. The buttons come after the whole command, so it is scrolled past
 * before it is allowed */
export function Asks({ session, waiting, asking, ...rest }: AskProps & { session: RemoteSession; waiting: Waiting[]; asking: RemoteWorkflow[] }) {
  if (waiting.length === 0 && asking.length === 0) return null;
  return (
    <div className="remote-asks flex max-h-[60%] shrink-0 flex-col gap-2 overflow-y-auto overscroll-contain px-3 pt-1 pb-2">
      {waiting.map((w) => (
        <Ask key={w.id} agent={session.agent} asked={w} {...rest} />
      ))}
      {asking.map((w) => (
        <WorkflowAsk key={w.id} workflow={w} {...rest} />
      ))}
    </div>
  );
}

/** One thing to answer. `agent`: whose session asks */
export function Ask(props: AskProps & { agent: string; asked: Waiting }) {
  const { asked, operate, onFailure } = props;
  const send = useSend();
  if (asked.kind !== "question" || !asked.schema || !operate) return <Permission {...props} />;
  return (
    <QuestionForm
      form={{ id: asked.id, message: asked.title, schema: asked.schema }}
      className="max-h-none shrink-0"
      onAnswer={async (answer) => {
        const failure = await send.form(asked.session_id, asked.id, answer);
        onFailure(failure);
        // Lets the form be sent again. The reason is shown on the page
        if (failure) throw new Error();
      }}
    />
  );
}

function Permission({ agent, asked, operate, onFailure }: AskProps & { agent: string; asked: Waiting }) {
  const t = useT();
  const send = useSend();
  const [busy, setBusy] = useState(false);
  const answer = async (option: string) => {
    setBusy(true);
    const failure = await send.permission(asked.session_id, asked.id, option);
    onFailure(failure);
    // Once done, the card goes with the next update from the computer
    if (failure) setBusy(false);
  };
  return (
    <div className={ASK_FRAME}>
      <AskText
        Icon={asked.kind === "question" ? CircleQuestionMark : Shield}
        title={asked.title}
        command={[asked.command, asked.detail].filter(Boolean).join("\n\n")}
      />
      {asked.kind === "permission" && operate && (
        <>
          {!asked.answers.some((a) => a.kind === "allow_once") && (
            <p className="text-xs text-muted-foreground">{t(asked.cut ? "remote.tooLong" : "remote.allowOnComputer")}</p>
          )}
          <div className="flex flex-wrap items-center gap-1.5">
            {asked.answers.map((a) => {
              const allow = a.kind === "allow_once";
              return (
                <Button
                  key={a.id}
                  size="sm"
                  variant={allow ? "default" : "outline"}
                  disabled={busy}
                  onClick={() => void answer(a.id)}
                  className="h-10 min-w-24 px-4"
                >
                  {t(allow ? "permission.allow" : rejectEndsTurn(agent, asked.id) ? "permission.denyAndEndTurn" : "permission.deny")}
                </Button>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
