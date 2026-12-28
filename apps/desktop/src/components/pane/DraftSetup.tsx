// The new session screen's settings: one labelled row each, under the message box. A row shows what is set; choosing
// something else opens from it
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  Code2,
  Coins,
  FolderOpen,
  GitBranch,
  MessageSquare,
  Monitor,
  Repeat2,
  Search,
  Sparkles,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { memo, useEffect, useMemo, useRef, useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { useT, type MessageKey } from "@/i18n";
import { plainOf } from "@/lib/computerMark";
import { PLAIN_TEXT } from "@/lib/fields";
import { money, tokens } from "@/lib/format";
import { isImeKey } from "@/lib/keys";
import type { ProfileSummary, ProfileUsage, StartBranches } from "@/lib/types";
import { cn } from "@/lib/utils";
import { COMPARE_MAX, useStore } from "@/state/store";
import { loadUsageOn, useLinks } from "@/state/store/links";
import { agentName, profileTitle, ProviderLogo } from "../icons";
import { Segmented } from "../Segmented";
import { InitGitButton } from "./InitGit";
import { StartBranchPicker } from "./StartBranchPicker";

/** What a row's value looks like: a plain button, its menu behind it */
export const SETUP_BUTTON =
  "relative flex h-7 max-w-full min-w-0 items-center gap-1.5 rounded-md px-2 text-xs hover:bg-accent disabled:opacity-40 data-[state=open]:bg-accent";
export const SETUP_POPOVER = "z-[58] max-h-(--radix-popover-content-available-height) overflow-y-auto";

export function SetupChevron() {
  return <ChevronDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />;
}

export function SetupRows({ children }: { children: React.ReactNode }) {
  return <div className="@container flex flex-col gap-1">{children}</div>;
}

/** The label stands above the values where the pane is too narrow for both */
export function SetupRow({ label, error, children }: { label: string; error?: string | null; children: React.ReactNode }) {
  return (
    <div role="group" aria-label={label} className="flex flex-col gap-x-2 @sm:flex-row">
      <span className="flex h-7 w-32 shrink-0 items-center px-2 text-xs text-muted-foreground">
        <span className="truncate" title={label}>
          {label}
        </span>
      </span>
      <div className="flex min-w-0 grow flex-col">
        <div className="flex min-w-0 flex-wrap items-center gap-x-1">{children}</div>
        {error && <p className="m-0 px-2 pb-1 text-xs text-error">{error}</p>}
      </div>
    </div>
  );
}

export type StartKind = "conversation" | "coding" | "parallel" | "continue" | "ultra";
const KINDS: { value: StartKind; Icon: LucideIcon; label: MessageKey }[] = [
  { value: "coding", Icon: Code2, label: "draft.modeCoding" },
  { value: "conversation", Icon: MessageSquare, label: "draft.modeConversation" },
  { value: "parallel", Icon: Sparkles, label: "draft.modeParallel" },
  { value: "ultra", Icon: Workflow, label: "draft.modeUltra" },
  { value: "continue", Icon: Repeat2, label: "draft.modeContinue" },
];

/** What to start. Where the pane is narrow, only the chosen one is named */
export function KindTabs({ value, isGit, onChange }: { value: StartKind; isGit: boolean; onChange: (kind: StartKind) => void }) {
  const t = useT();
  return (
    <div className="@container flex">
      <Segmented
        label={t("draft.startMode")}
        value={value}
        onChange={onChange}
        className="max-w-full"
        options={KINDS.map(({ value: kind, Icon, label }) => {
          const disabled = !isGit && (kind === "parallel" || kind === "ultra");
          return {
            value: kind,
            aria: t(label),
            title: t(label),
            disabled,
            label: (
              <span className="flex items-center gap-1.5 whitespace-nowrap">
                <Icon className="size-3.5" aria-hidden />
                <span className={cn(kind !== value && "hidden @xl:inline")}>{t(label)}</span>
              </span>
            ),
          };
        })}
      />
    </div>
  );
}

function authLabel(p: { keyed: boolean; custom_provider: boolean }): MessageKey {
  return p.custom_provider ? "draft.authCustom" : p.keyed ? "draft.authKeyed" : "draft.authLogin";
}

function Num({ icon: Icon, title, children }: { icon: typeof Coins; title: string; children: React.ReactNode }) {
  return (
    <span title={title} className="flex items-center gap-[3px]">
      <Icon className="size-3" aria-hidden />
      {children}
    </span>
  );
}

/** One profile row: name and auth type, plus turns, tokens and cost over the last 30 days */
const ProfileRow = memo(function ProfileRow({
  p,
  u,
  selected,
  multi,
  onSelect,
}: {
  p: ProfileSummary;
  u: ProfileUsage | undefined;
  selected: boolean;
  /** Several can be picked (comparing): a checkbox rather than a radio */
  multi?: boolean;
  onSelect: (name: string) => void;
}) {
  const t = useT();
  const tok = u?.input != null || u?.output != null ? (u.input ?? 0) + (u.output ?? 0) : null;
  return (
    <button
      type="button"
      role={multi ? "checkbox" : "radio"}
      aria-checked={selected}
      tabIndex={selected || multi ? 0 : -1}
      data-profile={p.name}
      onClick={() => onSelect(p.name)}
      className={cn("flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left hover:bg-accent", selected && "bg-accent")}
    >
      <ProviderLogo agent={p.agent} className="size-4 shrink-0 text-muted-foreground" />
      <span className="flex min-w-0 grow flex-col">
        <span className="truncate">{profileTitle(p)}</span>
        <span className="flex gap-2 overflow-hidden text-xs whitespace-nowrap text-muted-foreground">
          {plainOf(p.name) !== p.agent && <span>{agentName(p.agent)}</span>}
          <span className="truncate">{t(authLabel(p))}</span>
        </span>
      </span>
      <span className="flex shrink-0 items-center gap-2.5 font-mono text-xs text-muted-foreground tabular">
        {u ? (
          <>
            <Num icon={MessageSquare} title={t("draft.turnsTitle", { turns: u.turns, sessions: u.sessions })}>
              {u.turns}
            </Num>
            {tok != null && (
              <span
                title={t("draft.tokensTitle", { input: tokens(u.input ?? 0), output: tokens(u.output ?? 0) })}
                className="hidden items-center gap-[3px] @md:flex"
              >
                <ArrowUp className="size-3" aria-hidden />
                {tokens(u.input ?? 0)}
                <ArrowDown className="ml-1 size-3" aria-hidden />
                {tokens(u.output ?? 0)}
              </span>
            )}
            {u.cost != null && (
              <Num icon={Coins} title={t("draft.cost")}>
                {money(u.cost, u.currency ?? "USD")}
              </Num>
            )}
          </>
        ) : (
          <span title={t("draft.unused")}>—</span>
        )}
      </span>
      <Check className={cn("size-3.5 shrink-0", selected ? "text-foreground" : "invisible")} aria-hidden />
    </button>
  );
});

/** Recently used first (unused ones: a person's own profiles first, then by name) */
function byUse(profiles: readonly ProfileSummary[], usage: ReadonlyMap<string, ProfileUsage>): ProfileSummary[] {
  const sorted = [...profiles].sort((a, b) => Number(plainOf(a.name) === a.agent) - Number(plainOf(b.name) === b.agent) || a.name.localeCompare(b.name));
  return sorted.sort((a, b) => (usage.get(b.name)?.last_used ?? 0) - (usage.get(a.name)?.last_used ?? 0));
}

/**
 * The profile list behind a button: search, and what each used in the last 30 days. One is picked and the list closes;
 * with `picks`, several are, and it stays open
 */
export function ProfilePicker({
  label,
  pc,
  profiles,
  value,
  picks = null,
  onSelect,
  onPicked,
  children,
}: {
  label: string;
  /** The computer the profiles are on; null for this one */
  pc: string | null;
  profiles: readonly ProfileSummary[];
  value: string | null;
  picks?: readonly string[] | null;
  onSelect: (name: string) => void;
  /** After one was picked: where the person goes on */
  onPicked?: () => void;
  /** The button's content */
  children: React.ReactNode;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const settled = useRef(false);
  const usageHere = useStore((s) => s.usage);
  const usageThere = useLinks((l) => (pc ? l.usage[pc] : undefined));
  const usage = pc ? usageThere : usageHere;
  useEffect(() => {
    if (!open) return;
    if (pc) void loadUsageOn(pc).catch(() => {});
    else void useStore.getState().loadUsage();
  }, [open, pc]);
  const byProfile = useMemo(() => new Map((usage ?? []).map((u) => [u.profile, u])), [usage]);
  const ordered = useMemo(() => byUse(profiles, byProfile), [profiles, byProfile]);
  // Every word typed must be found in the profile's name, its agent or how it signs in
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return ordered;
    return ordered.filter((p) => {
      const hay = `${profileTitle(p)} ${plainOf(p.name)} ${agentName(p.agent)} ${t(authLabel(p))}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [ordered, query, t]);

  const toggle = (next: boolean) => {
    if (next) {
      setQuery("");
      settled.current = false;
    }
    setOpen(next);
  };
  const settle = () => {
    settled.current = true;
    setOpen(false);
  };
  const pick = (name: string) => {
    onSelect(name);
    if (!picks) settle();
  };
  // Up and down move the choice (when several can be picked, only the focus: a click adds or removes)
  const step = (delta: 1 | -1) => {
    const focused = (document.activeElement as HTMLElement | null)?.dataset.profile;
    const i = shown.findIndex((p) => p.name === (focused ?? (picks ? undefined : value)));
    const next = shown[i < 0 ? (delta === 1 ? 0 : shown.length - 1) : (i + delta + shown.length) % shown.length];
    if (!next) return;
    if (!picks) onSelect(next.name);
    requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-profile="${CSS.escape(next.name)}"]`)?.focus());
  };
  const onArrow = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    step(e.key === "ArrowDown" ? 1 : -1);
  };

  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={label} className={SETUP_BUTTON}>
          {children}
        </button>
      </PopoverTrigger>
      <PopoverContent
        inset="compact"
        align="start"
        className={cn(SETUP_POPOVER, "flex w-[min(30rem,calc(100vw-2rem))] flex-col gap-1")}
        onCloseAutoFocus={(e) => {
          if (!settled.current || !onPicked) return;
          e.preventDefault();
          onPicked();
        }}
      >
        <div className="flex items-center justify-between px-2.5 pt-1 text-xs text-muted-foreground">
          <span>{picks ? t("draft.compareProfiles", { count: picks.length, max: COMPARE_MAX }) : t("draft.profiles")}</span>
          <span>{t("draft.last30Days")}</span>
        </div>
        {profiles.length > 0 && (
          <label className="flex h-8 shrink-0 items-center gap-2 rounded-md border border-input px-2.5 focus-within:border-ring">
            <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <input
              autoFocus
              value={query}
              {...PLAIN_TEXT}
              aria-label={t("draft.searchProfiles")}
              placeholder={t("draft.searchProfiles")}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (isImeKey(e)) return;
                if (e.key === "Enter") {
                  // Settle on the first match, unless the current choice is among them
                  e.preventDefault();
                  if (picks || shown.length === 0) return;
                  if (!shown.some((p) => p.name === value)) onSelect(shown[0].name);
                  settle();
                } else if (e.key === "Escape" && query) {
                  e.preventDefault();
                  e.stopPropagation();
                  setQuery("");
                } else onArrow(e);
              }}
              className="min-w-0 grow bg-transparent text-sm outline-none placeholder:text-muted-foreground"
            />
          </label>
        )}
        <div
          ref={listRef}
          role={picks ? "group" : "radiogroup"}
          aria-label={label}
          onKeyDown={onArrow}
          className="@container flex max-h-80 min-h-0 flex-col gap-0.5 overflow-y-auto text-sm"
        >
          {shown.map((p) => (
            <ProfileRow
              key={p.name}
              p={p}
              u={byProfile.get(p.name)}
              selected={picks ? picks.includes(p.name) : p.name === value}
              multi={!!picks}
              onSelect={pick}
            />
          ))}
          {profiles.length === 0 && <p className="px-2.5 py-2 text-xs text-muted-foreground">{t("draft.noProfiles")}</p>}
          {profiles.length > 0 && shown.length === 0 && <p className="px-2.5 py-2 text-xs text-muted-foreground">{t("draft.noMatches")}</p>}
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** A profile as a row's value */
export function ProfileValue({ profile, name }: { profile: ProfileSummary | undefined; name: string | null }) {
  const t = useT();
  return (
    <>
      {profile && <ProviderLogo agent={profile.agent} className="size-3.5 shrink-0 text-muted-foreground" />}
      <span className="truncate">{profile ? profileTitle(profile) : (name ?? t("draft.chooseProfile"))}</span>
      <SetupChevron />
    </>
  );
}

/** Where the work happens: a worktree of its own and the branch it starts from, or the folder itself */
export function PlacePicker({
  id,
  repo,
  isGit,
  worktree,
  compare,
  withBranch,
  branches,
  base,
  picked,
  onWorktree,
  onBranch,
}: {
  id: string;
  repo: string;
  isGit: boolean;
  worktree: boolean;
  /** A comparison: always worktrees, one for each */
  compare: boolean;
  withBranch: boolean;
  branches: StartBranches | null;
  base: string | null;
  picked: string | null | undefined;
  onWorktree: (on: boolean) => void;
  onBranch: (branch: string | null) => void;
}) {
  const t = useT();
  const inWorktree = isGit && (worktree || compare);
  const Icon = inWorktree ? GitBranch : FolderOpen;
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("draft.workspaceMode")}
          title={inWorktree && base ? t("draft.startBranchTitle", { branch: base }) : undefined}
          className={SETUP_BUTTON}
        >
          <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="shrink-0">{inWorktree ? t("draft.worktree") : t("draft.inPlace")}</span>
          {inWorktree && base && <span className="min-w-0 truncate font-mono text-muted-foreground">{base}</span>}
          <SetupChevron />
        </button>
      </PopoverTrigger>
      <PopoverContent inset="compact" align="start" className={cn(SETUP_POPOVER, "flex w-[min(30rem,calc(100vw-2rem))] flex-col gap-1.5")}>
        {!isGit && (
          <div className="flex flex-col gap-2 px-1 py-1">
            <p className="m-0 text-xs text-muted-foreground">{t("draft.notGit")}</p>
            {repo && <InitGitButton path={repo} />}
          </div>
        )}
        {isGit && compare && <p className="m-0 px-1 py-1 text-xs text-muted-foreground">{t("draft.compareWorktree")}</p>}
        {isGit && !compare && (
          <div role="radiogroup" aria-label={t("draft.workspaceMode")} className="flex flex-col gap-0.5">
            {(
              [
                { value: true, icon: GitBranch, label: t("draft.worktree"), detail: t("draft.worktreeDetail") },
                { value: false, icon: FolderOpen, label: t("draft.inPlace"), detail: t("draft.inPlaceDetail") },
              ] as const
            ).map(({ value, icon: Choice, label, detail }) => (
              <button
                key={String(value)}
                type="button"
                role="radio"
                aria-checked={worktree === value}
                onClick={() => onWorktree(value)}
                className={cn("flex items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-accent", worktree === value && "bg-accent")}
              >
                <Choice className="mt-px size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="flex min-w-0 grow flex-col gap-0.5">
                  {label}
                  <span className="text-muted-foreground">{detail}</span>
                </span>
                <Check className={cn("mt-px size-3.5 shrink-0", worktree !== value && "invisible")} aria-hidden />
              </button>
            ))}
          </div>
        )}
        {inWorktree && withBranch && <StartBranchPicker id={id} branches={branches} value={picked} onPick={onBranch} />}
      </PopoverContent>
    </Popover>
  );
}

/** Which of the person's computers the session runs on; its row is there once one is linked */
export function useComputerChoice(value: string | null): boolean {
  return useLinks((l) => !!value || l.computers.some((c) => !c.pending));
}

export function ComputerPicker({ value, onPick }: { value: string | null; onPick: (pc: string | null) => void }) {
  const t = useT();
  const computers = useLinks((l) => l.computers);
  const connected = useLinks((l) => l.connected);
  return (
    <Select value={value ?? "here"} onValueChange={(v) => onPick(v === "here" ? null : v)}>
      <SelectTrigger
        aria-label={t("draft.computer")}
        className={cn(
          SETUP_BUTTON,
          "w-fit border-0 bg-transparent py-0 shadow-none data-[size=default]:h-7 dark:bg-transparent dark:hover:bg-accent [&>svg:last-child]:size-3",
        )}
      >
        <SelectValue>
          <span className="flex items-center gap-1.5">
            <Monitor className="size-3.5 text-muted-foreground" aria-hidden />
            <span className="max-w-40 truncate">{value ? computers.find((c) => c.id === value)?.name : t("sidebar.thisComputer")}</span>
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent position="popper" align="start" className="z-[58] min-w-52">
        <SelectItem value="here" className="h-8 text-xs">
          {t("sidebar.thisComputer")}
        </SelectItem>
        {computers
          .filter((c) => !c.pending)
          .map((c) => (
            <SelectItem key={c.id} value={c.id} disabled={!connected[c.id]} className="h-8 text-xs">
              {c.name}
              {!connected[c.id] && <span className="text-muted-foreground">{t("remote.pcNotConnected")}</span>}
            </SelectItem>
          ))}
      </SelectContent>
    </Select>
  );
}
