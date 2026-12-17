// A question a running Superweave program put to the person (plyfold.ask), above the composer like the agent's own
// questions. The program waits until it is answered or the workflow is stopped
import { Check, Network, Square } from "lucide-react";
import { useId, useState } from "react";

import { Input } from "@/components/ui/input";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { WorkflowQuestion as Question } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";

/** The workflow of this session whose program waits for an answer, if any */
function askingWorkflow(s: ReturnType<typeof useStore.getState>, sessionId: string): string | null {
  for (const id of s.workflowsBySession[sessionId] ?? []) {
    const w = s.workflows[id];
    if (w?.status === "running" && w.question) return id;
  }
  return null;
}

export function WorkflowQuestions({ sessionId }: { sessionId: string }) {
  const id = useStore((s) => askingWorkflow(s, sessionId));
  const workflow = useStore((s) => (id ? s.workflows[id] : undefined));
  if (!workflow?.question) return null;
  // A new question starts with nothing picked
  return <QuestionCard key={`${workflow.id}:${workflow.question.question}`} id={workflow.id} title={workflow.title} question={workflow.question} />;
}

/** What the answer is from the picks and the written text, or null while there is nothing to send */
export function answerOf(question: Question, picked: string[], written: string): string | string[] | null {
  const text = question.other ? written.trim() : "";
  if (question.multiple) {
    const all = text ? [...picked, text] : picked;
    return all.length ? all : null;
  }
  return text || picked[0] || null;
}

function QuestionCard({ id, title, question }: { id: string; title: string; question: Question }) {
  const t = useT();
  const heading = useId();
  const [picked, setPicked] = useState<string[]>([]);
  const [written, setWritten] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const answer = answerOf(question, picked, written);

  const run = (action: () => Promise<void>) => {
    setBusy(true);
    setError("");
    action()
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <form
      aria-labelledby={heading}
      className="flex max-h-[45vh] min-h-0 flex-col gap-3 nested-surface-3 border border-permission/35 bg-card text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        if (answer != null) run(() => api.answerWorkflow(id, answer));
      }}
    >
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain">
        <div className="flex items-start gap-2">
          <Network className="mt-0.5 size-4 shrink-0 text-permission" aria-hidden />
          <div className="min-w-0">
            <p className="m-0 text-xs text-muted-foreground wrap-anywhere">{t("subagent.wfQuestionFrom", { title })}</p>
            <p id={heading} className="m-0 font-medium whitespace-pre-wrap wrap-anywhere" role="status">
              {question.question}
            </p>
          </div>
        </div>
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-1.5">
          {question.options.map((option) => {
            const checked = picked.includes(option.label);
            return (
              <button
                key={option.label}
                type="button"
                aria-pressed={checked}
                onClick={() => {
                  setError("");
                  setPicked((current) =>
                    question.multiple ? (checked ? current.filter((l) => l !== option.label) : [...current, option.label]) : checked ? [] : [option.label],
                  );
                  // One answer: a choice replaces what was written
                  if (!question.multiple && !checked) setWritten("");
                }}
                className={cn(
                  "flex w-full items-start gap-2 rounded-md border px-2.5 py-1.5 text-left hover:bg-accent disabled:opacity-40",
                  checked ? "border-foreground/40 bg-muted" : "border-input",
                )}
              >
                <Check className={cn("mt-0.5 size-3 shrink-0", !checked && "invisible")} aria-hidden />
                <span className="min-w-0 wrap-anywhere">
                  {option.label}
                  {option.description && <span className="block text-xs whitespace-pre-wrap text-muted-foreground">{option.description}</span>}
                </span>
              </button>
            );
          })}
          {question.other && (
            <Input
              aria-label={t("subagent.wfQuestionWrite")}
              placeholder={t(question.options.length ? "subagent.wfQuestionWriteOther" : "subagent.wfQuestionWrite")}
              value={written}
              maxLength={4000}
              autoComplete="off"
              autoFocus={!question.options.length}
              onChange={(event) => {
                setError("");
                setWritten(event.target.value);
                if (!question.multiple && event.target.value.trim()) setPicked([]);
              }}
              className="h-8"
            />
          )}
        </fieldset>
      </div>
      {error && (
        <p role="alert" className="m-0 text-xs wrap-anywhere text-error">
          {error}
        </p>
      )}
      <div className="flex shrink-0 flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy || answer == null}
          className="flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-primary-foreground disabled:opacity-40"
        >
          <Check className="size-3.5" aria-hidden />
          {t("permission.questionSend")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => run(() => api.stopWorkflow(id))}
          className="flex h-7 items-center gap-1.5 rounded-md px-2.5 text-muted-foreground hover:bg-accent disabled:opacity-40"
        >
          <Square className="size-3.5" aria-hidden />
          {t("subagent.wfQuestionStop")}
        </button>
      </div>
    </form>
  );
}
