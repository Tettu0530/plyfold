// The branch on the changes page of a phone with full access: how it stands, and what can be done with it. What the
// window's Git pane does at a press is asked here first, since a push or a merge also reaches other people
import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Bot,
  CircleAlert,
  Ellipsis,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  PenLine,
  RefreshCw,
  Undo2,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Spinner } from "@/components/agentLogo";
import { BaseStatus, PrLines, UpstreamStatus } from "@/components/pane/gitParts";
import { Button } from "@/components/ui/button";
import { useT, type MessageKey } from "@/i18n";
import { gitAllows, nextGitStep, NO_STEP, unpushed } from "@/lib/gitNextStep";
import { fixChecksPrompt, resolvePrompt } from "@/lib/gitPrompts";
import type { PullRequest } from "@/lib/types";
import { stillKnown } from "@/state/gitStatus";
import { useComputer, useSend } from "./computers";
import type { RemoteSession } from "./feed";
import { goBack } from "./nav";
import { note, tell } from "./notes";
import { readBranch, readPullRequest, type BranchState, type Failure, type GitAct, type GitDone } from "./send";
import { isRunning } from "./status";
import { Sheet, SheetButtons, SheetRow } from "./ui";

export type Branch = ReturnType<typeof useBranch>;

/** The session's branch, read again whenever `asked` or the session's status changes. `on`: this phone may ask */
export function useBranch(session: RemoteSession | null, sessionId: string, on: boolean, asked: number) {
  const computer = useComputer();
  const status = session?.status;
  /** Undefined: not read yet. Null: no repository */
  const [git, setGit] = useState<BranchState | null>();
  const [error, setError] = useState<string | null>(null);
  const [found, setFound] = useState<{ branch: string; pr: PullRequest | null | undefined; error?: string } | null>(null);
  useEffect(() => {
    if (!on) return;
    let gone = false;
    readBranch(computer, sessionId)
      .then((next) => {
        if (gone) return;
        setGit(next);
        setError(null);
      })
      .catch((e: unknown) => !gone && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      gone = true;
    };
  }, [computer, sessionId, on, asked, status]);
  const branch = git?.info.branch;
  const remote = !!git?.info.remote_url;
  useEffect(() => {
    if (!on || !branch || !remote) return;
    let gone = false;
    readPullRequest(computer, sessionId)
      .then((pr) => !gone && setFound({ branch, pr }))
      .catch((e: unknown) => !gone && setFound((before) => ({ branch, pr: stillKnown(before, branch), error: e instanceof Error ? e.message : String(e) })));
    return () => {
      gone = true;
    };
  }, [computer, sessionId, on, asked, status, branch, remote]);

  if (!on || (!git && !error)) return null;
  if (!git) return { error, git: null };
  const { info, worktree } = git;
  const looked = branch && found?.branch === branch ? found : null;
  const pr = looked?.pr;
  const prError = looked?.error;
  const managed = worktree !== null;
  const onSessionBranch = !worktree || (worktree.on_session_branch && info.branch === git.branch);
  const busy = !!status && isRunning(status);
  const allowed = gitAllows({ info, onSessionBranch, worktree, pr });
  /** A merge into the start branch waits until the folder has it checked out */
  const elsewhere = !!git.started_from && !!worktree?.target && worktree.checked_out !== worktree.target;
  return {
    error,
    git,
    pr,
    prError,
    managed,
    busy,
    elsewhere,
    can: { ...allowed, merge: allowed.merge && !elsewhere },
    step: nextGitStep({ info, busy, managed, onSessionBranch, worktree, pr, prFailed: !!prError }),
  };
}

/** What the branch is and how it compares, over the changed files */
export function BranchPanel({ branch }: { branch: Branch }) {
  const t = useT();
  if (!branch) return null;
  if (!branch.git)
    return (
      <p role="alert" className="border-b px-4 py-3 text-xs leading-relaxed wrap-anywhere text-muted-foreground">
        {t("pane.gitStatusFailed", { error: branch.error ?? "" })}
      </p>
    );
  const { info } = branch.git;
  const { conflict } = info;
  return (
    <section aria-label={t("pane.gitActions")} className="flex flex-col gap-2.5 border-b px-4 py-3 text-xs">
      <div className="flex min-w-0 items-center gap-2">
        <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate font-mono">{info.branch ?? t("pane.gitDetached")}</span>
        {info.base && <BaseStatus info={info} base={info.base} />}
      </div>
      {conflict && (
        <div className="flex flex-col gap-1.5">
          <p className="flex items-center gap-2 text-error">
            <CircleAlert className="size-4 shrink-0" aria-hidden />
            {conflict.files.length > 0 ? t("pane.gitConflict", { count: conflict.files.length }) : t("pane.gitConflictResolved")}
          </p>
          <p className="leading-relaxed text-muted-foreground">{t(conflict.operation === "rebase" ? "pane.gitConflictRebase" : "pane.gitConflictMerge")}</p>
          <ul className="flex flex-col gap-0.5 font-mono empty:hidden">
            {conflict.files.map((file) => (
              <li key={file} className="truncate">
                {file}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="min-w-0 text-muted-foreground">
        <UpstreamStatus info={info} />
      </div>
      {branch.pr && (
        <a href={branch.pr.url} target="_blank" rel="noreferrer" className="-mx-2 flex min-w-0 flex-col gap-1 rounded-lg px-2 py-1.5 active:bg-accent">
          <PrLines pr={branch.pr} />
        </a>
      )}
      {branch.prError && <p className="leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground select-text">{branch.prError}</p>}
    </section>
  );
}

type Asking = "commit" | "pull" | "push" | "sync" | "pr" | "merge" | "abort";
type Doing = Asking | "fetch" | "resolve" | "fixChecks";
type Item = { id: Doing; label: string; Icon: LucideIcon; disabled?: boolean; detail?: string };

/** The next thing to do with the branch, and the rest behind a button. `onDone`: something may have changed */
export function BranchBar({ branch, session, onDone }: { branch: Branch; session: RemoteSession; onDone: () => void }) {
  const t = useT();
  const computer = useComputer();
  const send = useSend();
  const [more, setMore] = useState(false);
  const [asking, setAsking] = useState<Asking | null>(null);
  const [doing, setDoing] = useState<Doing | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  /** What git said when a sync stopped on conflicts, for the agent that is asked to resolve them */
  const [output, setOutput] = useState<string | null>(null);
  const open = useRef(asking);
  open.current = asking;
  const said = useCallback(
    (act: GitAct["act"], done: GitDone): string | null => {
      switch (act) {
        case "commit":
          return t("diff.committed", { hash: done.hash ?? "" });
        case "push":
          return t("pane.gitPushed", { upstream: done.upstream ?? "" });
        case "pull":
          return t("pane.gitPulled");
        case "sync":
          return done.stopped ? null : t("pane.gitSynced", { upstream: done.pushed ?? "" });
        case "pr":
          return t("diff.prCreated", { url: done.url ?? "" });
        case "merge":
          return t(done.cleaned ? "diff.mergedAndCleaned" : "diff.merged", { target: done.target ?? "" });
        case "abort":
          return t("pane.gitAborted");
        case "fetch":
          return t("remote.gitFetched");
      }
    },
    [t],
  );
  if (!branch?.git) return null;
  const { git, step, can, busy, managed, pr } = branch;
  const { info, worktree } = git;
  const target = worktree?.target ?? null;

  const run = async (act: GitAct) => {
    setDoing(act.act);
    setFailure(null);
    const done = await send.git(session.id, act);
    setDoing(null);
    // Also when no answer came: it may have been done
    onDone();
    if ("reason" in done) {
      setFailure(done);
      // The sheet that would say so is gone
      if (!open.current) tell(done);
      return;
    }
    if (done.stopped) setOutput(done.stopped.output);
    if (act.act === "abort") setOutput(null);
    setAsking(null);
    const text = said(act.act, done);
    if (text) note(text);
  };
  /** Have the agent do it, and go to the conversation where it does */
  const prompt = async (what: "resolve" | "fixChecks", text: string) => {
    setDoing(what);
    const failed = await send.prompt(session.id, { id: crypto.randomUUID(), text, images: [], files: [], to: null });
    setDoing(null);
    tell(failed);
    if (failed) return;
    note(t("pane.gitSentToAgent"));
    goBack({ page: "session", computer, session: session.id });
  };
  const choose = (id: Doing) => {
    setMore(false);
    if (id === "fetch") void run({ act: "fetch" });
    else if (id === "resolve") void (info.conflict && prompt(id, resolvePrompt(t, info.conflict, output)));
    else if (id === "fixChecks") void (pr && prompt(id, fixChecksPrompt(t, pr)));
    else {
      setFailure(null);
      setAsking(id);
    }
  };

  const items: Record<Doing, Item> = {
    commit: { id: "commit", label: t("diff.commit"), Icon: GitCommitHorizontal, disabled: !can.commit || busy },
    fetch: { id: "fetch", label: t("pane.gitFetch"), Icon: RefreshCw, disabled: !info.remote_url },
    push: { id: "push", label: t("pane.gitPush"), Icon: ArrowUp, disabled: !can.push || busy },
    pull: { id: "pull", label: t("pane.gitPull"), Icon: ArrowDown, disabled: !can.pull || busy },
    sync: { id: "sync", label: t("pane.gitSync"), Icon: ArrowDownUp, disabled: !can.sync || busy },
    pr: {
      id: "pr",
      label: t(unpushed(info) > 0 || !info.upstream ? "pane.gitPushAndCreatePr" : "pane.gitCreatePr"),
      Icon: GitPullRequest,
      disabled: !can.createPr || busy,
    },
    merge: {
      id: "merge",
      label: t("diff.mergeInto", { target: target ?? "" }),
      Icon: GitMerge,
      disabled: !can.merge || busy,
      detail: branch.elsewhere ? t("pane.gitMergeOtherBranch", { current: worktree?.checked_out ?? "HEAD", target: target ?? "" }) : undefined,
    },
    abort: { id: "abort", label: t("pane.gitAbortConflict"), Icon: Undo2, disabled: busy },
    resolve: { id: "resolve", label: t("pane.gitResolveWithAgent"), Icon: Bot, disabled: busy },
    fixChecks: { id: "fixChecks", label: t("pane.gitFixChecks"), Icon: Wrench, disabled: busy },
  };
  const next = step.kind === "none" || step.kind === "cleanUp" ? null : items[step.kind === "createPr" ? "pr" : step.kind];
  const rest = (
    ["commit", "fetch", "push", "pull", "sync", ...(managed ? ["pr"] : []), ...(target ? ["merge"] : []), ...(info.conflict ? ["abort"] : [])] as Doing[]
  ).filter((id) => id !== next?.id && (id !== "commit" || can.commit));
  const why: MessageKey = step.kind === "none" ? NO_STEP[step.reason] : "pane.gitWhyMerged";
  return (
    <div className="flex shrink-0 items-center gap-2 border-t bg-card px-4 pt-3 pb-[calc(var(--home)+0.75rem)]">
      {next ? (
        <Button type="button" disabled={next.disabled || doing !== null} onClick={() => choose(next.id)} className="h-12 min-w-0 grow text-sm">
          {doing === next.id ? <Spinner className="size-4" aria-hidden /> : <next.Icon className="size-4" aria-hidden />}
          <span className="min-w-0 truncate">{next.label}</span>
        </Button>
      ) : (
        <p className="min-w-0 grow text-xs leading-relaxed text-muted-foreground">
          {worktree?.merged && target && (step.kind === "cleanUp" || why === "pane.gitWhyMerged") ? t("diff.alreadyMerged", { target }) : t(why)}
        </p>
      )}
      <Button
        type="button"
        variant="outline"
        aria-label={t("pane.gitActions")}
        disabled={doing !== null}
        onClick={() => setMore(true)}
        className="size-12 shrink-0"
      >
        {doing !== null && doing !== next?.id ? <Spinner className="size-4" aria-hidden /> : <Ellipsis className="size-4" aria-hidden />}
      </Button>
      <Sheet title={t("pane.gitActions")} open={more} onClose={() => setMore(false)}>
        {rest.map((id) => {
          const { label, Icon, disabled, detail } = items[id];
          return (
            <SheetRow
              key={id}
              icon={<Icon className="size-[18px] shrink-0 text-muted-foreground" aria-hidden />}
              label={label}
              detail={detail}
              disabled={disabled}
              onClick={() => choose(id)}
            />
          );
        })}
      </Sheet>
      <Confirm
        asking={asking}
        item={asking && items[asking]}
        git={git}
        title={session.title}
        session={session.id}
        busy={doing !== null}
        failure={failure}
        onRun={(act) => void run(act)}
        onClose={() => setAsking(null)}
      />
    </div>
  );
}

/** Asked before each: what will happen, with what it needs to know */
function Confirm({
  asking,
  item,
  git,
  title,
  session,
  busy,
  failure,
  onRun,
  onClose,
}: {
  asking: Asking | null;
  item: Item | null;
  git: BranchState;
  /** The session's, to begin with */
  title: string;
  session: string;
  busy: boolean;
  failure: Failure | null;
  onRun: (act: GitAct) => void;
  onClose: () => void;
}) {
  // What it shows while it leaves
  const last = useRef<{ asking: Asking; item: Item } | null>(null);
  if (asking && item) last.current = { asking, item };
  const shown = last.current;
  return (
    <Sheet title={shown?.item.label ?? ""} open={asking !== null} onClose={onClose}>
      {shown && (
        <Step
          key={shown.asking}
          asking={shown.asking}
          item={shown.item}
          git={git}
          title={title}
          session={session}
          busy={busy}
          failure={failure}
          onRun={onRun}
          onClose={onClose}
        />
      )}
    </Sheet>
  );
}

const FIELD = "w-full rounded-lg border border-input bg-transparent px-3 outline-none focus:border-ring disabled:opacity-60";

function Step({
  asking,
  item,
  git,
  title,
  session,
  busy,
  failure,
  onRun,
  onClose,
}: Omit<Parameters<typeof Confirm>[0], "asking" | "item"> & { asking: Asking; item: Item }) {
  const t = useT();
  const send = useSend();
  const { info, worktree } = git;
  const branch = info.branch ?? "";
  const target = worktree?.target ?? "";
  const [text, setText] = useState(title);
  const [writing, setWriting] = useState(false);
  const [unwritten, setUnwritten] = useState<Failure | null>(null);
  const written = asking === "commit" || asking === "pr";
  const write = async () => {
    setWriting(true);
    setUnwritten(null);
    const answer = await send.commitMessage(session);
    setWriting(false);
    if ("reason" in answer) setUnwritten(answer);
    else setText(answer.message);
  };
  const hint = {
    commit: t("remote.gitCommitHint", { count: info.changed, branch }),
    push: t("pane.gitPushHint"),
    pull: t("pane.gitPullHint"),
    sync: t("pane.gitSyncHint"),
    pr: null,
    merge: t("remote.gitMergeHint", { count: worktree?.commits ?? 0, branch, target }),
    abort: t("remote.gitAbortHint"),
  }[asking];
  const act = (): GitAct => {
    if (asking === "commit") return { act: "commit", message: text, branch: info.branch };
    if (asking === "pr") return { act: "pr", title: text };
    if (asking === "merge") return { act: "merge", target };
    if (asking === "abort") return { act: "abort" };
    return { act: asking, branch };
  };
  const wrong = failure ?? unwritten;
  return (
    <form
      className="flex flex-col gap-3 px-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && !writing && (!written || text.trim())) onRun(act());
      }}
    >
      {hint && <p className="leading-relaxed wrap-anywhere text-muted-foreground">{hint}</p>}
      {asking === "merge" && git.cleans && <p className="leading-relaxed text-muted-foreground">{t("remote.gitMergeCleans")}</p>}
      {asking === "commit" && (
        <>
          <textarea
            rows={3}
            value={text}
            disabled={writing}
            onChange={(e) => setText(e.target.value)}
            aria-label={t("diff.commitMessageLabel")}
            className={`${FIELD} resize-none py-2.5 leading-6`}
          />
          <Button type="button" variant="outline" disabled={writing || busy} onClick={() => void write()} className="h-11 self-start text-sm">
            {writing ? <Spinner className="size-4" aria-hidden /> : <PenLine className="size-4" aria-hidden />}
            {t("pane.gitGenerate")}
          </Button>
        </>
      )}
      {asking === "pr" && (
        <input value={text} onChange={(e) => setText(e.target.value)} aria-label={t("compare.prTitle")} enterKeyHint="done" className={`${FIELD} h-12`} />
      )}
      {wrong && (
        <p role="alert" className="max-h-48 overflow-y-auto text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-error select-text">
          {wrong.reason === "unreachable"
            ? t("remote.gitUnreachable")
            : wrong.reason === "busy"
              ? t("diff.busyDuringTurn")
              : t(`remote.${wrong.reason}`, { error: wrong.message })}
        </p>
      )}
      <div className="-mx-2 -mt-3">
        <SheetButtons>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button type="submit" disabled={busy || writing || item.disabled || (written && !text.trim())}>
            {busy ? <Spinner className="size-4" aria-hidden /> : <item.Icon className="size-4" aria-hidden />}
            <span className="min-w-0 truncate">{item.label}</span>
          </Button>
        </SheetButtons>
      </div>
    </form>
  );
}
