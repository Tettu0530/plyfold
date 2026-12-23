// The form that starts an Ultra Workflow from the window: what the person fills in, its defaults, and the check that
// turns it into run_ultra_workflow's arguments. The limits match the engine's (crates/plyfold-core/src/workflow.rs and
// workflow/ultra.rs), so a request it lets through is not refused for its shape
import type { MessageKey } from "@/i18n";
import type { UltraRequest, WorkflowAccess } from "@/lib/types";

export const MAX_GOAL_BYTES = 20_000;
export const MAX_COMMANDS = 10;
export const MAX_COMMAND_BYTES = 500;
export const MAX_PROFILES = 20;
export const MAX_SESSIONS = 50;
export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 8;

export interface UltraForm {
  goal: string;
  /** The orchestrator's profile */
  profile: string;
  /** The only profiles its tasks may use; empty for any */
  profiles: string[];
  access: WorkflowAccess;
  /** One command per line */
  commands: string;
  /** Number fields as typed */
  maxSessions: string;
  concurrency: string;
  /** Empty for no budget */
  budget: string;
}

export type UltraField = "goal" | "profile" | "profiles" | "commands" | "maxSessions" | "concurrency" | "budget";

/** The defaults: the engine's (any profile, every access level inside the worktree, 50 sessions, 4 at once, no budget) */
export function defaultUltraForm(profile: string, goal = ""): UltraForm {
  return {
    goal,
    profile,
    profiles: [],
    access: "full_access",
    commands: "",
    maxSessions: String(MAX_SESSIONS),
    concurrency: String(DEFAULT_CONCURRENCY),
    budget: "",
  };
}

const bytes = (s: string) => new TextEncoder().encode(s).length;

/** A whole number from `min` to `max` as typed, else null */
function wholeNumber(text: string, min: number, max: number): number | null {
  const t = text.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= min && n <= max ? n : null;
}

/** The declared commands: one per line, trimmed, blank lines and repeats dropped */
export function commandLines(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const c = line.trim();
    if (c && !out.includes(c)) out.push(c);
  }
  return out;
}

export type UltraCheck = { request: UltraRequest; errors: null } | { request: null; errors: Partial<Record<UltraField, MessageKey>> };

/** The form as run_ultra_workflow's arguments, or what is wrong with each field */
export function checkUltraForm(form: UltraForm, known: readonly string[]): UltraCheck {
  const errors: Partial<Record<UltraField, MessageKey>> = {};
  const goal = form.goal.trim();
  if (!goal) errors.goal = "subagent.ultraGoalMissing";
  else if (bytes(goal) > MAX_GOAL_BYTES) errors.goal = "subagent.ultraGoalTooLong";
  if (!form.profile || !known.includes(form.profile)) errors.profile = "subagent.ultraProfileMissing";
  if (form.profiles.length > MAX_PROFILES) errors.profiles = "subagent.ultraTooManyProfiles";
  else if (form.profiles.some((p) => !known.includes(p))) errors.profiles = "subagent.ultraProfileMissing";
  const commands = commandLines(form.commands);
  if (commands.length > MAX_COMMANDS) errors.commands = "subagent.ultraTooManyCommands";
  else if (commands.some((c) => bytes(c) > MAX_COMMAND_BYTES)) errors.commands = "subagent.ultraCommandTooLong";
  const maxSessions = wholeNumber(form.maxSessions, 1, MAX_SESSIONS);
  if (maxSessions === null) errors.maxSessions = "subagent.ultraMaxSessionsRange";
  const concurrency = wholeNumber(form.concurrency, 1, MAX_CONCURRENCY);
  if (concurrency === null) errors.concurrency = "subagent.ultraConcurrencyRange";
  const budget = form.budget.trim() ? wholeNumber(form.budget, 1, Number.MAX_SAFE_INTEGER) : undefined;
  if (budget === null) errors.budget = "subagent.ultraBudgetInvalid";
  if (Object.keys(errors).length > 0 || maxSessions === null || concurrency === null || budget === null) return { request: null, errors };
  const request: UltraRequest = { goal, profile: form.profile, access: form.access, max_sessions: maxSessions, concurrency };
  if (form.profiles.length > 0) request.profiles = [...form.profiles];
  if (commands.length > 0) request.commands = commands;
  if (budget !== undefined) request.budget_tokens = budget;
  return { request, errors: null };
}
