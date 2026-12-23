import {
  ArrowDown,
  ArrowUp,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleX,
  Clock,
  Diff,
  Ellipsis,
  ExternalLink,
  FolderGit,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  RefreshCw,
  Trash2,
  type LucideIcon,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useEffect, useRef, useState } from "react";

import { Input } from "@/components/ui/input";
import { type MessageKey, useT } from "@/i18n";
import { api } from "@/lib/api";
import type { BranchStatus, FileStat, GitInfo, PullRequest, SessionRecord, WtStatus } from "@/lib/types";
import { cn } from "@/lib/utils";
import { gitSessionOf, useIsGitFolder, useStore } from "@/state/store";
import { Spinner } from "../icons";
import { Segmented } from "../Segmented";
import { GitHistoryView } from "./GitHistory";
import { PrRow, unpushed, useGitInfo } from "./GitMenu";
import { InitGitButton } from "./InitGit";

const BUTTON = "inline-flex min-h-8 items-center gap-2 rounded-lg border border-input px-3 text-xs hover:bg-accent disabled:opacity-40";
const PRIMARY =
  "inline-flex min-h-8 items-center gap-2 rounded-lg bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40";
const ITEM = "flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-xs outline-none data-[highlighted]:bg-accent data-[disabled]:opacity-40";

export function GitWorkspacePane({ index, id, active }: { index: number; id: string; active: boolean }) {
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
      <section className="flex min-w-0 flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
        <p>{r ? t(isGit ? "diff.noRepository" : "diff.notGit") : t("diff.sessionGone")}</p>
        {r?.repo_path && !isGit && !r.chat && !r.side_of && <InitGitButton path={r.repo_path} />}
        <button type="button" className={BUTTON} onClick={() => useStore.getState().closeTab(index, id)}>
          {t("pane.closePane")}
        </button>
      </section>
    );
  }

  return (
    <section
      aria-label={t("diff.dialogLabel", { title: r.title })}
      className="@container flex min-w-0 flex-col"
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

type Action = "commit" | "push" | "pull" | "fetch" | "merge" | "pr" | "discard" | "editor" | "openPr" | "openBranch";
type Confirmation = Extract<Action, "commit" | "pr" | "discard">;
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
  const [worktree, setWorktree] = useState<WtStatus | null>(null);
  // The PR lookup for a branch: its PR (null when it has none), or that the lookup failed
  const [prResult, setPrResult] = useState<{ branch: string; pr: PullRequest | null; failed?: boolean } | null>(null);
  const [confirm, setConfirm] = useState<Confirmation | null>(null);
  const [message, setMessage] = useState(r.title);
  // The files the commit will hold: every changed file until some are unticked
  const [changed, setChanged] = useState<FileStat[] | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [left, setLeft] = useState<Set<string>>(new Set());
  // Opening the form starts with every file ticked; a reload while it is open (after a failed commit, say) keeps
  // what was unticked
  useEffect(() => {
    if (confirm === "commit") setLeft(new Set());
  }, [confirm]);
  useEffect(() => {
    if (confirm !== "commit") return;
    let alive = true;
    void api.sessionDiff(r.id, { kind: "working" }, `commit:${diffVersion}`).then(
      (d) => {
        if (!alive) return;
        setChanged(d.files);
        setListError(null);
      },
      (problem) => {
        if (!alive) return;
        // Without the list the commit holds every change, as before
        setChanged(null);
        setListError(String(problem));
      },
    );
    return () => {
      alive = false;
    };
  }, [confirm, r.id, diffVersion]);
  const picked = changed?.filter((f) => !left.has(f.path)).map((f) => f.path) ?? [];
  const [running, setRunning] = useState<Action | null>(null);
  const [note, setNote] = useState<{ error: boolean; text: string } | null>(null);
  const operation = useRef(false);
  const managed = !!r.worktree_path && !original;
  const branch = info?.branch;
  const hasRemote = !!info?.remote_url;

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
        (pr) => current === request && setPrResult({ branch, pr }),
        () => current === request && setPrResult({ branch, pr: null, failed: true }),
      );
    };
    read();
    window.addEventListener("focus", read);
    return () => {
      request++;
      window.removeEventListener("focus", read);
    };
  }, [active, original, hasRemote, branch, r.id, diffVersion, busy]);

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
  const prLooked = !!branch && prResult?.branch === branch;
  const prFailed = prLooked && !!prResult.failed;
  // Known: looked up, and the answer came back (a PR, or none)
  const prKnown = prLooked && !prFailed;
  const pr = prKnown ? prResult.pr : null;
  const target = worktree?.target;
  const onSessionBranch = !managed || (!!worktree?.on_session_branch && branch === r.branch);
  const canCommit = !!branch && info.changed > 0 && onSessionBranch;
  const canPush =
    hasRemote && !!branch && onSessionBranch && !info.upstream_gone && info.behind === 0 && (unpushed(info) > 0 || (!info.upstream && info.commits.length > 0));
  const canPull = hasRemote && !!branch && onSessionBranch && info.behind > 0 && info.ahead === 0;
  const cleanCandidate = onSessionBranch && info.changed === 0 && !!worktree && !worktree.dirty && worktree.commits > 0 && !worktree.merged;
  const canCreatePr = cleanCandidate && hasRemote && prKnown && !pr && !info.upstream_gone && info.behind === 0;
  const canMerge = cleanCandidate && !!target && pr?.state !== "MERGED";
  const canDiscard = managed && onSessionBranch && !!worktree && (worktree.dirty || worktree.commits > 0);

  const commit: ActionItem = { id: "commit", label: t("diff.commitEllipsis"), Icon: GitCommitHorizontal, disabled: !canCommit || busy };
  const push: ActionItem = { id: "push", label: t("pane.gitPush"), Icon: ArrowUp, disabled: !canPush || busy, hint: t("pane.gitPushHint") };
  const pull: ActionItem = { id: "pull", label: t("pane.gitPull"), Icon: ArrowDown, disabled: !canPull || busy, hint: t("pane.gitPullHint") };
  const createPr: ActionItem = { id: "pr", label: t("diff.createPr"), Icon: GitPullRequest, disabled: !canCreatePr || busy };
  const openPr: ActionItem = { id: "openPr", label: t("pane.gitOpenPr"), Icon: ExternalLink };
  const primary = canCommit ? commit : pr?.state === "MERGED" && !canPush ? openPr : canPull ? pull : canPush ? push : canCreatePr ? createPr : null;
  const actions: ActionItem[] = [
    { id: "fetch", label: t("pane.gitFetch"), Icon: RefreshCw, disabled: !hasRemote, hint: t("pane.gitFetchHint") },
    push,
    pull,
    ...(managed ? [createPr] : []),
    ...(target ? [{ id: "merge", label: t("diff.mergeInto", { target }), Icon: GitMerge, disabled: !canMerge || busy } as const] : []),
    { id: "editor", label: t("diff.openInEditor"), Icon: ExternalLink },
    ...(branchUrl ? [{ id: "openBranch", label: t("pane.gitOpenWeb"), Icon: ExternalLink } as const] : []),
    ...(canDiscard ? [{ id: "discard", label: t("diff.discard"), Icon: Trash2, disabled: busy } as const] : []),
  ];
  const menu = actions.filter((item) => item.id !== primary?.id);

  async function execute(action: Action) {
    if (operation.current) return;
    operation.current = true;
    onActionRunning(true);
    setRunning(action);
    setNote(null);
    try {
      let text: string | undefined;
      switch (action) {
        case "commit":
          text = t("diff.committed", {
            hash: await api.commitSession(r.id, message, changed && left.size > 0 ? picked : undefined),
          });
          break;
        case "push":
          text = t("pane.gitPushed", { upstream: await api.gitPush(r.id) });
          break;
        case "pull":
          await api.gitPull(r.id);
          text = t("pane.gitPulled");
          break;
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
      setNote({ error: true, text: String(problem) });
    } finally {
      if (action !== "editor" && action !== "openPr" && action !== "openBranch") useStore.getState().bumpDiff();
      operation.current = false;
      onActionRunning(false);
      setRunning(null);
    }
  }

  function choose(action: Action) {
    if (action === "commit" || action === "pr" || action === "discard") setConfirm(action);
    else void execute(action);
  }

  const path = managed ? r.worktree_path : r.repo_path;
  return (
    <div className="min-h-0 grow overflow-auto">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-4 py-4">
        <header className="flex min-w-0 flex-col gap-1">
          <div className="flex items-center gap-2">
            <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <h2 className="min-w-0 truncate font-mono text-sm" title={branch ?? undefined}>
              {branch ?? t("pane.gitDetached")}
            </h2>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <FolderGit className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 truncate font-mono" title={path ?? undefined}>
              {path}
            </span>
          </div>
        </header>

        <dl className="flex flex-col divide-y border-y text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 py-2">
            <dt className="text-muted-foreground">{t("diff.workingChanges")}</dt>
            <dd className="flex min-w-0 items-center gap-2">
              <span>{info.changed ? t("diff.changedFilesCount", { count: info.changed }) : t("diff.noWorkingChanges")}</span>
              {!original && (
                <button type="button" className={BUTTON} onClick={() => useStore.getState().openDiff(r.id)}>
                  <Diff className="size-3.5" aria-hidden />
                  {t("diff.diffTab")}
                </button>
              )}
            </dd>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 py-2">
            <dt className="text-muted-foreground">{t("pane.gitUpstream")}</dt>
            <dd className="min-w-0">
              <UpstreamStatus info={info} />
            </dd>
          </div>
          {!original && hasRemote && branch && (
            <div className="flex flex-wrap items-center justify-between gap-2 py-2">
              <dt className="text-muted-foreground">{t("pane.gitPullRequest")}</dt>
              <dd className="min-w-0">
                {pr ? <PrRow pr={pr} title={r.title} /> : t(prFailed ? "pane.gitPrFailed" : prKnown ? "pane.gitNoPr" : "pane.gitLoading")}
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

        {original ? (
          <p className="text-xs text-muted-foreground">{t("pane.gitOriginalReadOnly")}</p>
        ) : (
          <div className="flex flex-col gap-2">
            {managed && branch !== r.branch && <p className="text-xs text-muted-foreground">{t("diff.branchChanged")}</p>}
            {busy && <p className="text-xs text-muted-foreground">{t("diff.busyDuringTurn")}</p>}
            {!busy && target && worktree?.merged && (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <CircleCheck className="size-4" aria-hidden />
                {t("diff.alreadyMerged", { target })}
              </p>
            )}
            {confirm ? (
              <form
                className="flex flex-col gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void execute(confirm);
                }}
              >
                {confirm === "commit" ? (
                  <>
                    <label className="text-xs text-muted-foreground" htmlFor={`git-message-${r.id}`}>
                      {left.size === 0
                        ? t("pane.gitCommitAll", { branch: branch ?? "" })
                        : t("pane.gitCommitPicked", { branch: branch ?? "", count: picked.length, total: changed?.length ?? 0 })}
                    </label>
                    <Input
                      id={`git-message-${r.id}`}
                      aria-label={t("diff.commitMessageLabel")}
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                      autoFocus
                    />
                    {listError && <p className="text-xs text-error">{t("pane.gitCommitListFailed", { error: listError })}</p>}
                    {changed && changed.length > 0 && (
                      <fieldset className="flex max-h-48 flex-col gap-0.5 overflow-y-auto rounded-lg border p-1.5">
                        <legend className="sr-only">{t("pane.gitCommitFiles")}</legend>
                        <label className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-0.5 text-xs text-muted-foreground hover:bg-accent">
                          <input
                            type="checkbox"
                            className="size-3.5 shrink-0"
                            checked={left.size === 0}
                            ref={(el) => {
                              if (el) el.indeterminate = left.size > 0 && left.size < changed.length;
                            }}
                            onChange={() => setLeft(left.size === 0 ? new Set(changed.map((f) => f.path)) : new Set())}
                          />
                          {t("pane.gitCommitFiles")}
                        </label>
                        {changed.map((f) => (
                          <label key={f.path} className="flex cursor-pointer items-center gap-2 rounded-md px-1 py-0.5 text-xs hover:bg-accent">
                            <input
                              type="checkbox"
                              className="size-3.5 shrink-0"
                              checked={!left.has(f.path)}
                              onChange={() =>
                                setLeft((prev) => {
                                  const next = new Set(prev);
                                  if (!next.delete(f.path)) next.add(f.path);
                                  return next;
                                })
                              }
                            />
                            <span className="min-w-0 grow truncate font-mono" title={f.path}>
                              {f.path}
                            </span>
                            <span className="shrink-0 font-mono tabular">
                              {f.binary ? (
                                <span className="text-muted-foreground">bin</span>
                              ) : (
                                <>
                                  <span className="text-working">+{f.added}</span> <span className="text-error">−{f.removed}</span>
                                </>
                              )}
                            </span>
                          </label>
                        ))}
                      </fieldset>
                    )}
                  </>
                ) : (
                  <p className="text-xs text-muted-foreground">{t(confirm === "pr" ? "diff.pushAndCreatePr" : "diff.discardWithCommits")}</p>
                )}
                <div className="flex flex-wrap gap-2">
                  <button type="button" className={BUTTON} onClick={() => setConfirm(null)} disabled={!!running}>
                    {t("common.cancel")}
                  </button>
                  <button
                    type="submit"
                    className={PRIMARY}
                    disabled={
                      !!running ||
                      busy ||
                      (confirm === "commit"
                        ? !canCommit || !message.trim() || (changed !== null && picked.length === 0)
                        : confirm === "pr"
                          ? !canCreatePr
                          : !canDiscard)
                    }
                  >
                    {running && <Spinner className="size-3.5" aria-hidden />}
                    {t(confirm === "commit" ? "diff.commit" : confirm === "pr" ? "pane.gitCreatePr" : "pane.gitDiscard")}
                  </button>
                </div>
              </form>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                {primary && (
                  <button type="button" className={PRIMARY} title={primary.hint} disabled={primary.disabled || !!running} onClick={() => choose(primary.id)}>
                    {running === primary.id ? <Spinner className="size-3.5" aria-hidden /> : <primary.Icon className="size-3.5" aria-hidden />}
                    {primary.label}
                  </button>
                )}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger asChild>
                    <button type="button" className={BUTTON} aria-label={t("pane.gitActions")} disabled={!!running}>
                      {running && running !== primary?.id ? <Spinner className="size-3.5" aria-hidden /> : <Ellipsis className="size-3.5" aria-hidden />}
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      align="start"
                      sideOffset={4}
                      className="z-[80] min-w-44 rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
                    >
                      {menu.map(({ id, label, Icon, disabled, hint }) => (
                        <DropdownMenu.Item
                          key={id}
                          title={hint}
                          className={cn(ITEM, id === "discard" && "text-error")}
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
              <p role="status" className={cn("text-xs whitespace-pre-wrap break-words select-text", note.error ? "text-error" : "text-muted-foreground")}>
                {note.text}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function UpstreamStatus({ info }: { info: GitInfo }) {
  const t = useT();
  if (info.upstream_gone) return t("pane.gitUpstreamGone", { upstream: info.upstream_gone });
  if (!info.upstream) return t(info.remote_url ? "pane.gitNotPushed" : "pane.gitNoRemote");
  if (info.ahead === 0 && info.behind === 0) return t("pane.gitUpToDate", { upstream: info.upstream });
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span className="min-w-0 truncate font-mono" title={info.upstream}>
        {info.upstream}
      </span>
      {info.ahead > 0 && (
        <span className="flex items-center gap-1 font-mono tabular" title={t("pane.gitAheadTitle")} aria-label={t("pane.gitAheadCount", { count: info.ahead })}>
          <ArrowUp className="size-3" aria-hidden />
          {info.ahead}
        </span>
      )}
      {info.behind > 0 && (
        <span
          className="flex items-center gap-1 font-mono tabular"
          title={t("pane.gitBehindTitle")}
          aria-label={t("pane.gitBehindCount", { count: info.behind })}
        >
          <ArrowDown className="size-3" aria-hidden />
          {info.behind}
        </span>
      )}
    </span>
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
