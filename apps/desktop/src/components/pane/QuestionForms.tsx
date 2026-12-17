import { Check, MessageCircleQuestionMark, SkipForward } from "lucide-react";
import { useId, useState, type SetStateAction } from "react";

import { Input } from "@/components/ui/input";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { AgentForm, FormAnswer, FormChoice, FormField, FormValue } from "@/lib/types";
import { cn } from "@/lib/utils";

export function QuestionForms({ session, forms }: { session: string; forms: AgentForm[] }) {
  if (!forms.length) return null;
  return (
    <div className="flex flex-col gap-2 py-1">
      {forms.map((form) => (
        <QuestionForm key={form.id} session={session} form={form} many={forms.length > 1} />
      ))}
    </div>
  );
}

// The card keeps its rounded frame and its buttons in place; only the question and its fields scroll
function QuestionForm({ session, form, many }: { session: string; form: AgentForm; many: boolean }) {
  const t = useT();
  const title = useId();
  const fields = Object.entries(form.schema.properties);
  const mandatory = new Set(form.schema.required ?? []);
  const [answers, setAnswers] = useState(
    () =>
      new Map(
        fields.flatMap(([key, field]) => (field?.default != null && validAnswer(field, field.default, mandatory.has(key)) ? [[key, field.default]] : [])),
      ),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const answer = async (response: FormAnswer) => {
    setBusy(true);
    setError("");
    try {
      await api.answerForm(session, form.id, response);
    } catch (error) {
      setError(String(error));
      setBusy(false);
    }
  };

  return (
    <form
      aria-labelledby={title}
      className={cn("flex min-h-0 flex-col gap-3 nested-surface-3 border bg-card text-sm", many ? "max-h-[30vh]" : "max-h-[45vh]")}
      onSubmit={(event) => {
        event.preventDefault();
        if (
          [...mandatory].some((key) => !answers.has(key)) ||
          [...answers].some(([key, value]) => !validAnswer(form.schema.properties[key], value, mandatory.has(key)))
        ) {
          setError(t("permission.questionInvalid"));
          return;
        }
        void answer({ action: "accept", content: Object.fromEntries(answers) });
      }}
    >
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto overscroll-contain">
        <div className="flex items-start gap-2">
          <MessageCircleQuestionMark className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          <p id={title} className="font-medium whitespace-pre-wrap wrap-anywhere" role="status">
            {form.message || t("permission.question")}
          </p>
        </div>
        <fieldset disabled={busy} className="flex min-w-0 flex-col gap-3">
          {fields.map(([key, field]) => (
            <QuestionField
              key={key}
              name={key}
              field={field}
              required={mandatory.has(key)}
              value={answers.get(key)}
              onChange={(change) => {
                setError("");
                setAnswers((current) => {
                  const value = typeof change === "function" ? change(current.get(key)) : change;
                  const next = new Map(current);
                  if (value === undefined || (Array.isArray(value) && !value.length && !mandatory.has(key))) next.delete(key);
                  else next.set(key, value);
                  return next;
                });
              }}
            />
          ))}
        </fieldset>
      </div>
      {error && (
        <p role="alert" className="text-xs text-error">
          {error}
        </p>
      )}
      <div className="flex shrink-0 flex-wrap gap-2">
        <button
          type="submit"
          disabled={busy}
          className="flex h-7 items-center gap-1.5 rounded-md bg-primary px-2.5 text-primary-foreground disabled:opacity-40"
        >
          <Check className="size-3.5" aria-hidden />
          {t("permission.questionSend")}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void answer({ action: "decline" })}
          className="flex h-7 items-center gap-1.5 rounded-md px-2.5 text-muted-foreground hover:bg-accent disabled:opacity-40"
        >
          <SkipForward className="size-3.5" aria-hidden />
          {t("permission.questionSkip")}
        </button>
      </div>
    </form>
  );
}

function choices(field: FormField): FormChoice[] | undefined {
  if (field.type !== "array" && field.type !== "string") return;
  const titled = field.type === "array" ? field.items?.anyOf : field.oneOf;
  const values = field.type === "array" ? field.items?.enum : field.enum;
  if (Array.isArray(titled)) return titled.filter((option) => typeof option?.const === "string");
  if (Array.isArray(values)) return values.filter((value) => typeof value === "string").map((value) => ({ const: value }));
}

function validAnswer(field: FormField, value: FormValue, required: boolean): boolean {
  if (!field) return false;
  const options = choices(field);
  if (field.type === "array") {
    return (
      !!options &&
      Array.isArray(value) &&
      value.length >= (field.minItems ?? Number(required)) &&
      value.length <= (field.maxItems ?? Infinity) &&
      value.every((item) => options.some((option) => option.const === item))
    );
  }
  if (field.type === "string") {
    if (typeof value !== "string") return false;
    const length = [...value].length;
    return length >= (field.minLength ?? 0) && length <= (field.maxLength ?? Infinity) && (!options || options.some((option) => option.const === value));
  }
  if (field.type === "boolean") return typeof value === "boolean";
  if (field.type === "integer" || field.type === "number") {
    return (
      typeof value === "number" &&
      Number.isFinite(value) &&
      (field.type === "number" || Number.isSafeInteger(value)) &&
      value >= (field.minimum ?? -Infinity) &&
      value <= (field.maximum ?? Infinity)
    );
  }
  return false;
}

function QuestionField({
  name,
  field,
  required,
  value,
  onChange,
}: {
  name: string;
  field: FormField;
  required: boolean;
  value: FormValue | undefined;
  onChange: (change: SetStateAction<FormValue | undefined>) => void;
}) {
  const t = useT();
  const id = useId();
  const label = typeof field?.title === "string" && field.title ? field.title : name;
  const description = typeof field?.description === "string" ? field.description : undefined;
  const options = field && choices(field);

  if (options) {
    return (
      <fieldset className="min-w-0 space-y-1.5">
        <legend className="font-medium wrap-anywhere">{label}</legend>
        {description && <p className="text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground">{description}</p>}
        {options.map((option) => {
          const multiple = field.type === "array";
          const selected = Array.isArray(value) ? value : [];
          const checked = multiple ? selected.includes(option.const) : value === option.const;
          return (
            <button
              key={option.const}
              type="button"
              aria-pressed={checked}
              disabled={multiple && !checked && selected.length >= (field.maxItems ?? Infinity)}
              onClick={() =>
                onChange((current) => {
                  if (!multiple) return current === option.const ? undefined : option.const;
                  const picks = Array.isArray(current) ? current : [];
                  if (picks.includes(option.const)) return picks.filter((item) => item !== option.const);
                  return picks.length < (field.maxItems ?? Infinity) ? [...picks, option.const] : picks;
                })
              }
              className={cn(
                "flex w-full items-start gap-2 rounded-md border px-2.5 py-1.5 text-left hover:bg-accent disabled:opacity-40",
                checked ? "border-foreground/40 bg-muted" : "border-input",
              )}
            >
              <Check className={cn("mt-0.5 size-3 shrink-0", !checked && "invisible")} aria-hidden />
              <span className="min-w-0 wrap-anywhere">
                {typeof option.title === "string" && option.title ? option.title : option.const}
                {typeof option.description === "string" && option.description && (
                  <span className="block text-xs whitespace-pre-wrap text-muted-foreground">{option.description}</span>
                )}
              </span>
            </button>
          );
        })}
      </fieldset>
    );
  }

  const numeric = field?.type === "number" || field?.type === "integer";
  const descId = description ? `${id}-description` : undefined;
  const type = numeric ? "number" : field?.format === "uri" ? "url" : field?.format === "email" || field?.format === "date" ? field.format : "text";
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor={id} className="font-medium wrap-anywhere">
        {label}
      </label>
      {description && (
        <p id={descId} className="text-xs whitespace-pre-wrap wrap-anywhere text-muted-foreground">
          {description}
        </p>
      )}
      {field?.type === "boolean" ? (
        <select
          id={id}
          required={required}
          aria-describedby={descId}
          value={value === undefined ? "" : String(value)}
          onChange={(event) => onChange(event.target.value ? event.target.value === "true" : undefined)}
          className="h-8 self-start rounded-md border border-input bg-background px-2"
        >
          <option value="">—</option>
          <option value="true">{t("permission.questionYes")}</option>
          <option value="false">{t("permission.questionNo")}</option>
        </select>
      ) : field?.type === "string" || numeric ? (
        <Input
          id={id}
          type={type}
          value={numeric ? undefined : typeof value === "string" ? value : ""}
          defaultValue={numeric && typeof value === "number" ? value : undefined}
          required={required}
          aria-describedby={descId}
          autoComplete="off"
          minLength={field.minLength}
          maxLength={field.maxLength}
          pattern={field.pattern}
          min={field.minimum}
          max={field.maximum}
          step={field.type === "integer" ? 1 : "any"}
          onChange={(event) => onChange(event.target.value === "" ? undefined : numeric ? event.target.valueAsNumber : event.target.value)}
          className="h-8"
        />
      ) : (
        <p className="text-xs text-muted-foreground">{t("permission.questionUnsupported")}</p>
      )}
    </div>
  );
}
