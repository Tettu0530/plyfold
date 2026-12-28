// Starting an Ultra Workflow from the window: the goal, the orchestrator's profile, and (one click away) the same
// limits the approval card shows. Sending it asks for approval exactly as run_ultra_workflow does, so the card above
// the composer follows
import { useProfilesOf } from "@/state/store/links";
import { useState } from "react";
import { ChevronRight, Send, Workflow, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT, type MessageKey } from "@/i18n";
import { api } from "@/lib/api";
import { PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import type { ProfileSummary } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { profileTitle, ProviderLogo } from "../icons";
import { Keys } from "../Keys";
import {
  checkUltraForm,
  commandLines,
  defaultUltraForm,
  MAX_COMMAND_BYTES,
  MAX_COMMANDS,
  MAX_CONCURRENCY,
  MAX_GOAL_BYTES,
  MAX_PROFILES,
  MAX_SESSIONS,
  type UltraField,
  type UltraForm,
} from "./ultraForm";
import { AccessPicker } from "./workflowParts";

function FieldError({ field, errors }: { field: UltraField; errors: Partial<Record<UltraField, string>> | null }) {
  const message = errors?.[field];
  return message ? <p className="m-0 text-xs text-error">{message}</p> : null;
}

function NumberField({
  label,
  value,
  onChange,
  invalid,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  invalid: boolean;
  placeholder?: string;
}) {
  return (
    <label className="flex flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <input
        {...PLAIN_TEXT}
        inputMode="numeric"
        value={value}
        placeholder={placeholder}
        aria-invalid={invalid}
        onChange={(e) => onChange(e.target.value)}
        className="h-7 w-full min-w-0 rounded-md border border-input bg-transparent px-2 font-mono text-xs tabular outline-none placeholder:text-muted-foreground focus-visible:border-ring aria-invalid:border-error"
      />
    </label>
  );
}

/**
 * What a workflow may do besides its goal and orchestrator: the profiles its tasks may use, the access ceiling, the
 * commands its checks may run, and the limits. Folded by default; the summary line says what is set
 */
export function UltraSettings({
  form,
  onChange,
  errors,
  profiles,
}: {
  form: UltraForm;
  onChange: (next: Partial<UltraForm>) => void;
  errors: Partial<Record<UltraField, string>> | null;
  profiles: readonly ProfileSummary[];
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const commands = commandLines(form.commands).length;
  const hasError = !!errors && (["profiles", "commands", "maxSessions", "concurrency", "budget"] as const).some((f) => errors[f]);
  const toggleProfile = (name: string) =>
    onChange({ profiles: form.profiles.includes(name) ? form.profiles.filter((p) => p !== name) : [...form.profiles, name] });
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        aria-expanded={open || hasError}
        onClick={() => setOpen((o) => !o)}
        className="flex w-fit items-center gap-1 rounded-md px-1 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <ChevronRight className={cn("size-3.5 transition-transform motion-reduce:transition-none", (open || hasError) && "rotate-90")} aria-hidden />
        {t("subagent.ultraSettings")}
        <span className="flex gap-x-2 font-mono tabular">
          <span>{t("subagent.wfMaxSessions", { count: form.maxSessions.trim() || "—" })}</span>
          <span>{t("subagent.wfConcurrency", { count: form.concurrency.trim() || "—" })}</span>
          {commands > 0 && <span>{t("subagent.ultraCommandCount", { count: commands })}</span>}
        </span>
      </button>
      {(open || hasError) && (
        <div className="flex flex-col gap-3 pl-5">
          <fieldset className="m-0 flex flex-col gap-1 border-0 p-0">
            <legend className="mb-1 text-xs text-muted-foreground">{t("subagent.ultraTaskProfiles")}</legend>
            <ul className="m-0 flex max-h-32 list-none flex-col gap-0.5 overflow-y-auto p-0">
              {profiles.map((p) => (
                <li key={p.name}>
                  <label className="flex h-6 items-center gap-2 rounded-md px-1 text-xs hover:bg-accent">
                    <input type="checkbox" checked={form.profiles.includes(p.name)} onChange={() => toggleProfile(p.name)} className="accent-foreground" />
                    <ProviderLogo agent={p.agent} className="size-3 shrink-0 text-muted-foreground" />
                    <span className="truncate">{profileTitle(p)}</span>
                  </label>
                </li>
              ))}
            </ul>
            <span className="text-xs text-muted-foreground">{form.profiles.length === 0 ? t("subagent.ultraAnyProfile") : null}</span>
            <FieldError field="profiles" errors={errors} />
          </fieldset>
          <AccessPicker value={form.access} onChange={(access) => onChange({ access })} />
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t("subagent.ultraCommands")}</span>
            <textarea
              {...PLAIN_TEXT}
              rows={2}
              value={form.commands}
              placeholder={t("subagent.ultraCommandsPlaceholder")}
              aria-invalid={!!errors?.commands}
              onChange={(e) => onChange({ commands: e.target.value })}
              className="min-h-12 w-full resize-y rounded-md border border-input bg-transparent px-2 py-1 font-mono text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring aria-invalid:border-error"
            />
            <FieldError field="commands" errors={errors} />
          </label>
          <div className="grid grid-cols-3 gap-2">
            <NumberField
              label={t("subagent.ultraMaxSessions", { max: MAX_SESSIONS })}
              value={form.maxSessions}
              onChange={(maxSessions) => onChange({ maxSessions })}
              invalid={!!errors?.maxSessions}
            />
            <NumberField
              label={t("subagent.ultraConcurrency", { max: MAX_CONCURRENCY })}
              value={form.concurrency}
              onChange={(concurrency) => onChange({ concurrency })}
              invalid={!!errors?.concurrency}
            />
            <NumberField
              label={t("subagent.ultraBudget")}
              value={form.budget}
              placeholder={t("subagent.ultraNoBudget")}
              onChange={(budget) => onChange({ budget })}
              invalid={!!errors?.budget}
            />
          </div>
          <FieldError field="maxSessions" errors={errors} />
          <FieldError field="concurrency" errors={errors} />
          <FieldError field="budget" errors={errors} />
        </div>
      )}
    </div>
  );
}

/** The numbers each field's message names */
const ERROR_PARAMS: Record<UltraField, Record<string, number>> = {
  goal: { bytes: MAX_GOAL_BYTES },
  profile: {},
  profiles: { count: MAX_PROFILES },
  commands: { count: MAX_COMMANDS, bytes: MAX_COMMAND_BYTES },
  maxSessions: { max: MAX_SESSIONS },
  concurrency: { max: MAX_CONCURRENCY },
  budget: {},
};

/** Translated messages for the fields the check found wrong */
export function ultraErrorText(t: ReturnType<typeof useT>, errors: Partial<Record<UltraField, MessageKey>> | null): Partial<Record<UltraField, string>> | null {
  if (!errors) return null;
  const out: Partial<Record<UltraField, string>> = {};
  for (const [field, key] of Object.entries(errors) as [UltraField, MessageKey][]) out[field] = t(key, ERROR_PARAMS[field]);
  return out;
}

/** The form above a session's composer, opened from its "/" menu */
export function UltraWorkflowStart({ sessionId, goal, onClose }: { sessionId: string; goal: string; onClose: () => void }) {
  const t = useT();
  const profiles = useProfilesOf(sessionId);
  const own = useStore((s) => s.records[sessionId]?.profile ?? "");
  const [form, setForm] = useState(() => defaultUltraForm(own, goal));
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = checkUltraForm(
    form,
    profiles.map((p) => p.name),
  );
  const errors = ultraErrorText(t, checked ? check.errors : null);
  const change = (next: Partial<UltraForm>) => setForm((f) => ({ ...f, ...next }));

  const submit = () => {
    setChecked(true);
    if (!check.request || busy) return;
    setBusy(true);
    setError(null);
    api
      .requestUltraWorkflow(sessionId, check.request)
      .then((workflow) => {
        onClose();
        useStore.getState().openUltra(sessionId, workflow.id);
      })
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <form
      className="flex w-full flex-col gap-2.5 nested-surface-3 border bg-card"
      aria-label={t("subagent.ultraTitle")}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      onKeyDown={(e) => {
        // Not from the profile list, which renders elsewhere and closes itself on Esc
        if (e.key === "Escape" && !isImeKey(e) && e.currentTarget.contains(e.target as Node)) {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <div className="flex max-h-[min(24rem,50dvh)] min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain">
        <div className="flex shrink-0 items-center gap-2">
          <Workflow className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 grow font-medium">{t("subagent.ultraTitle")}</span>
          <button
            type="button"
            onClick={onClose}
            aria-label={t("common.cancel")}
            className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-muted-foreground">{t("subagent.wfGoal")}</span>
          <textarea
            {...PLAIN_TEXT}
            autoFocus
            rows={3}
            value={form.goal}
            placeholder={t("subagent.ultraGoalPlaceholder")}
            aria-invalid={!!errors?.goal}
            onChange={(e) => change({ goal: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !isImeKey(e)) {
                e.preventDefault();
                submit();
              }
            }}
            className="max-h-48 min-h-16 w-full resize-y rounded-md border border-input bg-transparent px-2 py-1.5 text-[13px] outline-none placeholder:text-muted-foreground focus-visible:border-ring aria-invalid:border-error"
          />
          <FieldError field="goal" errors={errors} />
        </label>
        <div className="flex flex-col gap-1">
          <span id={`${sessionId}-orchestrator`} className="text-xs text-muted-foreground">
            {t("subagent.ultraOrchestratorProfile")}
          </span>
          <Select value={form.profile} onValueChange={(profile) => change({ profile })}>
            <SelectTrigger aria-labelledby={`${sessionId}-orchestrator`} className="h-7 w-full max-w-64 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent position="popper" align="start" className="z-[58]">
              {profiles.map((p) => (
                <SelectItem key={p.name} value={p.name} className="text-xs">
                  <ProviderLogo agent={p.agent} className="size-3 shrink-0 text-muted-foreground" />
                  {profileTitle(p)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <FieldError field="profile" errors={errors} />
        </div>
        <UltraSettings form={form} onChange={change} errors={errors} profiles={profiles} />
        {error && <p className="m-0 text-xs wrap-anywhere text-error">{error}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button type="submit" size="sm" disabled={busy} className="h-7 gap-1.5 px-2.5">
          <Send className="size-3.5" aria-hidden />
          {t("subagent.ultraSend")}
          <Keys keys={["cmd", "enter"]} onPrimary />
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={onClose} className="h-7 px-2.5">
          {t("common.cancel")}
        </Button>
      </div>
    </form>
  );
}
