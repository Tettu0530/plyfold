// Starting an Ultra Workflow from the window: the goal, and a row each for the orchestrator, the tasks and the checks,
// which together are the limits it runs under. It starts at once: the person has just set them
import { useProfilesOf } from "@/state/store/links";
import { useRef, useState } from "react";
import { Check, Play, SlidersHorizontal, SquareTerminal, Users, Workflow, X } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useT, type MessageKey } from "@/i18n";
import { api } from "@/lib/api";
import type { Attached } from "@/lib/attachments";
import { computerOf } from "@/lib/computerMark";
import { PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import type { ProfileSummary } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { profileTitle, ProviderLogo } from "../icons";
import { Keys } from "../Keys";
import { AddMenu, AttachedChips } from "./Attachments";
import { MentionMenu } from "./Mention";
import { useFileInput } from "./useFileInput";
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
import { ProfilePicker, ProfileValue, SETUP_BUTTON, SETUP_POPOVER, SetupChevron, SetupRow, SetupRows } from "./DraftSetup";
import { ACCESS_ICON, ACCESS_LABEL, AccessPicker } from "./workflowParts";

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

/** A list of profiles its tasks may use; none picked means any */
function TaskProfiles({ form, onChange, profiles }: { form: UltraForm; onChange: (next: Partial<UltraForm>) => void; profiles: readonly ProfileSummary[] }) {
  const t = useT();
  const any = form.profiles.length === 0;
  const only = form.profiles.length === 1 ? profiles.find((p) => p.name === form.profiles[0]) : undefined;
  const toggle = (name: string) => onChange({ profiles: form.profiles.includes(name) ? form.profiles.filter((p) => p !== name) : [...form.profiles, name] });
  const row = "flex h-8 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left text-xs hover:bg-accent";
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" aria-label={t("subagent.ultraTaskProfiles")} className={SETUP_BUTTON}>
          {only ? (
            <ProviderLogo agent={only.agent} className="size-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <Users className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          )}
          <span className="truncate">
            {any ? t("subagent.ultraAllProfiles") : only ? profileTitle(only) : t("subagent.ultraProfileCount", { count: form.profiles.length })}
          </span>
          <SetupChevron />
        </button>
      </PopoverTrigger>
      <PopoverContent inset="compact" align="start" className={cn(SETUP_POPOVER, "flex w-72 flex-col gap-0.5")}>
        <span className="px-2 py-1 text-xs text-muted-foreground">{t("subagent.ultraTaskProfiles")}</span>
        <button type="button" role="checkbox" aria-checked={any} onClick={() => onChange({ profiles: [] })} className={cn(row, any && "bg-accent")}>
          <Users className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 grow truncate">{t("subagent.ultraAllProfiles")}</span>
          <Check className={cn("size-3.5 shrink-0", !any && "invisible")} aria-hidden />
        </button>
        <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
          {profiles.map((p) => {
            const on = form.profiles.includes(p.name);
            return (
              <button key={p.name} type="button" role="checkbox" aria-checked={on} onClick={() => toggle(p.name)} className={cn(row, on && "bg-accent")}>
                <ProviderLogo agent={p.agent} className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 grow truncate">{profileTitle(p)}</span>
                <Check className={cn("size-3.5 shrink-0", !on && "invisible")} aria-hidden />
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * What an Ultra Workflow runs with, in the order it works: the orchestrator, the tasks it hands out (their profiles,
 * their access, how many) and the commands its checks may run. Each shows what is set and opens on click
 */
export function UltraRows({
  form,
  onChange,
  errors,
  profiles,
  pc,
  onPicked,
}: {
  form: UltraForm;
  onChange: (next: Partial<UltraForm>) => void;
  errors: Partial<Record<UltraField, string>> | null;
  profiles: readonly ProfileSummary[];
  /** The computer the profiles are on; null for this one */
  pc: string | null;
  onPicked?: () => void;
}) {
  const t = useT();
  const commands = commandLines(form.commands);
  const AccessIcon = ACCESS_ICON[form.access];
  return (
    <>
      <SetupRow label={t("subagent.wfOrchestratorRow")} error={errors?.profile}>
        <ProfilePicker
          label={t("subagent.ultraOrchestratorProfile")}
          pc={pc}
          profiles={profiles}
          value={form.profile}
          onSelect={(profile) => onChange({ profile })}
          onPicked={onPicked}
        >
          <ProfileValue profile={profiles.find((p) => p.name === form.profile)} name={form.profile || null} />
        </ProfilePicker>
      </SetupRow>
      <SetupRow label={t("subagent.ultraTasks")} error={errors?.profiles ?? errors?.maxSessions ?? errors?.concurrency ?? errors?.budget}>
        <TaskProfiles form={form} onChange={onChange} profiles={profiles} />
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" aria-label={t("subagent.wfAccess")} className={SETUP_BUTTON}>
              <AccessIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate">{t(ACCESS_LABEL[form.access])}</span>
              <SetupChevron />
            </button>
          </PopoverTrigger>
          <PopoverContent inset="normal" align="start" className={cn(SETUP_POPOVER, "w-fit max-w-[calc(100vw-2rem)]")}>
            <AccessPicker value={form.access} onChange={(access) => onChange({ access })} />
          </PopoverContent>
        </Popover>
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" aria-label={t("subagent.ultraSettings")} className={SETUP_BUTTON}>
              <SlidersHorizontal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="flex gap-x-2 whitespace-nowrap tabular">
                <span>{t("subagent.wfMaxSessions", { count: form.maxSessions.trim() || "—" })}</span>
                <span>{t("subagent.wfConcurrency", { count: form.concurrency.trim() || "—" })}</span>
              </span>
              <SetupChevron />
            </button>
          </PopoverTrigger>
          <PopoverContent inset="normal" align="start" className={cn(SETUP_POPOVER, "flex w-64 flex-col gap-3")}>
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
          </PopoverContent>
        </Popover>
      </SetupRow>
      <SetupRow label={t("subagent.ultraChecks")} error={errors?.commands}>
        <Popover>
          <PopoverTrigger asChild>
            <button type="button" aria-label={t("subagent.ultraCommands")} className={SETUP_BUTTON}>
              <SquareTerminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              {commands.length === 1 ? (
                <span className="truncate font-mono">{commands[0]}</span>
              ) : (
                <span>{commands.length ? t("subagent.ultraCommandCount", { count: commands.length }) : t("subagent.ultraNoCommands")}</span>
              )}
              <SetupChevron />
            </button>
          </PopoverTrigger>
          <PopoverContent inset="normal" align="start" className={cn(SETUP_POPOVER, "w-[min(24rem,calc(100vw-2rem))]")}>
            <label className="flex flex-col gap-1.5">
              <span className="text-xs text-muted-foreground">{t("subagent.ultraCommands")}</span>
              <textarea
                {...PLAIN_TEXT}
                rows={3}
                value={form.commands}
                placeholder={t("subagent.ultraCommandsPlaceholder")}
                aria-invalid={!!errors?.commands}
                onChange={(e) => onChange({ commands: e.target.value })}
                className="w-full resize-y rounded-md border border-input bg-transparent px-2 py-1 font-mono text-xs outline-none placeholder:text-muted-foreground focus-visible:border-ring aria-invalid:border-error"
              />
            </label>
          </PopoverContent>
        </Popover>
      </SetupRow>
    </>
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
export function UltraWorkflowStart({
  sessionId,
  goal,
  attachments,
  onClose,
}: {
  sessionId: string;
  goal: string;
  /** What was attached in the composer when the form was opened */
  attachments: Attached[];
  onClose: () => void;
}) {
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
  const goalRef = useRef<HTMLTextAreaElement>(null);
  const root = useStore((s) => s.records[sessionId]?.worktree_path ?? s.records[sessionId]?.repo_path ?? null);
  const { att, mention } = useFileInput({ root, text: form.goal, setText: (goal) => change({ goal }), textRef: goalRef, initialItems: attachments });

  const submit = () => {
    setChecked(true);
    if (!check.request || busy) return;
    setBusy(true);
    setError(null);
    api
      .requestUltraWorkflow(
        sessionId,
        check.request,
        att.items.map((a) => a.wire),
      )
      .then((workflow) => {
        onClose();
        useStore.getState().openUltra(sessionId, workflow.id);
      })
      .catch((e: unknown) => setError(String(e)))
      .finally(() => setBusy(false));
  };

  return (
    <form
      // Files dropped on the form are its own, not the composer's below
      data-drop-scope
      className={cn("flex w-full flex-col gap-2.5 nested-surface-3 border bg-card", att.over && "border-ring")}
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
        <MentionMenu m={mention} boxRef={att.boxRef} />
        <div ref={att.boxRef} onPaste={att.onPaste} className="flex flex-col gap-2">
          <label className="flex flex-col gap-1">
            <span className="text-xs text-muted-foreground">{t("subagent.wfGoal")}</span>
            <textarea
              {...PLAIN_TEXT}
              ref={goalRef}
              autoFocus
              rows={3}
              value={form.goal}
              placeholder={t("subagent.ultraGoalPlaceholder")}
              aria-invalid={!!errors?.goal}
              onChange={(e) => {
                change({ goal: e.target.value });
                mention.syncCaret();
              }}
              onSelect={mention.syncCaret}
              onKeyDown={(e) => {
                if (mention.onKeyDown(e)) {
                  // Esc closes the list, not the form
                  e.stopPropagation();
                  return;
                }
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !isImeKey(e)) {
                  e.preventDefault();
                  submit();
                }
              }}
              className="max-h-48 min-h-16 w-full resize-y rounded-md border border-input bg-transparent px-2 py-1.5 text-[13px] outline-none placeholder:text-muted-foreground focus-visible:border-ring aria-invalid:border-error"
            />
            <FieldError field="goal" errors={errors} />
          </label>
          <div className="flex items-start gap-2">
            <AddMenu att={att} />
            <AttachedChips att={att} />
          </div>
        </div>
        <SetupRows>
          <UltraRows form={form} onChange={change} errors={errors} profiles={profiles} pc={computerOf(sessionId)} />
        </SetupRows>
        {error && <p className="m-0 text-xs wrap-anywhere text-error">{error}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <Button type="submit" size="sm" disabled={busy} className="h-7 gap-1.5 px-2.5">
          <Play className="size-3.5" aria-hidden />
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
