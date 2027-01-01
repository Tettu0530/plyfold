import { computerOf, plainOf } from "@/lib/computerMark";
import { useProfilesOf, useProfilesToAsk } from "@/state/store/links";
import { ArrowUp, Check, FolderOpen, ListPlus, Plus, X } from "lucide-react";
import { canList } from "@/lib/agents";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { repoName } from "@/lib/format";
import { cn } from "@/lib/utils";
import { COMPARE_MAX, listedRecords, modeIds, useIsGitFolder, useStore } from "@/state/store";
import { profileTitle, ProviderLogo } from "../icons";
import { CommandLayer } from "./CommandLayer";
import { ChoicesNote, hasChoices, ModelSelect, ModeSelect } from "./SessionOptions";
import { Transcript } from "./Transcript";
import { readComposerDraft, saveComposerDraft } from "@/state/composerDrafts";

import { AttachBox, useAttachments } from "./Attachments";
import { MentionMenu, useMention } from "./Mention";
import { SlashMenu, useSlash } from "./Slash";
import { useAutoGrow } from "./autoGrow";
import { GithubPanel, GithubSetupRow, GithubTriggerState } from "./GithubPicker";
import { RepoPicker } from "./RepoPicker";
import { SourcePicker } from "./SourcePicker";
import { chosenBase } from "@/lib/startBranchParts";
import { useStartBranches } from "@/lib/startBranch";
import { openGithub, pickGithub, useGithubStart } from "@/state/githubStart";
import { openNewProject } from "@/state/newProject";
import { changeDraftModel } from "@/state/profileModel";
import { ModelFix } from "./ModelFix";
import { askTrust } from "@/state/repoTrust";
import { withChoices } from "@/state/infoCache";
import type { Category, SessionDetails, SlashCommand } from "@/lib/types";
import { isSendKey } from "@/lib/keys";
import { recipientMentions, type SessionRecipient } from "@/lib/sessionAddress";
import { useT } from "@/i18n";
import { COMPOSER_PRIMARY_BUTTON, COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP } from "./chip";
import { UltraStarting } from "./UltraStarting";
import { checkUltraForm, defaultUltraForm, type UltraForm } from "./ultraForm";
import { ultraErrorText, UltraRows } from "./UltraWorkflowStart";
import { CliSessionList } from "./CliSessionList";
import {
  ComputerPicker,
  KindTabs,
  PlacePicker,
  ProfilePicker,
  ProfileValue,
  SETUP_BUTTON,
  SETUP_POPOVER,
  SetupChevron,
  SetupRow,
  SetupRows,
  useComputerChoice,
  type StartKind,
} from "./DraftSetup";
import { removeMention, writtenMentions } from "@/lib/mention";

/** Plyfold's own command in the draft: switches it to an Ultra Workflow, the text after it becoming the goal */
const ULTRA_COMMAND = "ultra-workflow";

/**
 * New session (draft). In the middle of the pane, top to bottom: what to start, the message, and one row for each thing
 * it needs (profile, repository, workspace; a comparison and an Ultra Workflow have rows of their own)
 */
export function DraftPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  const draft = useStore((s) => s.drafts[id]);
  // The computer the session will run on: the one its folder is on
  const pc = computerOf(draft?.repo);
  const profiles = useProfilesOf(draft?.repo);
  const withComputer = useComputerChoice(pc);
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
  // A request for the cursor (or prefilled prompt from Open Artifact)
  const insert = useStore((s) => (s.composerInsert?.scope === id ? s.composerInsert : null));
  useEffect(() => {
    if (!insert || useStore.getState().composerInsert !== insert) return;
    if (insert.text) setText((cur) => (cur.trim() ? `${cur.trimEnd()}\n\n${insert.text}` : insert.text));
    textRef.current?.focus({ preventScroll: true });
    useStore.getState().insertTaken(insert.n);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insert?.n]);
  const [startKind, setStartKind] = useState<StartKind>(draft?.ultraForm ? "ultra" : draft?.chat ? "conversation" : "coding");
  // An Ultra Workflow's limits; the goal is the text, the orchestrator the chosen profile
  const [ultraSettings, setUltraSettings] = useState<UltraForm>(() => draft?.ultraForm ?? defaultUltraForm(""));
  const [ultraChecked, setUltraChecked] = useState(false);
  const listed = useStore((s) => listedRecords(s.records));
  const sessionChoices = useMemo(() => listed.filter((r) => computerOf(r.id) === pc), [listed, pc]);
  // @-mentions search the repository the session will start in, and (for a conversation or coding session) the sessions
  // that can receive a message
  const files = writtenMentions(text, att.items);
  const layered = !!range || files.length > 0;
  const pickedMentions = useMemo(() => att.items.flatMap((a) => (a.mention ? [a.mention] : [])), [att.items]);
  const mention = useMention({
    root: draft?.repo ?? null,
    agent: profiles.find((p) => p.name === draft?.profile)?.agent,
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
  const isGit = useIsGitFolder(draft?.repo);
  // A new worktree starts from a branch: the remote's default one unless another is picked
  const inWorktree = startKind === "parallel" || ((startKind === "coding" || startKind === "ultra") && !!draft?.worktree);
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
  // Of the compared ones, only those nothing is known of
  const compared = draft?.compare;
  useEffect(() => {
    const { infoCache, refreshProfileOptions } = useStore.getState();
    for (const name of compared ?? []) if (!infoCache[name]) refreshProfileOptions(name);
  }, [compared]);
  const savedEffort = useStore((s) => (draft?.profile ? s.effort.profiles[draft.profile] : undefined));
  const infoCache = useStore((s) => s.infoCache);
  const savedEfforts = useStore((s) => s.effort.profiles);
  const settingMode = useStore((s) => s.settings.default_mode);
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
  /** The profile whose agent did not start, when that is what the form is set to start */
  const failedProfile = draft.agentFailed && !activePicks && !ultraMode ? draft.profile : null;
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
    (!ultraMode || (!!text.trim() && !range)) &&
    (activePicks ? activePicks.length >= 2 : !!draft.profile) &&
    (!continueMode || canList(current?.agent)) &&
    (!range || !!text.slice(range.leadEnd).trim() || att.items.length > 0);
  const changeUltra = (next: Partial<UltraForm>) => {
    if (next.profile) select(next.profile);
    setUltraSettings((cur) => ({ ...cur, ...next }));
  };
  const send = () => {
    if (!canStart || continueMode) return;
    if (ultraMode) {
      setUltraChecked(true);
      if (ultraCheck?.request) void useStore.getState().startUltraDraft(id, ultraCheck.request, ultraForm, att.items);
      return;
    }
    void (activePicks ? startCompare(id, text, att.items) : startDraft(id, text, att.items, range ? recipients : undefined));
  };

  // While the session starts, the first prompt and "Starting" take the place of the draft
  if (draft.busy) {
    if (draft.startingUltra) return <UltraStarting index={index} request={draft.startingUltra} />;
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

  const focusText = () => requestAnimationFrame(() => textRef.current?.focus({ preventScroll: true }));
  const changeKind = (next: StartKind) => {
    // A message to another session has no such form: its text is kept, without the address
    if (range && (next === "parallel" || next === "continue" || next === "ultra")) {
      setText(text.slice(range.leadEnd).trimStart());
      setRecipients([]);
    }
    setStartKind(next);
    if (next !== "ultra" && draft.ultraForm) updateDraft(id, { ultraForm: undefined });
    updateDraft(id, {
      chat: next === "conversation",
      compare: next === "parallel" ? (picks ?? (draft.profile ? [draft.profile] : [])) : null,
    });
    if (next !== "continue") focusText();
  };

  return (
    <section data-drop-scope aria-label={t("draft.paneLabel", { n: index + 1 })} onMouseDown={() => focusPane(index)} className="flex min-w-0 flex-col">
      {/* Hung from a fixed height, not centred: the tabs and the message box stay where they are as the rows change */}
      <div className="min-h-0 grow [container-type:size]">
        <div className="h-full overflow-y-auto px-3 pt-[24cqh] pb-6">
          <div className="mx-auto flex w-full max-w-2xl flex-col gap-3">
            <KindTabs value={startKind} isGit={isGit} onChange={changeKind} />
            {continueMode && draft.profile && (
              <CliSessionList key={`${draft.profile}:${draft.repo}`} draftId={id} agent={current?.agent} profile={draft.profile} repo={draft.repo} />
            )}
            {/* Kept while a session is continued, so the text is there on the way back */}
            <div className={cn("flex flex-col gap-1", continueMode && "hidden")}>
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
                    {ownChoices && <ModelSelect agent={current?.agent ?? ""} profile={draft.profile} info={info} onSet={choose} align="end" />}
                    {ownChoices && draft.profile && !hasChoices(info) && <ChoicesNote profile={draft.profile} />}
                    {/* The queue is this computer's */}
                    {!pc && !draft.chat && !activePicks && !continueMode && !ultraMode && (
                      <button
                        type="button"
                        aria-label={t("draft.queue")}
                        title={t("draft.queueHint", { count: waiting })}
                        disabled={!canStart || !text.trim() || !!range}
                        onClick={() =>
                          void queueTask(id, text, att.items).then((kept) => {
                            if (!kept) return;
                            setText("");
                            att.clear();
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
                  {layered && <CommandLayer text={text} textRef={textRef} recipients={range?.tokens} files={files} />}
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
                      "relative min-h-14 w-full min-w-0 grow resize-none overflow-x-hidden bg-transparent outline-none placeholder:text-muted-foreground",
                      COMPOSER_TEXT_METRICS,
                      COMPOSER_TEXT_WRAP,
                      layered && "text-transparent caret-foreground",
                    )}
                  />
                </div>
              </AttachBox>
              {ultraErrors?.goal && <p className="m-0 px-2 text-xs text-error">{ultraErrors.goal}</p>}
            </div>
            {draft.error && <p className="m-0 px-2 text-xs whitespace-pre-wrap wrap-anywhere text-error">{draft.error}</p>}
            {failedProfile && (
              <ModelFix
                profile={failedProfile}
                onPick={async (model) => {
                  await changeDraftModel(id, failedProfile, model);
                  send();
                }}
              />
            )}
            <SetupRows>
              {ultraMode ? (
                <UltraRows form={ultraForm} onChange={changeUltra} errors={ultraErrors} profiles={profiles} pc={pc} onPicked={focusText} />
              ) : activePicks ? (
                <SetupRow label={t("draft.profiles")}>
                  <ul aria-label={t("draft.compareChoices")} className="m-0 flex w-full list-none flex-col p-0">
                    {activePicks.map((name) => {
                      const profile = profiles.find((p) => p.name === name);
                      const known = infoCache[name];
                      const chosen = draft.compareChoices?.[name] ?? {};
                      const effort = chosen.thought_level ?? savedEfforts[name];
                      const hasEffortFor = known?.config.some((o) => o.category === "thought_level" && o.choices.some((c) => c.value === effort));
                      // The mode from Settings shows here too (when this agent has it), as it does for one session
                      const startMode = chosen.mode === undefined && settingMode && modeIds(known).includes(settingMode) ? { mode: settingMode } : {};
                      const shown = known ? withChoices(known, { ...startMode, ...(hasEffortFor ? { ...chosen, thought_level: effort } : chosen) }) : null;
                      const title = profile ? profileTitle(profile) : name;
                      return (
                        <li key={name} className="flex min-h-7 min-w-0 flex-wrap items-center gap-x-2 text-xs">
                          <span className="flex w-36 min-w-0 shrink-0 items-center gap-1.5 px-2">
                            {profile && <ProviderLogo agent={profile.agent} className="size-3.5 shrink-0 text-muted-foreground" />}
                            <span className="truncate">{title}</span>
                          </span>
                          <CompareChoices
                            agent={profile?.agent ?? ""}
                            profile={name}
                            info={shown}
                            onSet={(c, v) => updateDraft(id, { compareChoices: { ...draft.compareChoices, [name]: { ...chosen, [c]: v } } })}
                          />
                          <button
                            type="button"
                            aria-label={t("draft.compareRemove", { profile: title })}
                            onClick={() => select(name)}
                            className="ml-auto flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
                          >
                            <X className="size-3.5" aria-hidden />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                  {activePicks.length < COMPARE_MAX && (
                    <ProfilePicker label={t("draft.compareAdd")} pc={pc} profiles={profiles} value={null} picks={activePicks} onSelect={select}>
                      <Plus className="size-3.5 text-muted-foreground" aria-hidden />
                      <span className="text-muted-foreground">{t("draft.compareAdd")}</span>
                    </ProfilePicker>
                  )}
                </SetupRow>
              ) : (
                <SetupRow label={t("draft.profile")}>
                  <ProfilePicker label={t("draft.profile")} pc={pc} profiles={profiles} value={draft.profile} onSelect={select} onPicked={focusText}>
                    <ProfileValue profile={current} name={draft.profile} />
                  </ProfilePicker>
                </SetupRow>
              )}
              {withComputer && (
                <SetupRow label={t("draft.computerRow")}>
                  <ComputerPicker value={pc} onPick={(next) => useStore.getState().moveDraft(id, next)} />
                </SetupRow>
              )}
              {startKind !== "conversation" && (
                <SetupRow label={t("draft.repo")}>
                  <Popover open={repoOpen} onOpenChange={toggleRepo}>
                    <PopoverTrigger asChild>
                      <button type="button" aria-label={t("draft.repo")} title={plainOf(draft.repo)} className={SETUP_BUTTON}>
                        {githubState ? (
                          <GithubTriggerState id={id} />
                        ) : (
                          <>
                            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                            <span className="truncate font-mono">{repoName(draft.repo)}</span>
                          </>
                        )}
                        <SetupChevron />
                      </button>
                    </PopoverTrigger>
                    <PopoverContent
                      inset="compact"
                      align="start"
                      // An issue's text was just put in the message box, which is where the person goes on
                      onCloseAutoFocus={(e) => document.activeElement instanceof HTMLTextAreaElement && e.preventDefault()}
                      className={cn(SETUP_POPOVER, "w-[min(32rem,calc(100vw-2rem))]")}
                    >
                      {withGithub && github.open ? (
                        <GithubPanel id={id} folder={draft.repo} onDone={() => setRepoOpen(false)} />
                      ) : (
                        <RepoPicker
                          key={pc}
                          value={draft.repo}
                          onPick={(repo) => void askTrust(repo).then((ok) => ok && updateDraft(id, { repo, base: null }))}
                          onNew={
                            // A project is made on this computer, and a session that is continued has its folder already
                            withGithub
                              ? () => {
                                  setRepoOpen(false);
                                  openNewProject(id);
                                }
                              : undefined
                          }
                          onGithub={
                            withGithub
                              ? (link) => {
                                  openGithub(id, true);
                                  if (link) void pickGithub(id, link);
                                }
                              : undefined
                          }
                        />
                      )}
                    </PopoverContent>
                  </Popover>
                  {!continueMode && (
                    <SourcePicker
                      repo={draft.repo}
                      disabled={draft.busy}
                      onPick={(value) => {
                        updateText(text.trim() ? `${text.trimEnd()}\n\n${value}` : value);
                        textRef.current?.focus({ preventScroll: true });
                      }}
                    />
                  )}
                </SetupRow>
              )}
              {startKind !== "conversation" && (
                <SetupRow label={t("draft.workspaceMode")}>
                  <PlacePicker
                    id={id}
                    repo={draft.repo}
                    isGit={isGit}
                    worktree={draft.worktree}
                    compare={startKind === "parallel"}
                    withBranch={inWorktree}
                    branches={startBranches}
                    base={base}
                    picked={draft.base}
                    onWorktree={(worktree) => updateDraft(id, { worktree })}
                    onBranch={(branch) => updateDraft(id, { base: branch })}
                  />
                </SetupRow>
              )}
            </SetupRows>
            {startKind !== "conversation" && <GithubSetupRow id={id} repo={draft.repo} />}
            {ultraMode && <p className="m-0 px-2 text-xs text-muted-foreground">{t("draft.ultraDetail")}</p>}
          </div>
        </div>
      </div>
    </section>
  );
}

/** One compared profile's model, effort and mode, in a row of the list above the input */
function CompareChoices({
  agent,
  profile,
  info,
  onSet,
}: {
  agent: string;
  profile: string;
  info: SessionDetails | null;
  onSet: (c: Category, v: string) => void;
}) {
  return (
    <div className="flex min-w-0 items-center gap-0.5 text-xs">
      <ModelSelect agent={agent} profile={profile} info={info} onSet={onSet} />
      <ModeSelect info={info} onSet={onSet} />
      {!hasChoices(info) && <ChoicesNote profile={profile} />}
    </div>
  );
}
