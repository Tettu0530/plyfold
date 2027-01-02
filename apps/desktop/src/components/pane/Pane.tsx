import { computerOf } from "@/lib/computerMark";
import { useProfilesToAsk } from "@/state/store/links";
import { api } from "@/lib/api";
import { isStopped } from "@/lib/types";
import { GitFork, History, X } from "lucide-react";
import { lazy, Suspense, useCallback, useContext, useMemo, useRef, useState } from "react";

import { useT } from "@/i18n";
import type { ApprovalMode, Category } from "@/lib/types";
import type { Attached } from "@/lib/attachments";
import { cn } from "@/lib/utils";
import { PaneVisibleContext, useHeldSelector } from "@/lib/visibility";
import {
  isArtifact,
  isCompare,
  isDraft,
  isFile,
  isFiles,
  isDiff,
  isGit,
  isListedRecord,
  listedRecords,
  isPreview,
  isSubagent,
  isUltra,
  subagentPaneOf,
  useStore,
} from "@/state/store";
import { DraftPane } from "./DraftPane";
import { SubagentPane } from "./SubagentPane";
import { withChoices } from "@/state/infoCache";
import { Keys } from "../Keys";
import { Composer } from "./Composer";
import { PermissionCard } from "./PermissionCard";
import { HandoffCard } from "./HandoffCard";
import { UltraWorkflowStart } from "./UltraWorkflowStart";
import { UltraStrip } from "./UltraStrip";
import { useReading } from "./ReadingMessages";
import { WorkflowApproval } from "./WorkflowApproval";
import { QuestionForms } from "./QuestionForms";
import { WorkflowQuestions } from "./WorkflowQuestion";
import { ToBackground } from "./ToolCalls";
import { Transcript } from "./Transcript";
import { UltraStarting } from "./UltraStarting";
import { PaneMenu } from "./PaneMenu";
import { useKeys } from "@/state/keys";
import { PlyfoldMark } from "../Logo";
import { SessionModelFix } from "./ModelFix";
import { ResumeBar } from "./ResumeBar";
import { SessionSidePanel } from "./SessionSidePanel";
import { SetupBar } from "./SetupBar";
import type { SlashCommand } from "@/lib/types";
import type { SessionRecipient } from "@/lib/sessionAddress";
import type { Queued, State } from "@/state/store";

const ArtifactPane = lazy(() => import("./ArtifactPane").then((m) => ({ default: m.ArtifactPane })));
const ComparePane = lazy(() => import("./ComparePane").then((m) => ({ default: m.ComparePane })));
const FilePane = lazy(() => import("./FilesPane").then((m) => ({ default: m.FilePane })));
const FilesPane = lazy(() => import("./FilesPane").then((m) => ({ default: m.FilesPane })));
const DiffPane = lazy(() => import("./GitPane").then((m) => ({ default: m.DiffPane })));
const GitWorkspacePane = lazy(() => import("./GitWorkspacePane").then((m) => ({ default: m.GitWorkspacePane })));
const UltraPane = lazy(() => import("./UltraPane").then((m) => ({ default: m.UltraPane })));
const PreviewPane = lazy(() => import("./PreviewPane").then((m) => ({ default: m.PreviewPane })));

const EMPTY_COMMANDS: SlashCommand[] = [];
const EMPTY_QUEUE: Queued[] = [];

export function EmptyPane({ index }: { index: number }) {
  const t = useT();
  const newDraft = useStore((s) => s.newDraft);
  const newKeys = useKeys("newSession");
  const focusPane = useStore((s) => s.focusPane);
  const removePane = useStore((s) => s.removePane);
  // The last pane can't be removed (there is always at least one)
  const removable = useStore((s) => s.paneCount > 1);
  return (
    <PaneMenu slot={index}>
      <section
        aria-label={t("pane.emptyLabel", { n: index + 1 })}
        onMouseDown={() => focusPane(index)}
        className="relative flex min-w-0 flex-col items-center justify-center gap-2 text-xs text-muted-foreground"
      >
        {removable && (
          <button
            type="button"
            aria-label={t("pane.removePane")}
            title={t("pane.removePane")}
            onClick={() => removePane(index)}
            className="absolute top-1.5 right-1.5 flex size-6 items-center justify-center rounded-md hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" aria-hidden />
          </button>
        )}
        {/* A faint mark, so an empty pane reads as part of the app rather than a blank area */}
        <PlyfoldMark className="mb-2 size-10 text-foreground/15" />
        <p>{t("pane.emptyHint")}</p>
        <button
          type="button"
          onClick={() => {
            focusPane(index);
            newDraft(undefined, index);
          }}
          className="flex items-center gap-2 rounded-md px-2 py-1 hover:bg-accent hover:text-foreground"
        >
          {t("pane.newSession")} <Keys keys={newKeys} />
        </button>
      </section>
    </PaneMenu>
  );
}

export function Pane({ index, id, active }: { index: number; id: string; active: boolean }) {
  if (isDraft(id)) return <DraftPane index={index} id={id} />;
  if (isPreview(id)) {
    return (
      <Suspense fallback={null}>
        <PreviewPane index={index} id={id} active={active} />
      </Suspense>
    );
  }
  if (isArtifact(id)) {
    return (
      <Suspense fallback={null}>
        <ArtifactPane index={index} id={id} />
      </Suspense>
    );
  }
  if (isGit(id)) {
    return (
      <Suspense fallback={null}>
        <GitWorkspacePane key={id} index={index} id={id} active={active} />
      </Suspense>
    );
  }
  if (isDiff(id)) {
    return (
      <Suspense fallback={null}>
        <DiffPane index={index} id={id} />
      </Suspense>
    );
  }
  if (isFiles(id)) {
    return (
      <Suspense fallback={null}>
        <FilesPane index={index} id={id} />
      </Suspense>
    );
  }
  if (isFile(id)) {
    return (
      <Suspense fallback={null}>
        <FilePane index={index} id={id} />
      </Suspense>
    );
  }
  if (isCompare(id)) {
    return (
      <Suspense fallback={null}>
        <ComparePane index={index} id={id} active={active} />
      </Suspense>
    );
  }
  if (isUltra(id)) {
    return (
      <Suspense fallback={null}>
        <UltraPane index={index} id={id} />
      </Suspense>
    );
  }
  if (isSubagent(id)) return <SubagentPane index={index} id={id} />;
  return <SessionPane index={index} id={id} />;
}

/** "Rewound from <title>" or "Forked from <title>": opens the session this one carries on from. Nothing once that
 * session is gone */
function CarriedOnFrom({ id, from, forked }: { id: string; from: string; forked: boolean }) {
  const t = useT();
  const title = useStore((s) => s.records[from]?.title);
  if (title === undefined) return null;
  const Icon = forked ? GitFork : History;
  return (
    <div className="flex px-[max(0.75rem,calc((100%_-_53rem)/2))] pt-2">
      <button
        type="button"
        title={t("pane.rewoundFromHint")}
        onClick={() => void useStore.getState().openInPane(from, undefined, `session:${id}`)}
        className="flex h-6 min-w-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground"
      >
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">{forked ? t("pane.forkedFrom", { title }) : t("pane.rewoundFrom", { title })}</span>
      </button>
    </div>
  );
}

function SessionPane({ index, id }: { index: number; id: string }) {
  const t = useT();
  // A tab behind another keeps what it last showed and skips stream updates until it is selected again
  const view = useStore(useHeldSelector((s: State) => (id ? s.sessions[id] : undefined)));
  const selected = useContext(PaneVisibleContext);
  // History is read when the tab is first selected, not for every tab restored behind another
  const reading = useReading(id, selected);
  const focused = useStore((s) => s.focusedPane === index);
  const {
    focusPane,
    sendPrompt,
    submitPrompt,
    cancel,
    cancelSubagent,
    openSubagent,
    respondPermission,
    setCategory,
    setApprovalMode,
    unqueue,
    sendQueuedNow,
    replyTo,
    runShell,
  } = useStore.getState();
  const queue = useStore((s) => (id ? s.queues[id] : undefined));
  const approvalMode = useStore((s) => (id ? (s.approvalModes[id] ?? "ask") : "ask"));
  const savedEffort = useStore((s) => (id ? s.effort.sessions[id] : undefined));
  const cached = useStore((s) => (view ? s.infoCache[view.record.profile] : undefined));
  const firstPermSubagentId = view?.permissions[0]?.subagentId ?? null;
  const firstPermSubagent = useStore((s) => (firstPermSubagentId ? s.subagents[subagentPaneOf(id, firstPermSubagentId)] : undefined));
  // Held while the tab is hidden, like the rest of a hidden session's view
  const toAsk = useProfilesToAsk(id);
  const listed = useStore(useHeldSelector((s: State) => listedRecords(s.records)));
  const canSendToSession = !!view && isListedRecord(view.record);
  const recipients = useMemo(
    () => (canSendToSession ? listed.filter((peer) => peer.id !== id && computerOf(peer.id) === computerOf(id)) : []),
    [canSendToSession, id, listed],
  );
  const paneRef = useRef<HTMLElement>(null);
  // The session view is replaced on every streamed chunk; the composer's props are derived from the parts that
  // stay the same between chunks, so the memoized Composer (and its slash and mention menus) skips those renders
  const status = view?.record.status;
  const recordModel = view?.record.model;
  const recordEffort = view?.record.effort;
  const liveInfo = view?.info;
  const pending = view?.pending;
  const composerInfo = useMemo(() => {
    if (!status) return null;
    // While not running, show the last known values (remembered for this profile) with the session's saved & pending choices applied on top
    const base = isStopped(status) || status === "starting" ? (liveInfo ?? cached ?? null) : (liveInfo ?? null);
    const useSaved = isStopped(status) || (status === "starting" && !liveInfo);
    const savedChoices: Partial<Record<Category, string>> = {};
    if (useSaved) {
      if (recordModel) savedChoices.model = recordModel;
      const eff = recordEffort ?? savedEffort;
      if (eff !== undefined && eff !== null) savedChoices.thought_level = eff;
    }
    const choices = { ...savedChoices, ...pending };
    return base && Object.keys(choices).length > 0 ? withChoices(base, choices) : base;
  }, [status, liveInfo, cached, recordModel, recordEffort, savedEffort, pending]);
  const onSend = useCallback((text: string, attachments: Attached[]) => submitPrompt(id, text, attachments), [submitPrompt, id]);
  const onSendTo = useCallback(
    (to: SessionRecipient[], text: string, attachments: Attached[], body: string) => useStore.getState().sendTo(id, to, text, attachments, body),
    [id],
  );
  const onStop = useCallback(() => void cancel(id), [cancel, id]);
  const onUnqueue = useCallback((k: string) => unqueue(id, k), [unqueue, id]);
  const onSendQueued = useCallback((key: string) => sendQueuedNow(id, key), [sendQueuedNow, id]);
  const onShell = useCallback((command: string) => void runShell(id, command), [runShell, id]);
  // Only while a turn runs: a command left unfinished by a turn that broke off is not running any more
  const canBackground = !!view?.info?.supports_background && !!view.transcript.inTurn;
  const toBackground = useMemo(() => (canBackground ? (toolCallId: string) => api.backgroundCommand(id, toolCallId) : null), [canBackground, id]);
  const onCd = useCallback((path: string) => useStore.getState().changeFolder(id, path), [id]);
  const onApprovalMode = useCallback((mode: ApprovalMode) => void setApprovalMode(id, mode), [setApprovalMode, id]);
  const onSet = useCallback((c: Category, v: string) => setCategory(id, c, v), [setCategory, id]);
  // The form that starts an Ultra Workflow, with the goal typed after /ultra-workflow; a new key each time it opens
  const [ultraGoal, setUltraGoal] = useState<{ goal: string; attachments: Attached[] } | null>(null);
  const [ultraKey, setUltraKey] = useState(0);
  const openUltra = useCallback((goal: string, attachments: Attached[]) => {
    setUltraGoal({ goal, attachments });
    setUltraKey((k) => k + 1);
  }, []);

  const resetContext = useStore((s) => s.resetContext);
  const writeHandoff = useStore((s) => s.writeHandoff);
  const onReset = useCallback(
    () =>
      resetContext(id).then(
        () => null,
        (e: unknown) => String(e),
      ),
    [resetContext, id],
  );
  const onHandoff = useCallback(
    () =>
      writeHandoff(id).then(
        () => null,
        (e: unknown) => String(e),
      ),
    [writeHandoff, id],
  );

  if (!view) return null;
  if (view.startingUltra) return <UltraStarting index={index} request={view.startingUltra} />;
  const r = view.record;
  // As the engine allows: a coding session in a repository, not started by another session or a workflow
  const canRunWorkflow = !!r.repo_path && !r.chat && !r.side_of && !r.delegate_of && !r.trashed_at;
  // The first prompt and a "Starting" line show while the agent starts, or while a stopped session reopens to take a prompt
  const startup = view.reopening ? "reopening" : r.status === "starting" || view.startingPrompt ? "starting" : undefined;

  return (
    <section
      ref={paneRef}
      aria-label={t("pane.label", { n: index + 1, title: r.title })}
      onMouseDown={() => focusPane(index)}
      className={cn("@container flex min-w-0 flex-col", focused && "bg-foreground/[0.01]")}
    >
      <div className="flex min-h-0 grow">
        <div data-drop-scope className="flex min-w-0 grow flex-col">
          {r.rewound_from && <CarriedOnFrom id={id} from={r.rewound_from} forked={false} />}
          {r.forked_from && <CarriedOnFrom id={id} from={r.forked_from} forked />}
          <UltraStrip sessionId={id} />
          <ToBackground.Provider value={toBackground}>
            <Transcript
              items={view.transcript.items}
              info={view.info}
              streaming={r.status === "working"}
              quiet={!!view.quiet}
              reading={reading}
              startup={startup}
              startingPrompt={view.startingPrompt}
              busy={view.transcript.inTurn || !!startup}
              onResend={(t, a) => void sendPrompt(id, t, a)}
              onReply={(t) => replyTo(id, t)}
              base={r.worktree_path ?? r.repo_path ?? undefined}
              commands={view.info?.commands?.length ? view.info.commands : view.commands?.length ? view.commands : (cached?.commands ?? EMPTY_COMMANDS)}
              sessionId={id}
            />
          </ToBackground.Provider>

          {/* Same width as the composer below it, with a gap above the input */}
          <div data-composer-notice className="flex flex-col gap-2 px-[max(0.75rem,calc((100%_-_53rem)/2))] pb-2 empty:hidden">
            {view.permissions.slice(0, 1).map((permission) => {
              const subId = permission.subagentId;
              const subMeta = subId
                ? {
                    title: firstPermSubagent?.info.title || t("subagent.defaultTitle"),
                    onOpen: () => openSubagent(id, subId),
                  }
                : undefined;
              const stop = () => {
                if (subId && firstPermSubagent?.info.can_cancel) void cancelSubagent(id, subId);
                else void cancel(id);
              };
              return (
                <PermissionCard
                  key={permission.permissionId}
                  permission={permission}
                  agent={r.agent}
                  subagent={subMeta}
                  onRespond={(o) => void respondPermission(id, permission.permissionId, o)}
                  onStop={stop}
                />
              );
            })}
            {view.permissions.length === 0 && <WorkflowApproval sessionId={id} />}
            <QuestionForms session={id} forms={view.forms} />
            <WorkflowQuestions sessionId={id} />
            <SetupBar sessionId={id} />
            <HandoffCard sessionId={id} />
            <SessionModelFix id={id} />
            {ultraGoal !== null && <UltraWorkflowStart key={ultraKey} sessionId={id} {...ultraGoal} onClose={() => setUltraGoal(null)} />}
          </div>

          <ResumeBar id={id} />
          <Composer
            scope={id}
            agent={r.agent}
            info={composerInfo}
            disabled={!!startup || !!view.sendingFirstPrompt}
            busy={view.transcript.inTurn && !startup}
            placeholder={
              isStopped(r.status)
                ? t("pane.placeholderRestart")
                : view.permissions.length
                  ? t("pane.placeholderPermission")
                  : view.forms.length
                    ? t("pane.placeholderQuestion")
                    : view.transcript.inTurn
                      ? t("pane.placeholderWorking")
                      : t("pane.placeholder")
            }
            onSend={onSend}
            sessionRecipients={recipients}
            profileRecipients={canRunWorkflow ? toAsk : undefined}
            ownProfile={view.record.profile}
            onSendTo={onSendTo}
            onStop={onStop}
            queue={queue ?? EMPTY_QUEUE}
            onUnqueue={onUnqueue}
            onSendQueued={onSendQueued}
            onShell={onShell}
            onCd={!r.worktree_path && r.repo_path && !r.chat && !r.side_of ? onCd : undefined}
            onUltraWorkflow={canRunWorkflow ? openUltra : undefined}
            onReset={r.side_of ? undefined : onReset}
            onHandoff={r.side_of ? undefined : onHandoff}
            root={r.worktree_path ?? r.repo_path}
            // The running agent's list, else the last one in this session's log, else the one remembered for the profile
            commands={view.info?.commands?.length ? view.info.commands : view.commands?.length ? view.commands : (cached?.commands ?? EMPTY_COMMANDS)}
            approvalMode={r.chat ? approvalMode : undefined}
            approvalHint={r.chat ? (approvalMode === "auto" ? t("composer.approvalChatAutoHint") : t("composer.approvalChatAskHint")) : undefined}
            onApprovalMode={r.chat ? onApprovalMode : undefined}
            onSet={onSet}
          />
        </div>
        <SessionSidePanel mainId={id} pane={paneRef} />
      </div>
    </section>
  );
}
