import { api } from "@/lib/api";
import type { AgentForm } from "@/lib/types";
import { QuestionForm } from "./QuestionForm";

export function QuestionForms({ session, forms }: { session: string; forms: AgentForm[] }) {
  if (!forms.length) return null;
  return (
    <div className="flex flex-col gap-2 py-1">
      {forms.map((form) => (
        <QuestionForm
          key={form.id}
          form={form}
          className={forms.length > 1 ? "max-h-[30vh]" : "max-h-[45vh]"}
          onAnswer={(answer) => api.answerForm(session, form.id, answer)}
        />
      ))}
    </div>
  );
}
