// What an agent asked and what was answered, in the conversation. No store here: the phone's page (src/remote) draws it too
import { Check, CircleX, MessageCircleQuestionMark, SkipForward } from "lucide-react";
import { memo, useEffect, useState } from "react";

import { useT } from "@/i18n";
import type { QuestionCallItem, QuestionStatus } from "@/state/transcript";
import { Spinner } from "../agentLogo";
import { Marked } from "./Marked";
import { Output, TOOL_FRAME, ToolDisclosure } from "./ToolCalls";

function QuestionStatusBadge({ status }: { status: QuestionStatus }) {
  const t = useT();
  switch (status) {
    case "pending":
      return (
        <span className="flex items-center gap-1 text-xs text-permission">
          <Spinner className="size-3.5" aria-hidden />
          {t("transcript.questionPending")}
        </span>
      );
    case "answered":
      return (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <Check className="size-3.5" aria-hidden />
          {t("transcript.questionAnswered")}
        </span>
      );
    case "declined":
      return (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <SkipForward className="size-3.5" aria-hidden />
          {t("transcript.questionSkipped")}
        </span>
      );
    case "withdrawn":
      return (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <CircleX className="size-3.5" aria-hidden />
          {t("transcript.questionWithdrawn")}
        </span>
      );
    case "cancelled":
      return (
        <span className="flex items-center gap-1 text-xs text-muted-foreground">
          <CircleX className="size-3.5" aria-hidden />
          {t("transcript.questionCancelled")}
        </span>
      );
  }
}

export const QuestionCall = memo(function QuestionCall({
  item,
  itemIndex,
  query,
  active,
}: {
  item: QuestionCallItem;
  itemIndex: number;
  query?: string;
  active: number | null;
}) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const current = active != null;
  const open = expanded || current;
  useEffect(() => {
    if (current) setExpanded(true);
  }, [current]);

  const rawTitle = item.question || item.entries[0]?.label || t("permission.question");
  const title = rawTitle.split("\n")[0].trim() || t("permission.question");
  const singleChoice = item.entries.length === 1 && item.entries[0].key === "choice";
  const singleIdenticalEntry = !singleChoice && item.entries.length === 1 && item.question && item.entries[0].label === item.question;
  // The header already shows a one-line question
  const showPrompt = !!item.question && !singleIdenticalEntry && item.question.trim() !== title;
  const answerOf = (entry: QuestionCallItem["entries"][number]) =>
    entry.booleanAnswer !== undefined ? t(entry.booleanAnswer ? "permission.questionYes" : "permission.questionNo") : entry.answer || undefined;
  const anyAnswer = item.entries.some((entry) => answerOf(entry) !== undefined);
  // Once answered, show what was answered: fields left empty (an optional "Other" note) and the agent's echo of the
  // questions add nothing
  const entries = item.status !== "pending" && anyAnswer ? item.entries.filter((entry) => answerOf(entry) !== undefined) : item.entries;
  const markHeader = !!query && !!item.question && !open;

  return (
    <div data-find-item={itemIndex} className={TOOL_FRAME}>
      <ToolDisclosure
        icon={MessageCircleQuestionMark}
        title={title}
        markedTitle={markHeader ? <Marked text={title} query={query} active={active} /> : undefined}
        titleClassName="text-xs"
        status={<QuestionStatusBadge status={item.status} />}
        open={open}
        onToggle={() => setExpanded((v) => !v)}
      >
        <div className="flex flex-col gap-2.5 border-t px-3 py-2.5">
          {showPrompt && (
            <p className="m-0 text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground/90 select-text">
              {query ? <Marked text={item.question} query={query} active={active} /> : item.question}
            </p>
          )}
          {singleChoice ? (
            (() => {
              const entry = item.entries[0];
              if (entry.answer) {
                return (
                  <div className="flex items-start gap-2 rounded-md bg-background px-2.5 py-1.5 text-xs select-text">
                    <Check className="mt-0.5 size-3.5 shrink-0 text-working" aria-hidden />
                    <span className="min-w-0 whitespace-pre-wrap wrap-anywhere text-foreground">{entry.answer}</span>
                  </div>
                );
              }
              if (entry.options?.length) {
                return (
                  <ul className="m-0 flex list-none flex-col gap-1 p-0">
                    {entry.options.map((opt, idx) => (
                      <li
                        key={idx}
                        className="rounded-md bg-background/60 px-2.5 py-1 text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
                      >
                        {opt}
                      </li>
                    ))}
                  </ul>
                );
              }
              return null;
            })()
          ) : entries.length > 0 ? (
            <div className="flex flex-col gap-2">
              {entries.map((entry, idx) => {
                const answerText = answerOf(entry);
                const markLabel = singleIdenticalEntry && idx === 0 && !!query;
                return (
                  <div key={entry.key} className="flex flex-col gap-1">
                    <div className="text-xs leading-relaxed font-medium whitespace-pre-wrap wrap-anywhere text-foreground/90 select-text">
                      {markLabel ? <Marked text={entry.label} query={query} active={active} /> : entry.label}
                    </div>
                    {entry.description && (
                      <p className="m-0 text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text">{entry.description}</p>
                    )}
                    {answerText !== undefined ? (
                      <div className="flex items-start gap-2 rounded-md bg-background px-2.5 py-1.5 text-xs select-text">
                        <Check className="mt-0.5 size-3.5 shrink-0 text-working" aria-hidden />
                        <span className="min-w-0 whitespace-pre-wrap wrap-anywhere text-foreground">{answerText}</span>
                      </div>
                    ) : entry.options?.length && item.status === "pending" ? (
                      <ul className="m-0 flex list-none flex-col gap-1 p-0">
                        {entry.options.map((opt, optIdx) => (
                          <li
                            key={optIdx}
                            className="rounded-md bg-background/60 px-2.5 py-1 text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text"
                          >
                            {opt}
                          </li>
                        ))}
                      </ul>
                    ) : item.status === "answered" && !item.rawResult ? (
                      <p className="m-0 text-xs text-muted-foreground">{t("transcript.questionNoAnswer")}</p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}
          {item.rawResult && !anyAnswer && <Output text={item.rawResult} />}
        </div>
      </ToolDisclosure>
    </div>
  );
});
