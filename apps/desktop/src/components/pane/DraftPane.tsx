import { computerOf, plainOf } from "@/lib/computerMark";
import { loadUsageOn, useLinks, useProfilesOf, useProfilesToAsk } from "@/state/store/links";
import {
  ArrowDown,
  ArrowUp,
  Check,
  Code2,
  Coins,
  FolderOpen,
  GitBranch,
  ListPlus,
  MessageSquare,
  Monitor,
  Repeat2,
  Search,
  Sparkles,
  Workflow,
} from "lucide-react";
import { PLAIN_TEXT } from "@/lib/fields";
import { canList } from "@/lib/agents";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { money, repoName, tokens } from "@/lib/format";
import { cn } from "@/lib/utils";
import { COMPARE_MAX, listedRecords, modeIds, useIsGitFolder, useStore } from "@/state/store";
import { agentName, profileTitle, ProviderLogo } from "../icons";
import { CommandLayer } from "./CommandLayer";
import { hasChoices, ModelSelect, ModeSelect } from "./SessionOptions";
import { Transcript } from "./Transcript";
import { InitGitButton } from "./InitGit";
import { readComposerDraft, saveComposerDraft } from "@/state/composerDrafts";

import { AttachBox, useAttachments } from "./Attachments";
import { MentionMenu, useMention } from "./Mention";
import { SlashMenu, useSlash } from "./Slash";
import { useAutoGrow } from "./autoGrow";
import { GithubPanel, GithubSetupRow, GithubTriggerState } from "./GithubPicker";
import { RepoPicker } from "./RepoPicker";
import { SourcePicker } from "./SourcePicker";
import { StartBranchPicker } from "./StartBranchPicker";
import { chosenBase, useStartBranches } from "@/lib/startBranch";
import { openGithub, pickGithub, useGithubStart } from "@/state/githubStart";
import { askTrust } from "@/state/repoTrust";
import { withChoices } from "@/state/infoCache";
import type { Category, ProfileSummary, ProfileUsage, SessionDetails, SlashCommand } from "@/lib/types";
import { api } from "@/lib/api";
import type { CliSession } from "@/lib/types";
import { isImeKey, isSendKey } from "@/lib/keys";
import { recipientMentions, type SessionRecipient } from "@/lib/sessionAddress";
import { useT, type MessageKey } from "@/i18n";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { CHIP_TRIGGER, COMPOSER_PRIMARY_BUTTON, COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP } from "./chip";
import { checkUltraForm, defaultUltraForm, type UltraForm } from "./ultraForm";
import { ultraErrorText, UltraSettings } from "./UltraWorkflowStart";
import { removeMention } from "@/lib/mention";

type StartKind = "conversation" | "coding" | "parallel" | "continue" | "ultra";
const START_KINDS: StartKind[] = ["conversation", "coding", "parallel", "continue", "ultra"];
/** Plyfold's own command in the draft: switches it to an Ultra Workflow, the text after it becoming the goal */
const ULTRA_COMMAND = "ultra-workflow";

function StartModeIcon({ mode }: { mode: StartKind }) {
  const Icon = mode === "conversation" ? MessageSquare : mode === "coding" ? Code2 : mode === "parallel" ? Sparkles : mode === "ultra" ? Workflow : Repeat2;
  return <Icon className="size-3.5 text-muted-foreground" aria-hidden />;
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

/**
 * New session (draft). Same screen as an existing session, with an empty transcript.
 * Profile list in the middle (with usage over the last 30 days). Above the input: repository and worktree on the left, model / effort / mode on the right
 */
export function DraftPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const draft = useStore((s) => s.drafts[id]);
  // The computer the session will run on: the one its folder is on
  const pc = computerOf(draft?.repo);
  const profiles = useProfilesOf(draft?.repo);
  const toAsk = useProfilesToAsk(draft?.repo);
  const { updateDraft, startDraft, startCompare, queueTask, focusPane } = useStore.getState();
  const waiting = useStore((s) => s.tasks.length);
  // Shown for a moment after a prompt went into the queue
  const [queued, setQueued] = useState(false);
  // A prompt that failed to start comes back first; else what was typed here before the pane was hidden
  const [saved] = useState(() => draft?.retryInput ?? readComposerDraft(id));
  const [text, setText] = useState(saved?.text ?? "");
  // The session a first message is addressed to ("@name" at the start of the text); the rest of the text is what is sent
  const [recipients, setRecipients] = useState<SessionRecipient[]>(saved?.recipients ?? []);
  const range = recipients.length ? recipientMentions(text, recipients) : null;
  const updateText = (value: string) => {
    setText(value);
    if (recipients.length) {
      const still = recipientMentions(value, recipients)?.tokens ?? [];
      const kept = recipients.filter((r) => still.some((t) => t.address === r.address));
      if (kept.length !== recipients.length) setRecipients(kept);
    }
  };
  // A chip added with @ and its "@path" in the text are kept together: removing either removes the other
  const att = useAttachments({
    scope: id,
    initialItems: saved?.attachments,
    onMentionRemoved: (path) =>
      setText((cur) => {
        const lead = recipients.length ? (recipientMentions(cur, recipients)?.leadEnd ?? 0) : 0;
        return cur.slice(0, lead) + removeMention(cur.slice(lead), path);
      }),
  });
  useEffect(() => saveComposerDraft(id, { text, recipients, attachments: att.items }), [id, text, recipients, att.items]);
  const sendKey = useStore((s) => s.settings.send_key ?? "enter");
  const textRef = useAutoGrow(text);
  // Narrows the profile list (name, agent and sign-in kind)
  // A request for the cursor (or prefilled prompt from Open Artifact)
  const insert = useStore((s) => (s.composerInsert?.scope === id ? s.composerInsert : null));
  useEffect(() => {
    if (!insert) return;
    if (insert.text) setText((cur) => (cur.trim() ? `${cur.trimEnd()}\n\n${insert.text}` : insert.text));
    textRef.current?.focus({ preventScroll: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insert?.n]);
  const [query, setQuery] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const [startKind, setStartKind] = useState<StartKind>(draft?.chat ? "conversation" : "coding");
  // An Ultra Workflow's limits; the goal is the text, the orchestrator the chosen profile
  const [ultraSettings, setUltraSettings] = useState<UltraForm>(() => defaultUltraForm(""));
  const [ultraChecked, setUltraChecked] = useState(false);
  const listed = useStore((s) => listedRecords(s.records));
  const sessionChoices = useMemo(() => listed.filter((r) => computerOf(r.id) === pc), [listed, pc]);
  // @-mentions search the repository the session will start in, and (for a conversation or coding session) the sessions
  // that can receive a message
  const pickedMentions = useMemo(() => att.items.flatMap((a) => (a.mention ? [a.mention] : [])), [att.items]);
  const mention = useMention({
    root: draft?.repo ?? null,
    text,
    setText: updateText,
    textRef,
    sessions: startKind === "conversation" || startKind === "coding" ? sessionChoices : undefined,
    // Handing work to a profile takes a repository, as the delegate tool does
    profiles: startKind === "coding" ? toAsk : undefined,
    own: draft?.profile ?? undefined,
    recipients,
    onPick: (h) => att.addMention(h.abs, h.path),
    onPickRecipient: (picked) => setRecipients((cur) => (cur.some((r) => r.id === picked.id) ? cur : [...cur, picked])),
    picked: pickedMentions,
  });
  useEffect(() => {
    att.syncMentions(range ? text.slice(range.leadEnd) : text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, range?.leadEnd]);
  const [repoOpen, setRepoOpen] = useState(false);
  const [continueOpen, setContinueOpen] = useState(false);
  const isGit = useIsGitFolder(draft?.repo);
  // A new worktree starts from a branch: the remote's default one unless another is picked
  const inWorktree = startKind === "parallel" || (startKind === "coding" && !!draft?.worktree);
  const startBranches = useStartBranches(draft?.repo, isGit && inWorktree);
  const base = inWorktree ? chosenBase(startBranches, draft?.base) : null;
  // A folder that is not a git repository has no worktree to work in, and nothing to compare runs in
  useEffect(() => {
    if (isGit || !draft) return;
    if (draft.worktree || draft.compare) updateDraft(id, { worktree: false, compare: null });
    if (startKind === "parallel" || startKind === "ultra") setStartKind("coding");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isGit, draft?.worktree, draft?.compare, startKind]);

  // Clones go to this computer, and a session that is continued has its folder already
  const github = useGithubStart(id);
  const withGithub = !pc && startKind !== "continue";
  const githubState = withGithub && (!!github.busy || !!github.error);
  const toggleRepo = (o: boolean) => {
    // A clone that runs or failed is what there is to see
    openGithub(id, o && githubState);
    setRepoOpen(o);
  };
  const cached = useStore((s) => (draft?.profile ? s.infoCache[draft.profile] : undefined));
  // The remembered models may be older than the CLI: read them again from the agent (once per profile and run)
  const draftProfile = draft?.profile;
  useEffect(() => {
    if (draftProfile) useStore.getState().refreshProfileOptions(draftProfile);
  }, [draftProfile]);
  const savedEffort = useStore((s) => (draft?.profile ? s.effort.profiles[draft.profile] : undefined));
  const infoCache = useStore((s) => s.infoCache);
  const savedEfforts = useStore((s) => s.effort.profiles);
  const usageHere = useStore((s) => s.usage);
  const usageThere = useLinks((l) => (pc ? l.usage[pc] : undefined));
  const usage = pc ? usageThere : usageHere;
  const settingMode = useStore((s) => s.settings.default_mode);
  useEffect(() => {
    if (pc) void loadUsageOn(pc).catch(() => {});
    else void useStore.getState().loadUsage();
  }, [pc]);
  // "/" at the start lists the agent's slash commands (remembered from the profile's last session), and in a
  // repository, /ultra-workflow first
  const ultraDescription = t("composer.ultraDescription");
  const ultraHint = t("composer.ultraHint");
  const draftCommands = useMemo<SlashCommand[]>(() => {
    const agent = cached?.commands ?? [];
    if (!isGit) return agent;
    return [{ name: ULTRA_COMMAND, description: ultraDescription, hint: ultraHint, local: true }, ...agent.filter((c) => c.name !== ULTRA_COMMAND)];
  }, [cached?.commands, isGit, ultraDescription, ultraHint]);
  const switchToUltra = (goal: string) => {
    setStartKind("ultra");
    setRecipients([]);
    updateDraft(id, { chat: false, compare: null });
    setContinueOpen(false);
    setText(goal);
  };
  const slash = useSlash({
    commands: draftCommands,
    text,
    setText,
    textRef,
    onRun: (c, rest) => {
      if (!c.local || c.name !== ULTRA_COMMAND) return false;
      switchToUltra(rest);
      requestAnimationFrame(() => textRef.current?.focus({ preventScroll: true }));
      return true;
    },
  });

  const byProfile = useMemo(() => new Map((usage ?? []).map((u) => [u.profile, u])), [usage]);
  // Recently used first (unused ones: default profile first, then by name)
  const ordered = useMemo(() => {
    const sorted = [...profiles].sort((a, b) => Number(plainOf(a.name) === a.agent) - Number(plainOf(b.name) === b.agent) || a.name.localeCompare(b.name));
    return sorted.sort((a, b) => (byProfile.get(b.name)?.last_used ?? 0) - (byProfile.get(a.name)?.last_used ?? 0));
  }, [profiles, byProfile]);
  // Every word typed must be found in the profile's name, its agent or how it signs in
  const shown = useMemo(() => {
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    if (!words.length) return ordered;
    return ordered.filter((p) => {
      const hay = `${profileTitle(p)} ${plainOf(p.name)} ${agentName(p.agent)} ${t(authLabel(p))}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [ordered, query, t]);
  const draftChat = draft?.chat;
  const draftChoices = draft?.choices;
  const info = useMemo(() => {
    if (!cached || !draftChoices) return null;
    const preferredEffort = draftChoices.thought_level ?? savedEffort;
    const hasEffort = cached.config.some((option) => option.category === "thought_level" && option.choices.some((choice) => choice.value === preferredEffort));
    // The mode from Settings shows here too (when this agent has it), so the chip says what the session will start in
    const startMode = !draftChat && draftChoices.mode === undefined && settingMode && modeIds(cached).includes(settingMode) ? { mode: settingMode } : {};
    return withChoices(cached, { ...startMode, ...(hasEffort ? { ...draftChoices, thought_level: preferredEffort } : draftChoices) });
  }, [cached, draftChat, draftChoices, savedEffort, settingMode]);

  const picks = draft?.compare ?? null;
  const activePicks = startKind === "parallel" ? picks : null;
  // Comparing: each click adds or removes a profile (up to COMPARE_MAX); the first picked drives the controls below
  const select = useCallback(
    (name: string) => {
      if (!activePicks) return updateDraft(id, { profile: name, choices: {} });
      const next = activePicks.includes(name) ? activePicks.filter((n) => n !== name) : activePicks.length < COMPARE_MAX ? [...activePicks, name] : activePicks;
      updateDraft(id, { compare: next, profile: next[0] ?? null, choices: {} });
    },
    [activePicks, id, updateDraft],
  );
  const choose = useCallback(
    (c: Category, v: string) => {
      const cur = useStore.getState().drafts[id]?.choices ?? {};
      updateDraft(id, { choices: { ...cur, [c]: v } });
    },
    [id, updateDraft],
  );

  if (!draft) return null;
  const current = profiles.find((p) => p.name === draft.profile);
  const modes = info ? (info.config.find((o) => o.category === "mode")?.choices.map((c) => c.value) ?? info.modes.map((m) => m.value)) : [];
  const mode = info ? (info.config.find((o) => o.category === "mode")?.current ?? info.current_mode) : null;
  const continueMode = startKind === "continue";
  const ultraMode = startKind === "ultra";
  // One session's model, effort and mode; a comparison lists them per profile, and a workflow has its own settings
  const ownChoices = !activePicks && !ultraMode;
  const approvalMode = draft.approvalMode ?? "ask";
  const ultraForm: UltraForm = { ...ultraSettings, goal: text, profile: draft.profile ?? "" };
  const ultraCheck = ultraMode
    ? checkUltraForm(
        ultraForm,
        profiles.map((p) => p.name),
      )
    : null;
  const ultraErrors = ultraErrorText(t, ultraChecked ? (ultraCheck?.errors ?? null) : null);
  const canStart =
    !draft.busy &&
    (!ultraMode || (!!text.trim() && !range && att.items.length === 0)) &&
    (activePicks ? activePicks.length >= 2 : !!draft.profile) &&
    (!continueMode || canList(current?.agent)) &&
    (!range || !!text.slice(range.leadEnd).trim() || att.items.length > 0);
  const focusRow = (name: string) => requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-profile="${CSS.escape(name)}"]`)?.focus());
  // Move the choice up or down the list (when comparing, only the focus moves: a click adds or removes)
  const step = (delta: 1 | -1) => {
    const i = shown.findIndex((p) => p.name === draft.profile);
    const next = shown[i < 0 ? (delta === 1 ? 0 : shown.length - 1) : (i + delta + shown.length) % shown.length];
    if (!next) return;
    if (!picks) select(next.name);
    focusRow(next.name);
  };
  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    step(e.key === "ArrowDown" ? 1 : -1);
  };
  const send = () => {
    if (!canStart || continueMode) return;
    if (ultraMode) {
      setUltraChecked(true);
      if (ultraCheck?.request) void useStore.getState().startUltraDraft(id, ultraCheck.request);
      return;
    }
    void (activePicks ? startCompare(id, text, att.items) : startDraft(id, text, att.items, range ? recipients : undefined));
  };

  // While the session starts, the first prompt and "Starting" take the place of the draft
  if (draft.busy) {
    return (
      <section data-drop-scope aria-label={t("draft.paneLabel", { n: index + 1 })} onMouseDown={() => focusPane(index)} className="flex min-w-0 flex-col">
        <Transcript
          items={[]}
          info={null}
          streaming={false}
          startup={continueMode ? "reopening" : "starting"}
          startingPrompt={draft.startingPrompt}
          commands={cached?.commands}
        />
      </section>
    );
  }

  return (
    <section data-drop-scope aria-label={t("draft.paneLabel", { n: index + 1 })} onMouseDown={() => focusPane(index)} className="flex min-w-0 flex-col">
      {/* List sits in the middle of the pane; scrolls vertically if it doesn't fit (my-auto keeps the top from being cut off) */}
      <div className="flex min-h-0 grow flex-col overflow-y-auto px-3 py-4">
        <div className="mx-auto my-auto w-full max-w-xl">
          <div className="mb-1 flex items-center justify-between px-2.5 text-xs text-muted-foreground">
            <span id={`${id}-profiles`}>{picks ? t("draft.compareProfiles", { count: picks.length, max: COMPARE_MAX }) : t("draft.profiles")}</span>
            <span>{t("draft.last30Days")}</span>
          </div>
          {profiles.length > 0 && (
            <label className="mb-1 flex h-8 items-center gap-2 rounded-lg border px-2.5 focus-within:outline focus-within:outline-ring">
              <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <input
                value={query}
                {...PLAIN_TEXT}
                aria-label={t("draft.searchProfiles")}
                placeholder={t("draft.searchProfiles")}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeKey(e)) return;
                  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                    e.preventDefault();
                    step(e.key === "ArrowDown" ? 1 : -1);
                  } else if (e.key === "Enter") {
                    // Settle on the first match (unless the current choice is among them) and go on to the message
                    e.preventDefault();
                    if (!picks && shown.length > 0 && !shown.some((p) => p.name === draft.profile)) select(shown[0].name);
                    textRef.current?.focus({ preventScroll: true });
                  } else if (e.key === "Escape" && query) {
                    e.preventDefault();
                    e.stopPropagation();
                    setQuery("");
                  }
                }}
                className="min-w-0 grow bg-transparent outline-none placeholder:text-muted-foreground"
              />
            </label>
          )}
          {/* Hide tokens when narrow (decided by row width) */}
          <div
            ref={listRef}
            role={picks ? "group" : "radiogroup"}
            aria-labelledby={`${id}-profiles`}
            onKeyDown={picks ? undefined : onListKey}
            className="@container flex flex-col gap-0.5"
          >
            {shown.map((p) => (
              <ProfileRow
                key={p.name}
                p={p}
                u={byProfile.get(p.name)}
                selected={picks ? picks.includes(p.name) : p.name === draft.profile}
                multi={!!picks}
                onSelect={select}
              />
            ))}
            {profiles.length === 0 && <p className="px-2.5 py-2 text-xs text-muted-foreground">{t("draft.noProfiles")}</p>}
            {profiles.length > 0 && shown.length === 0 && <p className="px-2.5 py-2 text-xs text-muted-foreground">{t("draft.noMatches")}</p>}
          </div>
          {(draft.busy || draft.error) && (
            <div className="mt-3 px-2.5 text-xs">
              {draft.busy && <p className="text-muted-foreground">{t("draft.starting")}</p>}
              {draft.error && <p className="whitespace-pre-wrap text-error">{draft.error}</p>}
            </div>
          )}
        </div>
      </div>

      <Popover open={repoOpen} onOpenChange={toggleRepo}>
        <PopoverAnchor asChild>
          <div className="flex shrink-0 flex-col px-[max(0.75rem,calc((100%_-_53rem)/2))] pb-3">
            <div className="flex flex-col gap-1">
              <div className="flex flex-wrap items-center gap-x-0.5 gap-y-1 text-xs">
                <Select
                  value={startKind}
                  onValueChange={(value) => {
                    const next = value as StartKind;
                    // A message to another session has no parallel or continue form
                    if (range && (next === "parallel" || next === "continue")) {
                      setText(text.slice(range.leadEnd).trimStart());
                      setRecipients([]);
                    }
                    if (range && next === "ultra") {
                      setText(text.slice(range.leadEnd).trimStart());
                      setRecipients([]);
                    }
                    setStartKind(next);
                    updateDraft(id, {
                      chat: next === "conversation",
                      compare: next === "parallel" ? (picks ?? (draft.profile ? [draft.profile] : [])) : null,
                    });
                    setContinueOpen(next === "continue");
                  }}
                >
                  <SelectTrigger
                    aria-label={t("draft.startMode")}
                    className={cn(CHIP_TRIGGER, "relative w-fit border border-transparent", "data-[state=open]:bg-accent")}
                  >
                    <SelectValue>
                      <span className="flex items-center gap-1.5">
                        <StartModeIcon mode={startKind} />
                        {t(`draft.mode${startKind[0].toUpperCase()}${startKind.slice(1)}` as MessageKey)}
                      </span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent position="popper" side="top" align="start" className={cn("z-[58] min-w-52")}>
                    {START_KINDS.map((value) => (
                      <SelectItem key={value} value={value} disabled={(value === "parallel" || value === "ultra") && !isGit} className="h-8 text-xs">
                        <StartModeIcon mode={value} />
                        {t(`draft.mode${value[0].toUpperCase()}${value.slice(1)}` as MessageKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <ComputerPicker value={pc} onPick={(next) => useStore.getState().moveDraft(id, next)} />
                {startKind !== "conversation" && (
                  <PopoverTrigger asChild>
                    <button
                      type="button"
                      aria-label={t("draft.repo")}
                      title={base ? `${plainOf(draft.repo)}\n${t("draft.startBranchTitle", { branch: base })}` : plainOf(draft.repo)}
                      className="relative flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs hover:bg-accent data-[state=open]:bg-accent"
                    >
                      {githubState ? (
                        <GithubTriggerState id={id} />
                      ) : (
                        <>
                          <FolderOpen className="size-3 text-muted-foreground" aria-hidden />
                          <span className="font-mono">{repoName(draft.repo)}</span>
                          <GitBranch className="size-3 text-muted-foreground" aria-hidden />
                          {base ? (
                            <span className="max-w-48 truncate font-mono text-muted-foreground">{base}</span>
                          ) : (
                            <span className="text-muted-foreground">{draft.worktree || activePicks ? t("draft.worktree") : t("draft.inPlace")}</span>
                          )}
                        </>
                      )}
                    </button>
                  </PopoverTrigger>
                )}
                {(startKind === "coding" || startKind === "parallel" || ultraMode) && (
                  <SourcePicker
                    repo={draft.repo}
                    disabled={draft.busy}
                    onPick={(value) => {
                      updateText(text.trim() ? `${text.trimEnd()}\n\n${value}` : value);
                      textRef.current?.focus({ preventScroll: true });
                    }}
                  />
                )}
                {startKind === "conversation" && <span className="px-1.5 text-xs text-muted-foreground">{t("draft.chat")}</span>}
                {continueMode && canList(current?.agent) && draft.profile && (
                  <CliSessions
                    key={`${draft.profile}:${draft.repo}`}
                    draftId={id}
                    profile={draft.profile}
                    repo={draft.repo}
                    busy={draft.busy}
                    open={continueOpen}
                    onOpenChange={setContinueOpen}
                  />
                )}
              </div>
              {startKind !== "conversation" && <GithubSetupRow id={id} repo={draft.repo} />}
              {/* Comparing: each profile's own model, effort and mode (every one runs the same prompt) */}
              {activePicks && activePicks.length > 0 && (
                <ul aria-label={t("draft.compareChoices")} className="m-0 flex list-none flex-col gap-0.5 border-b p-1.5">
                  {activePicks.map((name) => {
                    const profile = profiles.find((p) => p.name === name);
                    const known = infoCache[name];
                    const chosen = draft.compareChoices?.[name] ?? {};
                    const effort = chosen.thought_level ?? savedEfforts[name];
                    const hasEffortFor = known?.config.some((o) => o.category === "thought_level" && o.choices.some((c) => c.value === effort));
                    // The mode from Settings shows here too (when this agent has it), as it does for one session
                    const startMode = chosen.mode === undefined && settingMode && modeIds(known).includes(settingMode) ? { mode: settingMode } : {};
                    const shown = known ? withChoices(known, { ...startMode, ...(hasEffortFor ? { ...chosen, thought_level: effort } : chosen) }) : null;
                    return (
                      <li key={name} className="flex min-w-0 items-center gap-2 text-xs">
                        <span className="flex w-36 min-w-0 shrink-0 items-center gap-1.5 truncate px-1">
                          {profile && <ProviderLogo agent={profile.agent} className="size-3 shrink-0 text-muted-foreground" />}
                          <span className="truncate">{profile ? profileTitle(profile) : name}</span>
                        </span>
                        <CompareChoices
                          agent={profile?.agent ?? ""}
                          info={shown}
                          onSet={(c, v) => updateDraft(id, { compareChoices: { ...draft.compareChoices, [name]: { ...chosen, [c]: v } } })}
                        />
                      </li>
                    );
                  })}
                </ul>
              )}
              {/* An Ultra Workflow: the chosen profile runs the orchestrator; its limits, folded */}
              {ultraMode && (
                <div className="flex flex-col gap-1 border-b px-1.5 pt-0.5 pb-2 text-xs">
                  <span className="px-1 text-muted-foreground">{t("draft.ultraDetail")}</span>
                  <UltraSettings
                    form={ultraForm}
                    onChange={(next) => setUltraSettings((cur) => ({ ...cur, ...next }))}
                    errors={ultraErrors}
                    profiles={profiles}
                  />
                  {ultraErrors?.goal && <p className="m-0 px-1 text-error">{ultraErrors.goal}</p>}
                  {ultraErrors?.profile && <p className="m-0 px-1 text-error">{ultraErrors.profile}</p>}
                </div>
              )}
              <MentionMenu m={mention} boxRef={att.boxRef} />
              <SlashMenu m={slash} boxRef={att.boxRef} />
              <AttachBox
                att={att}
                tools={
                  ownChoices && (
                    <ModeSelect
                      info={info}
                      onSet={choose}
                      approvalMode={startKind === "conversation" ? approvalMode : undefined}
                      approvalHint={approvalMode === "auto" ? t("composer.approvalChatAutoHint") : t("composer.approvalChatAskHint")}
                      onApprovalMode={startKind === "conversation" ? (mode) => updateDraft(id, { approvalMode: mode }) : undefined}
                      compact
                    />
                  )
                }
                actions={
                  <>
                    {ownChoices && <ModelSelect agent={current?.agent ?? ""} info={info} onSet={choose} align="end" />}
                    {ownChoices && startKind !== "conversation" && draft.profile && !hasChoices(info) && (
                      <span className="min-w-0 truncate px-1.5 text-xs text-muted-foreground">{t("draft.choicesAfterStart")}</span>
                    )}
                    {/* The queue is this computer's */}
                    {!pc && !draft.chat && !activePicks && !continueMode && !ultraMode && (
                      <button
                        type="button"
                        aria-label={t("draft.queue")}
                        title={t("draft.queueHint", { count: waiting })}
                        disabled={!canStart || !text.trim() || !!range}
                        onClick={() =>
                          void queueTask(id, text).then(() => {
                            setText("");
                            setQueued(true);
                            setTimeout(() => setQueued(false), 2000);
                          })
                        }
                        className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40"
                      >
                        {queued ? <Check className="size-3.5" aria-hidden /> : <ListPlus className="size-3.5" aria-hidden />}
                      </button>
                    )}
                    <button type="button" aria-label={t("draft.start")} disabled={!canStart} onClick={send} className={COMPOSER_PRIMARY_BUTTON}>
                      <ArrowUp className="size-3.5" aria-hidden />
                    </button>
                  </>
                }
              >
                <div className="relative flex min-h-0 min-w-0 grow">
                  {range && <CommandLayer text={text} head={0} ghost={null} textRef={textRef} recipients={range.tokens} />}
                  <textarea
                    ref={textRef}
                    aria-label={ultraMode ? t("subagent.wfGoal") : t("draft.firstPrompt")}
                    rows={1}
                    wrap="soft"
                    autoFocus
                    value={text}
                    placeholder={
                      startKind === "conversation"
                        ? t("draft.chatPlaceholder")
                        : continueMode
                          ? t("draft.chooseSession")
                          : ultraMode
                            ? t("subagent.ultraGoalPlaceholder")
                            : t("draft.firstPromptPlaceholder")
                    }
                    onChange={(e) => {
                      updateText(e.target.value);
                      mention.syncCaret();
                      slash.syncCaret();
                    }}
                    onSelect={() => {
                      mention.syncCaret();
                      slash.syncCaret();
                    }}
                    onKeyDown={(e) => {
                      if (mention.onKeyDown(e) || slash.onKeyDown(e)) return;
                      if (isSendKey(e, sendKey)) {
                        e.preventDefault();
                        send();
                      } else if (e.key === "Tab" && e.shiftKey && startKind === "conversation") {
                        e.preventDefault();
                        updateDraft(id, { approvalMode: approvalMode === "ask" ? "auto" : "ask" });
                      } else if (e.key === "Tab" && e.shiftKey && modes.length > 0) {
                        e.preventDefault();
                        const i = mode ? modes.indexOf(mode) : -1;
                        choose("mode", modes[(i + 1) % modes.length]);
                      }
                    }}
                    onScroll={(e) => {
                      const layer = e.currentTarget.previousElementSibling;
                      if (layer) layer.scrollTop = e.currentTarget.scrollTop;
                    }}
                    className={cn(
                      "relative min-h-0 w-full min-w-0 grow resize-none overflow-x-hidden bg-transparent outline-none placeholder:text-muted-foreground",
                      COMPOSER_TEXT_METRICS,
                      COMPOSER_TEXT_WRAP,
                      range && "text-transparent caret-foreground",
                    )}
                  />
                </div>
              </AttachBox>
            </div>
          </div>
        </PopoverAnchor>
        <PopoverContent
          inset="compact"
          side="top"
          align="start"
          sideOffset={6}
          // An issue's text was just put in the message box, which is where the person goes on
          onCloseAutoFocus={(e) => document.activeElement instanceof HTMLTextAreaElement && e.preventDefault()}
          className={cn("z-[58] w-[min(32rem,var(--radix-popper-anchor-width))]")}
        >
          {withGithub && github.open ? (
            <GithubPanel id={id} folder={draft.repo} onDone={() => setRepoOpen(false)} />
          ) : (
            <div className="flex flex-col gap-1">
              <RepoPicker
                key={pc}
                value={draft.repo}
                onPick={(repo) => void askTrust(repo).then((ok) => ok && updateDraft(id, { repo, base: null }))}
                onGithub={
                  withGithub
                    ? (link) => {
                        openGithub(id, true);
                        if (link) void pickGithub(id, link);
                      }
                    : undefined
                }
              />
              {!isGit && (
                <div className="flex flex-col gap-2 border-t border-border px-2 py-1">
                  <p className="text-xs text-muted-foreground">{t("draft.notGit")}</p>
                  {draft.repo && <InitGitButton path={draft.repo} />}
                </div>
              )}
              {startKind === "parallel" && <p className="border-t border-border px-2 py-1 text-xs text-muted-foreground">{t("draft.compareWorktree")}</p>}
              {(startKind === "coding" || continueMode) && isGit && (
                <div className="flex flex-col gap-1.5 border-t border-border px-1 pt-2 pb-1">
                  <span id={`${id}-workspace`} className="px-1 text-xs text-muted-foreground">
                    {t("draft.workspaceMode")}
                  </span>
                  <div role="radiogroup" aria-labelledby={`${id}-workspace`} className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        { value: true, icon: GitBranch, label: t("draft.worktree"), detail: t("draft.worktreeDetail") },
                        { value: false, icon: FolderOpen, label: t("draft.inPlace"), detail: t("draft.inPlaceDetail") },
                      ] as const
                    ).map(({ value, icon: Icon, label, detail }) => {
                      const on = draft.worktree === value;
                      return (
                        <button
                          key={String(value)}
                          type="button"
                          role="radio"
                          aria-checked={on}
                          onClick={() => updateDraft(id, { worktree: value })}
                          className={cn(
                            "flex flex-col items-start gap-1 rounded-lg border px-2.5 py-2 text-left transition-colors",
                            on ? "border-input bg-accent text-foreground" : "border-border text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                          )}
                        >
                          <span className="flex items-center gap-1.5 text-xs font-medium">
                            <Icon className="size-3.5" aria-hidden />
                            {label}
                            {on && <Check className="size-3.5" aria-hidden />}
                          </span>
                          <span className="text-xs text-muted-foreground">{detail}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {isGit && inWorktree && (
                <StartBranchPicker id={id} branches={startBranches} value={draft.base} onPick={(branch) => updateDraft(id, { base: branch })} />
              )}
            </div>
          )}
        </PopoverContent>
      </Popover>
    </section>
  );
}

/** Which of the person's computers the session runs on. Nothing to choose until one is linked */
function ComputerPicker({ value, onPick }: { value: string | null; onPick: (pc: string | null) => void }) {
  const t = useT();
  const computers = useLinks((l) => l.computers);
  const connected = useLinks((l) => l.connected);
  if (!value && !computers.some((c) => !c.pending)) return null;
  return (
    <Select value={value ?? "here"} onValueChange={(v) => onPick(v === "here" ? null : v)}>
      <SelectTrigger aria-label={t("draft.computer")} className={cn(CHIP_TRIGGER, "relative w-fit border border-transparent", "data-[state=open]:bg-accent")}>
        <SelectValue>
          <span className="flex items-center gap-1.5">
            <Monitor className="size-3.5 text-muted-foreground" aria-hidden />
            <span className="max-w-40 truncate">{value ? computers.find((c) => c.id === value)?.name : t("sidebar.thisComputer")}</span>
          </span>
        </SelectValue>
      </SelectTrigger>
      <SelectContent position="popper" side="top" align="start" className="z-[58] min-w-52">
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

/** One compared profile's model, effort and mode, in a row of the list above the input */
function CompareChoices({ agent, info, onSet }: { agent: string; info: SessionDetails | null; onSet: (c: Category, v: string) => void }) {
  const t = useT();
  return (
    <div className="flex min-w-0 items-center gap-0.5 text-xs">
      <ModelSelect agent={agent} info={info} onSet={onSet} />
      <ModeSelect info={info} onSet={onSet} />
      {!hasChoices(info) && <span className="px-1.5 text-muted-foreground">{t("draft.choicesAfterStart")}</span>}
    </div>
  );
}

/** Conversations this CLI already has in the chosen repository (when the agent advertises session/list) */
function CliSessions({
  draftId,
  profile,
  repo,
  busy,
  open: controlledOpen,
  onOpenChange: controlledOnOpenChange,
}: {
  draftId: string;
  profile: string;
  repo: string;
  busy: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const t = useT();
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const setOpen = (value: boolean) => {
    if (controlledOnOpenChange) controlledOnOpenChange(value);
    else setLocalOpen(value);
  };
  const [loading, setLoading] = useState(open);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<CliSession[]>([]);

  useEffect(() => {
    if (!open) return;
    let current = true;
    void api.listCliSessions(profile, repo).then(
      (rows) => {
        if (!current) return;
        setItems(rows);
        setLoading(false);
      },
      (e: unknown) => {
        if (!current) return;
        setError(String(e));
        setLoading(false);
      },
    );
    return () => {
      current = false;
    };
  }, [open, profile, repo]);

  const toggle = (value: boolean) => {
    if (value) {
      setLoading(true);
      setError(null);
      setItems([]);
    }
    setOpen(value);
  };
  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={busy || !repo}
          className={cn(
            "relative flex h-6 items-center gap-1.5 rounded-md px-1.5 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 data-[state=open]:bg-accent",
          )}
        >
          <MessageSquare className="size-3" aria-hidden />
          {t("draft.cliSessions")}
        </button>
      </PopoverTrigger>
      <PopoverContent inset="compact" side="top" align="start" sideOffset={6} className={cn("z-[58] w-80")}>
        <p className="px-2 pt-1 pb-1.5 text-xs text-muted-foreground">{t("draft.cliSessionsHint")}</p>
        {loading && <p className="px-2 py-1 text-xs text-muted-foreground">{t("draft.cliSessionsLoading")}</p>}
        {error && <p className="max-w-72 px-2 py-1 text-xs whitespace-pre-wrap text-error">{error}</p>}
        {!loading && !error && items.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("draft.cliSessionsEmpty")}</p>}
        <div className="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
          {items.map((s) => (
            <button
              key={s.acp_session_id}
              type="button"
              title={s.updated_at ?? undefined}
              disabled={busy}
              onClick={() => {
                toggle(false);
                void useStore.getState().adoptCliSession(draftId, s.acp_session_id, s.title ?? "");
              }}
              className="flex h-7 items-center rounded-md px-2 text-left text-sm hover:bg-accent disabled:opacity-40"
            >
              <span className="truncate">{s.title?.trim() || t("draft.cliSessionsUntitled")}</span>
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}
