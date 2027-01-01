import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Bot,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Ellipsis,
  ExternalLink,
  FolderGit,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Link,
  PenLine,
  Pencil,
  RefreshCw,
  Trash2,
  Undo2,
  Unlink,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useEffect, useRef, useState } from "react";

import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { type MessageKey, useT } from "@/i18n";
import { api } from "@/lib/api";
import { gitAllows, nextGitStep, NO_STEP } from "@/lib/gitNextStep";
import { dismissMergedOffer, mergedOfferDismissed } from "@/lib/mergedOffer";
import { fixChecksPrompt, resolvePrompt } from "@/lib/gitPrompts";
import type { BranchStatus, FileStat, PullRequest, SessionRecord, WtStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { notePrFailed, notePullRequest, stillKnown, useGitStatus } from "@/state/gitStatus";
import { gitSessionOf, loadSession, useIsGitFolder, useStore } from "@/state/store";
import { Spinner } from "../icons";
import { Keys } from "../Keys";
import { Segmented } from "../Segmented";
import { UncommittedNote, useUncommitted } from "../UncommittedNote";
import { useUnmerged } from "../useUnmerged";
import { GitHistoryView } from "./GitHistory";
import { BaseStatus, UpstreamStatus } from "./gitParts";
import { PrFailed, PrRow, unpushed, useGitInfo } from "./GitMenu";
import { InitGitButton } from "./InitGit";
import { PrFeedback } from "./PrFeedback";

const BUTTON = "inline-flex min-h-8 items-center gap-2 rounded-lg border border-input px-3 text-xs hover:bg-accent disabled:opacity-40";
const PRIMARY =
  "inline-flex min-h-8 items-center gap-2 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40";
const ITEM = "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-xs outline-none data-[highlighted]:bg-accent data-[disabled]:opacity-40";

/** `embedded`: in a session's side panel, whose own header stands in for the pane's */
export function GitWorkspacePane({ index, id, active, embedded = false }: { index: number; id: string; active: boolean; embedded?: boolean }) {
  const t = useT();
  const sid = gitSessionOf(id);
  const r = useStore((s) => s.sessions[sid]?.record);
  const isGit = useIsGitFolder(r?.repo_path);
  const [tab, setTab] = useState<"overview" | "history">("overview");
  const [original, setOriginal] = useState(false);
  const [actionRunning, setActionRunning] = useState(false);
  const busy = r?.status === "starting" || r?.status === "working" || r?.status === "awaiting_permission" || r?.status === "stalled";
  const reviewingOriginal = original && !!r?.worktree_path;

  if (!r || !isGit || r.chat || r.side_of) {
    return (
      <section className={cn("flex min-w-0 flex-col items-center justify-center gap-2 text-xs text-muted-foreground", embedded && "min-h-0 grow")}>
        <p>{r ? t(isGit ? "diff.noRepository" : "diff.notGit") : t("diff.sessionGone")}</p>
        {r?.repo_path && !isGit && !r.chat && !r.side_of && <InitGitButton path={r.repo_path} />}
        {!embedded && (
          <button type="button" className={BUTTON} onClick={() => useStore.getState().closeTab(index, id)}>
            {t("pane.closePane")}
          </button>
        )}
      </section>
    );
  }

  return (
    <section
      aria-label={t("diff.dialogLabel", { title: r.title })}
      className={cn("@container flex min-w-0 flex-col", embedded && "min-h-0 grow")}
      onMouseDown={() => useStore.getState().focusPane(index)}
    >
      <fieldset disabled={actionRunning} className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b px-4 py-2 disabled:opacity-60">
        <Segmented
          label={t("diff.viewLabel")}
          value={tab}
          onChange={setTab}
          options={[
            { value: "overview", label: t("pane.gitOverview") },
            { value: "history", label: t("diff.gitHistory") },
          ]}
        />
        {tab === "overview" && r.worktree_path && (
          <Segmented
            label={t("pane.gitCheckoutScope")}
            value={reviewingOriginal ? "original" : "session"}
            onChange={(next) => setOriginal(next === "original")}
            options={[
              { value: "session", label: t("pane.gitSessionWorktree") },
              { value: "original", label: t("pane.gitOriginalCheckout") },
            ]}
          />
        )}
      </fieldset>
      {tab === "history" ? (
        <SessionHistory r={r} busy={busy} />
      ) : reviewingOriginal ? (
        <CheckoutOverview key="original" r={r} original busy={busy} active={active} onActionRunning={setActionRunning} />
      ) : (
        <CheckoutOverview key={r.worktree_path ?? "session"} r={r} busy={busy} active={active} onActionRunning={setActionRunning} />
      )}
    </section>
  );
}

function SessionHistory({ r, busy }: { r: SessionRecord; busy: boolean }) {
  const { info } = useGitInfo(r.id, busy);
  return (
    <GitHistoryView
      id={r.id}
      workspace={r.worktree_path ?? r.repo_path}
      sessionBranch={r.worktree_path ? r.branch : null}
      busy={busy}
      hasRemote={!!info?.remote_url}
      onChanged={useStore.getState().bumpDiff}
    />
  );
}

type Action =
  | "commit"
  | "generate"
  | "push"
  | "pull"
  | "sync"
  | "fetch"
  | "merge"
  | "pr"
  | "discard"
  | "editor"
  | "openPr"
  | "openBranch"
  | "fixChecks"
  | "resolve"
  | "abort"
  | "rename"
  | "linkPr"
  | "unlinkPr"
  | "cleanUp";
type Confirmation = "discard" | "cleanUp" | "rename" | "linkPr";
type ActionItem = { id: Action; label: string; Icon: LucideIcon; disabled?: boolean; hint?: string };

function CheckoutOverview({
  r,
  original = false,
  busy,
  active,
  onActionRunning,
}: {
  r: SessionRecord;
  original?: boolean;
  busy: boolean;
  active: boolean;
  onActionRunning: (running: boolean) => void;
}) {
  const t = useT();
  const { info, error, refresh } = useGitInfo(active ? r.id : "", busy, original, true);
  const diffVersion = useStore((s) => s.diffVersion);
  const inTurn = useStore((s) => !!s.sessions[r.id]?.transcript.inTurn);
  const [worktree, setWorktree] = useState<WtStatus | null>(null);
  // The PR lookup for a branch or a linked PR: the PR (null for none, undefined when that is not known), and why the last
  // one failed
  const linkedPr = r.linked_pr ?? null;
  const [prResult, setPrResult] = useState<{ branch: string; linked: string | null; pr: PullRequest | null | undefined; error?: string } | null>(null);
  const [prAsked, setPrAsked] = useState(0);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [message, setMessage] = useState(r.title);
  const [newName, setNewName] = useState("");
  const [prNamed, setPrNamed] = useState("");
  // The uncommitted files, each ticked for the commit until unticked
  const [changed, setChanged] = useState<FileStat[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [left, setLeft] = useState<Set<string>>(new Set());
  // What git printed when a sync stopped on conflicts, for the prompt that asks the agent to resolve them
  const [syncOutput, setSyncOutput] = useState<string | null>(null);
  const [running, setRunning] = useState<Action | null>(null);
  const [note, setNote] = useState<{ error: boolean; text: string } | null>(null);
  // "Not now" on the offer to remove a merged session's worktree (asked once per session)
  const [offerDismissed, setOfferDismissed] = useState(() => mergedOfferDismissed(r.id));
  const operation = useRef(false);
  const managed = !!r.worktree_path && !original;
  const branch = info?.branch;
  const hasRemote = !!info?.remote_url;
  const changedCount = info?.changed ?? 0;
  const removing = confirm === "cleanUp" && managed ? [r.id] : [];
  const unmerged = useUnmerged(removing)[0];
  const { uncommitted, ready: uncommittedRead } = useUncommitted(removing);

  useEffect(() => {
    if (!active || original) return;
    let alive = true;
    const read = () =>
      void api.sessionDiff(r.id, { kind: "working" }, `commit:${diffVersion}:${changedCount}:${busy}`).then(
        (d) => {
          if (!alive) return;
          setChanged(d.files);
          setListError(null);
        },
        (problem) => {
          if (!alive) return;
          // Without the list the commit holds every change
          setChanged(null);
          setListError(String(problem));
        },
      );
    read();
    window.addEventListener("focus", read);
    return () => {
      alive = false;
      window.removeEventListener("focus", read);
    };
  }, [active, original, r.id, diffVersion, changedCount, busy]);
  const picked = changed?.filter((f) => !left.has(f.path)).map((f) => f.path) ?? [];
  const pickedAll = !changed || picked.length === changed.length;

  useEffect(() => {
    if (!active || !managed) return;
    let request = 0;
    const read = () => {
      const current = ++request;
      void api.worktreeStatus(r.id).then(
        (status) => current === request && setWorktree(status),
        () => current === request && setWorktree(null),
      );
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      request++;
      window.removeEventListener("focus", read);
    };
  }, [active, managed, r.id, branch, diffVersion, busy]);

  useEffect(() => {
    if (!active || original || !hasRemote || !branch) return;
    let request = 0;
    const read = () => {
      const current = ++request;
      void api.pullRequest(r.id).then(
        (pr) => {
          notePullRequest(r.id, branch, pr, diffVersion);
          if (current === request) setPrResult({ branch, linked: linkedPr, pr });
        },
        (e) => {
          const seen = useGitStatus.getState()[r.id];
          notePrFailed(r.id, branch, String(e), diffVersion);
          if (current === request)
            setPrResult((before) => ({
              branch,
              linked: linkedPr,
              pr: stillKnown(before?.linked === linkedPr ? before : null, branch) ?? stillKnown({ branch: seen?.prBranch, pr: seen?.pr }, branch),
              error: String(e),
            }));
        },
      );
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      request++;
      window.removeEventListener("focus", read);
    };
  }, [active, original, hasRemote, branch, linkedPr, r.id, diffVersion, busy, prAsked]);

  // What plugins say about the branch (CI elsewhere, a tracker). Plyfold reuses their answers for a minute
  const [branchStatus, setBranchStatus] = useState<BranchStatus[]>([]);
  useEffect(() => {
    if (!active || original || !branch) return;
    let request = 0;
    const read = () => {
      const current = ++request;
      void api.branchStatus(r.id).then(
        (rows) => current === request && setBranchStatus(rows),
        () => current === request && setBranchStatus([]),
      );
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      request++;
      window.removeEventListener("focus", read);
    };
  }, [active, original, branch, r.id, diffVersion, busy]);

  if (error || !info) {
    return (
      <div className="flex flex-wrap items-center gap-2 px-4 py-4 text-xs text-muted-foreground" role="status">
        <span>{error ? t("pane.gitStatusFailed", { error }) : t("pane.gitLoading")}</span>
        {error && (
          <button type="button" className={BUTTON} onClick={() => void refresh()}>
            <RefreshCw className="size-3.5" aria-hidden />
            {t("pane.gitRefresh")}
          </button>
        )}
      </div>
    );
  }

  const branchUrl = info.web_url && branch ? `${info.web_url}/tree/${branch.split("/").map(encodeURIComponent).join("/")}` : info.web_url;
  const looked = branch && prResult?.branch === branch && prResult.linked === linkedPr ? prResult : null;
  const pr = looked?.pr;
  const target = worktree?.target;
  const conflict = info.conflict;
  const onSessionBranch = !managed || (!!worktree?.on_session_branch && branch === r.branch);
  const can = gitAllows({ info, onSessionBranch, worktree, pr });
  // A session that started from a branch merges into it only while the original folder has it checked out
  const mergeElsewhere = !!r.base_branch && !!worktree && !!target && worktree.checked_out !== target;
  // Renamed only while the branch is on this machine alone: not pushed, so no pull request either
  const canRename = managed && onSessionBranch && !conflict && !!branch && !info.upstream && !info.upstream_gone && (!pr || !!pr.other_branch);
  const canDiscard = managed && onSessionBranch && !conflict && !!worktree && (worktree.dirty || worktree.commits > 0);
  const offered = nextGitStep({
    info,
    busy: busy || inTurn,
    managed,
    onSessionBranch,
    worktree: worktree && { commits: worktree.commits, merged: worktree.merged },
    pr,
    prFailed: !!looked?.error,
  });
  // Once the offer is turned down it is not made again; the removal moves to the menu
  const step: typeof offered = offered.kind === "cleanUp" && offerDismissed ? { kind: "none", reason: "merged" } : offered;
  const prMerged = pr?.state === "MERGED";

  const push: ActionItem = { id: "push", label: t("pane.gitPush"), Icon: ArrowUp, disabled: !can.push || busy, hint: t("pane.gitPushHint") };
  const pull: ActionItem = { id: "pull", label: t("pane.gitPull"), Icon: ArrowDown, disabled: !can.pull || busy, hint: t("pane.gitPullHint") };
  const sync: ActionItem = { id: "sync", label: t("pane.gitSync"), Icon: ArrowDownUp, disabled: !can.sync || busy, hint: t("pane.gitSyncHint") };
  const createPr: ActionItem = {
    id: "pr",
    label: t(unpushed(info) > 0 || !info.upstream ? "pane.gitPushAndCreatePr" : "pane.gitCreatePr"),
    Icon: GitPullRequest,
    disabled: !can.createPr || busy,
  };
  const primary: ActionItem | null =
    step.kind === "createPr"
      ? { ...createPr, label: t(step.push ? "pane.gitPushAndCreatePr" : "pane.gitCreatePr") }
      : step.kind === "sync"
        ? sync
        : step.kind === "pull"
          ? pull
          : step.kind === "push"
            ? push
            : step.kind === "fixChecks"
              ? { id: "fixChecks", label: t("pane.gitFixChecks"), Icon: Wrench, disabled: busy || inTurn }
              : step.kind === "cleanUp"
                ? { id: "cleanUp", label: t("pane.gitCleanUp"), Icon: Trash2, disabled: busy }
                : null;
  const actions: ActionItem[] = [
    { id: "fetch", label: t("pane.gitFetch"), Icon: RefreshCw, disabled: !hasRemote, hint: t("pane.gitFetchHint") },
    push,
    pull,
    sync,
    ...(managed ? [createPr] : []),
    ...(target
      ? [
          {
            id: "merge",
            label: t("diff.mergeInto", { target }),
            Icon: GitMerge,
            disabled: !can.merge || busy,
            hint: mergeElsewhere ? t("pane.gitMergeOtherBranch", { current: worktree?.checked_out ?? "HEAD", target }) : undefined,
          } as const,
        ]
      : []),
    ...(managed
      ? [
          {
            id: "rename",
            label: t("pane.gitRenameBranch"),
            Icon: Pencil,
            disabled: !canRename || busy || inTurn,
            hint: managed && (info.upstream || info.upstream_gone || (pr && !pr.other_branch)) ? t("pane.gitRenameBranchPushed") : undefined,
          } as const,
        ]
      : []),
    ...(hasRemote && branch ? [{ id: "linkPr", label: t("pane.gitLinkPr"), Icon: Link } as const] : []),
    ...(linkedPr ? [{ id: "unlinkPr", label: t("pane.gitUnlinkPr"), Icon: Unlink } as const] : []),
    ...(pr ? [{ id: "openPr", label: t("pane.gitOpenPr"), Icon: ExternalLink } as const] : []),
    { id: "editor", label: t("diff.openInEditor"), Icon: ExternalLink },
    ...(branchUrl ? [{ id: "openBranch", label: t("pane.gitOpenWeb"), Icon: ExternalLink } as const] : []),
    ...(canDiscard ? [{ id: "discard", label: t("diff.discard"), Icon: Trash2, disabled: busy } as const] : []),
    ...(offered.kind === "cleanUp" && offerDismissed ? [{ id: "cleanUp", label: t("pane.gitCleanUp"), Icon: Trash2, disabled: busy } as const] : []),
  ];
  const menu = actions.filter((item) => item.id !== primary?.id);

  /** Start a turn in the session with this prompt; a reason when it cannot take one now */
  async function prompt(text: string): Promise<string | null> {
    await loadSession(r.id);
    const session = useStore.getState().sessions[r.id];
    if (!session || session.transcript.inTurn || !["idle", "suspended", "closed", "error"].includes(session.record.status)) {
      return t("diff.commentSessionBusy");
    }
    return useStore.getState().sendPrompt(r.id, text);
  }

  async function execute(action: Action) {
    if (operation.current) return;
    // Merging into the start branch is refused while the original folder has another branch checked out: say so here
    if (action === "merge" && mergeElsewhere) {
      setNote({ error: true, text: t("pane.gitMergeOtherBranch", { current: worktree?.checked_out ?? "HEAD", target: target ?? "" }) });
      return;
    }
    operation.current = true;
    onActionRunning(true);
    setRunning(action);
    setNote(null);
    // Whether the checkout may have changed, so every pane reads it again
    const changes = !["editor", "openPr", "openBranch", "generate", "fixChecks", "resolve", "linkPr", "unlinkPr", "cleanUp"].includes(action);
    try {
      let text: string | undefined;
      switch (action) {
        case "commit":
          text = t("diff.committed", { hash: await api.commitSession(r.id, message, changed && !pickedAll ? picked : undefined) });
          setMessage(r.title);
          setLeft(new Set());
          break;
        case "generate":
          setMessage(await api.commitMessage(r.id));
          break;
        case "push":
          text = t("pane.gitPushed", { upstream: await api.gitPush(r.id) });
          break;
        case "pull":
          await api.gitPull(r.id);
          text = t("pane.gitPulled");
          break;
        case "sync": {
          const result = await api.gitSync(r.id);
          if (result.stopped) setSyncOutput(result.stopped.output);
          else text = t("pane.gitSynced", { upstream: result.pushed ?? "" });
          break;
        }
        case "fetch":
          await api.gitFetch(r.id);
          break;
        case "merge": {
          const result = await api.mergeSession(r.id);
          if (result.cleaned) await useStore.getState().reloadSessions();
          text = t(result.cleaned ? "diff.mergedAndCleaned" : "diff.merged", { target: result.target });
          break;
        }
        case "pr":
          text = t("diff.prCreated", { url: await api.createPr(r.id) });
          break;
        case "discard":
          await api.discardSessionChanges(r.id);
          text = t("diff.discarded");
          break;
        case "rename": {
          const renamed = await api.renameBranch(r.id, newName.trim());
          text = t("pane.gitRenamedBranch", { branch: renamed });
          break;
        }
        case "linkPr":
        case "unlinkPr":
          await api.setPullRequest(r.id, action === "linkPr" ? prNamed.trim() : null);
          text = t(action === "linkPr" ? "pane.gitPrLinkedNow" : "pane.gitPrUnlinked");
          break;
        case "abort":
          await api.gitAbort(r.id);
          setSyncOutput(null);
          text = t("pane.gitAborted");
          break;
        case "fixChecks":
        case "resolve": {
          const request = action === "resolve" ? conflict && resolvePrompt(t, conflict, syncOutput) : pr && fixChecksPrompt(t, pr, branchStatus);
          if (!request) break;
          const problem = await prompt(request);
          if (problem) throw new Error(problem);
          text = t("pane.gitSentToAgent");
          break;
        }
        case "cleanUp": {
          // The session and this pane go with it; a branch kept for unmerged commits is listed in the sidebar
          const kept = await useStore.getState().removeSession(r.id, true);
          useStore.getState().noteKeptBranches(kept ? [kept] : []);
          return;
        }
        case "editor":
          text = t("diff.openedIn", { editor: await api.openInEditor(r.id) });
          break;
        case "openPr":
          if (pr) await api.openUrl(pr.url);
          break;
        case "openBranch":
          if (branchUrl) await api.openUrl(branchUrl);
          break;
      }
      if (text) setNote({ error: false, text });
      setConfirm(null);
    } catch (problem) {
      setNote({ error: true, text: problem instanceof Error ? problem.message : String(problem) });
    } finally {
      if (changes) useStore.getState().bumpDiff();
      operation.current = false;
      onActionRunning(false);
      setRunning(null);
    }
  }

  function choose(action: Action) {
    if (action === "rename") setNewName(branch ?? "");
    if (action === "linkPr") setPrNamed("");
    if (action === "discard" || action === "cleanUp" || action === "rename" || action === "linkPr") setConfirm(action);
    else void execute(action);
  }

  const commitDisabled = !can.commit || busy || !!running || !message.trim() || (changed !== null && picked.length === 0);
  const commitFirst = step.kind === "commit";
  const path = managed ? r.worktree_path : r.repo_path;
  return (
    <div className="min-h-0 grow overflow-auto">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-4 py-4">
        <header className="flex min-w-0 flex-col gap-1">
          <div className="flex min-w-0 items-center gap-2">
            <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <h2 className="min-w-0 truncate font-mono text-sm" title={branch ?? undefined}>
              {branch ?? t("pane.gitDetached")}
            </h2>
            {info.base && <BaseStatus info={info} base={info.base} />}
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <FolderGit className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 truncate font-mono" title={path ?? undefined}>
              {path}
            </span>
          </div>
        </header>

        {original ? (
          <p className="text-xs text-muted-foreground">{t("pane.gitOriginalReadOnly")}</p>
        ) : (
          <>
            {conflict && (
              <section aria-labelledby={`git-conflict-${r.id}`} className="flex flex-col gap-2">
                <h3 id={`git-conflict-${r.id}`} className="flex items-center gap-2 text-sm text-error">
                  <CircleAlert className="size-4 shrink-0" aria-hidden />
                  {conflict.files.length > 0 ? t("pane.gitConflict", { count: conflict.files.length }) : t("pane.gitConflictResolved")}
                </h3>
                <p className="text-xs text-muted-foreground">{t(conflict.operation === "rebase" ? "pane.gitConflictRebase" : "pane.gitConflictMerge")}</p>
                {conflict.files.length > 0 && (
                  <ul className="flex max-h-32 flex-col gap-0.5 overflow-y-auto font-mono text-xs">
                    {conflict.files.map((file) => (
                      <li key={file} className="truncate" title={file}>
                        {file}
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={PRIMARY} disabled={busy || inTurn || !!running} onClick={() => void execute("resolve")}>
                    {running === "resolve" ? <Spinner className="size-3.5" aria-hidden /> : <Bot className="size-3.5" aria-hidden />}
                    {t("pane.gitResolveWithAgent")}
                  </button>
                  <button type="button" className={BUTTON} disabled={busy || !!running} onClick={() => void execute("abort")}>
                    {running === "abort" ? <Spinner className="size-3.5" aria-hidden /> : <Undo2 className="size-3.5" aria-hidden />}
                    {t("pane.gitAbortConflict")}
                  </button>
                </div>
              </section>
            )}

            <form
              aria-label={t("diff.commit")}
              className="flex flex-col gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!commitDisabled) void execute("commit");
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs text-muted-foreground" htmlFor={`git-message-${r.id}`}>
                  {t("diff.commitMessageLabel")}
                </label>
                <button
                  type="button"
                  className={BUTTON}
                  title={t("pane.gitGenerateHint")}
                  disabled={!can.commit || busy || inTurn || !!running}
                  onClick={() => void execute("generate")}
                >
                  {running === "generate" ? <Spinner className="size-3.5" aria-hidden /> : <PenLine className="size-3.5" aria-hidden />}
                  {t("pane.gitGenerate")}
                </button>
              </div>
              <Textarea
                id={`git-message-${r.id}`}
                rows={2}
                className="min-h-0 text-xs md:text-xs"
                value={message}
                disabled={running === "generate"}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (!commitDisabled) void execute("commit");
                  }
                }}
              />
              {listError && <p className="text-xs text-error">{t("pane.gitCommitListFailed", { error: listError })}</p>}
              {changed && changed.length > 0 ? (
                <fieldset className="flex max-h-56 min-w-0 flex-col gap-0.5 overflow-y-auto">
                  <legend className="sr-only">{t("pane.gitCommitFiles")}</legend>
                  <label className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-0.5 text-xs text-muted-foreground hover:bg-accent">
                    <input
                      type="checkbox"
                      className="size-3.5 shrink-0"
                      checked={pickedAll}
                      ref={(el) => {
                        if (el) el.indeterminate = !pickedAll && picked.length > 0;
                      }}
                      onChange={() => setLeft(pickedAll ? new Set(changed.map((f) => f.path)) : new Set())}
                    />
                    {pickedAll
                      ? t("pane.gitCommitAll", { branch: branch ?? "" })
                      : t("pane.gitCommitPicked", { branch: branch ?? "", count: picked.length, total: changed.length })}
                  </label>
                  {changed.map((f) => (
                    <div key={f.path} className="flex items-center gap-2 rounded-md px-1 text-xs hover:bg-accent">
                      <input
                        type="checkbox"
                        className="size-3.5 shrink-0"
                        aria-label={t("pane.gitCommitInclude", { path: f.path })}
                        checked={!left.has(f.path)}
                        onChange={() =>
                          setLeft((prev) => {
                            const next = new Set(prev);
                            if (!next.delete(f.path)) next.add(f.path);
                            return next;
                          })
                        }
                      />
                      <button
                        type="button"
                        className="flex min-w-0 grow items-center gap-2 py-0.5 text-left"
                        title={t("pane.gitOpenFileDiff", { path: f.path })}
                        onClick={() => useStore.getState().openDiff(r.id, "working", f.path)}
                      >
                        <span className="min-w-0 grow truncate font-mono">{f.path}</span>
                        <span className="shrink-0 font-mono tabular">
                          {f.binary ? (
                            <span className="text-muted-foreground">bin</span>
                          ) : (
                            <>
                              <span className="text-working">+{f.added}</span> <span className="text-error">−{f.removed}</span>
                            </>
                          )}
                        </span>
                      </button>
                    </div>
                  ))}
                </fieldset>
              ) : (
                <p className="text-xs text-muted-foreground">{t("diff.noWorkingChanges")}</p>
              )}
              <div className="flex flex-wrap items-center gap-2">
                <button type="submit" className={commitFirst ? PRIMARY : BUTTON} disabled={commitDisabled}>
                  {running === "commit" ? <Spinner className="size-3.5" aria-hidden /> : <GitCommitHorizontal className="size-3.5" aria-hidden />}
                  {t("diff.commit")}
                  <Keys keys={["cmd", "enter"]} onPrimary={commitFirst} />
                </button>
              </div>
            </form>

            <div className="flex flex-col gap-2 border-t pt-4">
              {confirm === "rename" ? (
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (newName.trim() && newName.trim() !== branch) void execute("rename");
                  }}
                >
                  <label className="text-xs text-muted-foreground" htmlFor={`git-rename-${r.id}`}>
                    {t("pane.gitRenameBranchLabel")}
                  </label>
                  <Input
                    id={`git-rename-${r.id}`}
                    autoFocus
                    value={newName}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    className="h-8 font-mono text-xs md:text-xs"
                    onChange={(e) => setNewName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setConfirm(null);
                      }
                    }}
                  />
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={BUTTON} onClick={() => setConfirm(null)} disabled={!!running}>
                      {t("common.cancel")}
                    </button>
                    <button type="submit" className={BUTTON} disabled={!!running || busy || !canRename || !newName.trim() || newName.trim() === branch}>
                      {running === "rename" ? <Spinner className="size-3.5" aria-hidden /> : <Pencil className="size-3.5" aria-hidden />}
                      {t("pane.gitRenameBranchRun")}
                    </button>
                  </div>
                </form>
              ) : confirm === "linkPr" ? (
                <form
                  className="flex flex-col gap-2"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (prNamed.trim()) void execute("linkPr");
                  }}
                >
                  <label className="text-xs text-muted-foreground" htmlFor={`git-link-pr-${r.id}`}>
                    {t("pane.gitLinkPrLabel")}
                  </label>
                  <Input
                    id={`git-link-pr-${r.id}`}
                    autoFocus
                    value={prNamed}
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    className="h-8 font-mono text-xs md:text-xs"
                    onChange={(e) => setPrNamed(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        setConfirm(null);
                      }
                    }}
                  />
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={BUTTON} onClick={() => setConfirm(null)} disabled={!!running}>
                      {t("common.cancel")}
                    </button>
                    <button type="submit" className={BUTTON} disabled={!!running || !prNamed.trim()}>
                      {running === "linkPr" ? <Spinner className="size-3.5" aria-hidden /> : <Link className="size-3.5" aria-hidden />}
                      {t("pane.gitLinkPrRun")}
                    </button>
                  </div>
                </form>
              ) : confirm ? (
                <div className="flex flex-col gap-2">
                  <p className="text-xs text-muted-foreground">{t(confirm === "cleanUp" ? "pane.gitCleanUpConfirm" : "diff.discardWithCommits")}</p>
                  {confirm === "cleanUp" && unmerged && <p className="text-xs text-muted-foreground">{t("sidebar.unmergedKept", { ...unmerged })}</p>}
                  <UncommittedNote ids={removing} uncommitted={uncommitted} className="text-xs" />
                  <div className="flex flex-wrap gap-2">
                    <button type="button" className={BUTTON} onClick={() => setConfirm(null)} disabled={!!running}>
                      {t("common.cancel")}
                    </button>
                    <button
                      type="button"
                      className={cn(BUTTON, "text-error")}
                      disabled={!!running || busy || !uncommittedRead || (confirm === "discard" && !canDiscard)}
                      onClick={() => void execute(confirm)}
                    >
                      {running ? <Spinner className="size-3.5" aria-hidden /> : <Trash2 className="size-3.5" aria-hidden />}
                      {t(confirm === "cleanUp" ? "pane.gitCleanUpRun" : "pane.gitDiscard")}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  {step.kind === "cleanUp" && (
                    <p className="w-full text-xs text-muted-foreground">
                      {prMerged ? t("pane.gitMergedOffer") : worktree?.merged && target ? t("diff.alreadyMerged", { target }) : t("pane.gitWhyMerged")}
                    </p>
                  )}
                  {primary ? (
                    <button type="button" className={PRIMARY} title={primary.hint} disabled={primary.disabled || !!running} onClick={() => choose(primary.id)}>
                      {running === primary.id ? <Spinner className="size-3.5" aria-hidden /> : <primary.Icon className="size-3.5" aria-hidden />}
                      {primary.label}
                    </button>
                  ) : (
                    step.kind === "none" && (
                      <p className="min-w-0 grow text-xs text-muted-foreground">
                        {step.reason === "merged" && !prMerged && worktree?.merged && target ? t("diff.alreadyMerged", { target }) : t(NO_STEP[step.reason])}
                      </p>
                    )
                  )}
                  {step.kind === "cleanUp" && (
                    <button
                      type="button"
                      className={BUTTON}
                      disabled={!!running}
                      onClick={() => {
                        dismissMergedOffer(r.id);
                        setOfferDismissed(true);
                      }}
                    >
                      {t("pane.gitNotNow")}
                    </button>
                  )}
                  <DropdownMenu.Root>
                    <DropdownMenu.Trigger asChild>
                      <button type="button" className={cn(BUTTON, "ml-auto")} aria-label={t("pane.gitActions")} disabled={!!running}>
                        {running && menu.some((item) => item.id === running) ? (
                          <Spinner className="size-3.5" aria-hidden />
                        ) : (
                          <Ellipsis className="size-3.5" aria-hidden />
                        )}
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        align="end"
                        sideOffset={4}
                        className="z-[80] min-w-44 rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
                      >
                        {menu.map(({ id, label, Icon, disabled, hint }) => (
                          <DropdownMenu.Item
                            key={id}
                            title={hint}
                            className={cn(ITEM, (id === "discard" || id === "cleanUp") && "text-error")}
                            disabled={disabled}
                            onSelect={() => choose(id)}
                          >
                            <Icon className="size-3.5" aria-hidden />
                            {label}
                          </DropdownMenu.Item>
                        ))}
                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>
                </div>
              )}
              {note && (
                <p role="status" className={cn("text-xs break-words whitespace-pre-wrap select-text", note.error ? "text-error" : "text-muted-foreground")}>
                  {note.text}
                </p>
              )}
            </div>
          </>
        )}

        <dl className="flex flex-col divide-y border-y text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 py-2">
            <dt className="text-muted-foreground">{t("pane.gitUpstream")}</dt>
            <dd className="min-w-0">
              <UpstreamStatus info={info} />
            </dd>
          </div>
          {!original && hasRemote && branch && (
            <div className="flex flex-wrap items-center justify-between gap-2 py-2">
              <dt className="text-muted-foreground">{t("pane.gitPullRequest")}</dt>
              <dd className="flex min-w-0 flex-col gap-1">
                {pr ? <PrRow pr={pr} title={r.title} /> : !looked?.error && t(looked ? "pane.gitNoPr" : "pane.gitLoading")}
                {linkedPr && <span className="px-2 text-muted-foreground">{t("pane.gitPrLinked")}</span>}
                {looked?.error && <PrFailed error={looked.error} onRetry={() => setPrAsked((n) => n + 1)} />}
              </dd>
            </div>
          )}
          {!original &&
            branchStatus.map((row) => (
              <div key={row.plugin} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <dt className="text-muted-foreground">{row.plugin}</dt>
                <dd className="min-w-0">
                  <BranchStatusRow row={row} />
                </dd>
              </div>
            ))}
        </dl>
        {!original && pr?.state === "OPEN" && <PrFeedback key={pr.url} id={r.id} pr={pr} />}
      </div>
    </div>
  );
}

const BRANCH_STATE: Record<BranchStatus["state"], { Icon: LucideIcon; className: string; key: MessageKey }> = {
  pass: { Icon: CircleCheck, className: "text-working", key: "pane.gitBranchPass" },
  fail: { Icon: CircleX, className: "text-error", key: "pane.gitBranchFail" },
  pending: { Icon: Clock, className: "text-permission", key: "pane.gitBranchPending" },
  neutral: { Icon: CircleDashed, className: "text-muted-foreground", key: "pane.gitBranchNeutral" },
  error: { Icon: CircleAlert, className: "text-error", key: "pane.gitBranchError" },
};

/** One plugin's word on the branch: its state, its label, and a link to the details when it gave one */
function BranchStatusRow({ row }: { row: BranchStatus }) {
  const t = useT();
  const { Icon, className, key } = BRANCH_STATE[row.state];
  const text = row.label ?? t(key);
  const body = (
    <span className="flex min-w-0 items-center gap-1.5">
      <Icon className={cn("size-3.5 shrink-0", className)} aria-hidden />
      <span className="sr-only">{t(key)}</span>
      <span className="min-w-0 truncate text-sm">{text}</span>
      {row.url && <ExternalLink className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
    </span>
  );
  return row.url ? (
    <button type="button" onClick={() => void api.openUrl(row.url!)} title={text} className="flex min-w-0 rounded-md px-2 py-1 text-left hover:bg-accent">
      {body}
    </button>
  ) : (
    <span title={text} className="flex min-w-0 px-2 py-1">
      {body}
    </span>
  );
}
