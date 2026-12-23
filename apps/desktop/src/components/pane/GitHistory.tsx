import { CloudDownload, GitBranch, GitCommitHorizontal, GitMerge, Plus, RefreshCw, Tag } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { currentLang, useT } from "@/i18n";
import { api } from "@/lib/api";
import { commitGraph } from "@/lib/commitGraph";
import type { GitCheckout, GitHistory } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useVisible } from "@/lib/visibility";
import { useVirtualRange } from "@/lib/virtual";
import { useStore } from "@/state/store";
import { CommitGraphCell, graphWidth } from "./CommitGraphCell";
import { CopyButton } from "./MessageActions";

const BUTTON = "flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-input px-2.5 text-xs hover:bg-accent disabled:opacity-40";
const branchKey = (b: GitHistory["branches"][number]) => `${b.remote ? "remote" : "local"}:${b.name}`;
type Ref = { name: string; kind: "branch" | "remote" | "tag" };
const REF_ICON = { branch: GitBranch, remote: CloudDownload, tag: Tag };

function CommitRefs({ labels }: { labels: Ref[] }) {
  if (!labels.length) return null;
  return (
    <span className="mt-0.5 flex min-w-0 items-center gap-1">
      {labels.slice(0, 3).map(({ name, kind }) => {
        const Icon = REF_ICON[kind];
        return (
          <span
            key={`${kind}:${name}`}
            title={name}
            className="flex min-w-0 items-center gap-1 rounded-sm border border-input px-1 font-mono text-xs text-muted-foreground"
          >
            <Icon className="size-3 shrink-0" aria-hidden />
            <span className="truncate">{name}</span>
          </span>
        );
      })}
      {labels.length > 3 && <span className="shrink-0 font-mono text-xs text-muted-foreground tabular">+{labels.length - 3}</span>}
    </span>
  );
}

export function GitHistoryView({
  id,
  workspace,
  sessionBranch,
  busy,
  hasRemote,
  onChanged,
}: {
  id: string;
  workspace: string | null;
  sessionBranch: string | null;
  busy: boolean;
  hasRemote: boolean;
  onChanged: () => void;
}) {
  const t = useT();
  const version = useStore((s) => s.diffVersion);
  const [history, setHistory] = useState<GitHistory | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [runVersion, setRunVersion] = useState(0);
  const [pending, setPending] = useState(false);
  const [selectedBranch, setSelectedBranch] = useState<string>();
  const [selectedCommit, setSelectedCommit] = useState<string>();
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState("");

  // Read only while it can be seen (not behind another tab or in a hidden window); shown again, it reads afresh
  const visible = useVisible();
  useEffect(() => {
    if (!visible) return;
    let live = true;
    const load = () =>
      api.gitHistory(id).then(
        (next) => {
          if (!live) return;
          setHistory(next);
          setLoadError(null);
        },
        (cause: unknown) => {
          if (live) setLoadError(String(cause));
        },
      );
    void load();
    const onFocus = () => setRunVersion((n) => n + 1);
    window.addEventListener("focus", onFocus);
    return () => {
      live = false;
      window.removeEventListener("focus", onFocus);
    };
  }, [id, version, runVersion, busy, visible]);

  const refs = useMemo(() => {
    const byCommit = new Map<string, Ref[]>();
    const add = (sha: string, ref: Ref) => {
      const labels = byCommit.get(sha);
      if (labels) labels.push(ref);
      else byCommit.set(sha, [ref]);
    };
    for (const branch of history?.branches ?? []) {
      add(branch.sha, { kind: branch.remote ? "remote" : "branch", name: branch.name });
    }
    for (const tag of history?.tags ?? []) add(tag.sha, { kind: "tag", name: tag.name });
    for (const labels of byCommit.values()) labels.sort((a, b) => Number(a.kind === "remote") - Number(b.kind === "remote"));
    return byCommit;
  }, [history]);
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const lanes = useMemo(() => commitGraph(history?.commits ?? [], history?.head ?? null), [history]);
  const width = graphWidth(lanes.width);
  const commits = history?.commits;
  const commitHeights = useMemo(
    () => (commits && commits.length > 40 ? commits.map((c) => ((refs.get(c.sha)?.length ?? 0) > 0 ? 64 : 48)) : undefined),
    [commits, refs],
  );
  const { start, end, topSpacer, bottomSpacer } = useVirtualRange({
    scrollEl,
    count: commits?.length ?? 0,
    itemHeight: 48,
    itemHeights: commitHeights,
    overscan: 12,
    threshold: 40,
  });
  const language = currentLang();
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(language, { dateStyle: "medium" }), [language]);
  const fullDateFormat = useMemo(() => new Intl.DateTimeFormat(language, { dateStyle: "full", timeStyle: "short" }), [language]);

  const run = async (task: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    setActionError(null);
    try {
      await task();
      onChanged();
    } catch (e) {
      setActionError(String(e));
    } finally {
      setPending(false);
    }
  };
  const checkout = (target: GitCheckout) =>
    run(async () => {
      await api.gitCheckout(id, target);
      setSelectedBranch(undefined);
      setSelectedCommit(undefined);
      setCreating(false);
      setName("");
    });

  const branches = history?.branches ?? [];
  const joined = branches.find((b) => !b.remote && b.name === history?.branch);
  const branch = branches.find((b) => branchKey(b) === selectedBranch) ?? joined;
  const activeBranch = branch && !branch.remote && branch.name === history?.branch;
  const selected = history?.commits.find((commit) => commit.sha === selectedCommit);
  const blocked = busy || pending;
  const head = history?.branch ?? (history?.head ? `${t("pane.gitDetached")} ${history.head.slice(0, 7)}` : t("diff.gitNoHistory"));

  return (
    <div className="flex min-h-0 min-w-0 grow flex-col">
      <div className="flex shrink-0 flex-col gap-2 border-b p-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="flex min-w-0 grow items-center gap-1.5 text-xs">
            <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate font-mono" title={workspace ? `${head}\n${workspace}` : head}>
              {head}
            </span>
          </span>
          <button
            type="button"
            aria-label={t("diff.gitRefreshHistory")}
            title={t("diff.gitRefreshHistory")}
            className={BUTTON}
            onClick={() => setRunVersion((n) => n + 1)}
          >
            <RefreshCw className="size-3.5" aria-hidden />
          </button>
          {hasRemote && (
            <button type="button" className={BUTTON} title={t("pane.gitFetchHint")} disabled={pending} onClick={() => void run(() => api.gitFetch(id))}>
              {t("pane.gitFetch")}
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1.5" title={busy ? t("diff.busyDuringTurn") : undefined}>
          {branches.length > 0 && (
            <>
              <Select value={branch ? branchKey(branch) : ""} onValueChange={setSelectedBranch} disabled={blocked}>
                <SelectTrigger aria-label={t("diff.gitChooseBranch")} size="sm" className="min-w-0 max-w-full grow font-mono text-xs">
                  <SelectValue placeholder={t("diff.gitChooseBranch")} />
                </SelectTrigger>
                <SelectContent position="popper" align="start" className="max-w-[min(30rem,90vw)]">
                  {[false, true].map((remote) => {
                    const options = branches.filter((b) => b.remote === remote);
                    return options.length > 0 ? (
                      <SelectGroup key={String(remote)}>
                        <SelectLabel>{t(remote ? "diff.gitRemoteBranches" : "diff.gitLocalBranches")}</SelectLabel>
                        {options.map((option) => (
                          <SelectItem key={branchKey(option)} value={branchKey(option)} className="font-mono text-xs" title={option.name}>
                            <span className="min-w-0 truncate">{option.name}</span>
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ) : null;
                  })}
                </SelectContent>
              </Select>
              <button
                type="button"
                className={BUTTON}
                disabled={blocked || !branch || activeBranch}
                onClick={() => branch && void checkout({ kind: branch.remote ? "remote" : "local", name: branch.name })}
              >
                {t("diff.gitCheckout")}
              </button>
            </>
          )}
          {history && (
            <button type="button" className={BUTTON} disabled={blocked || creating} onClick={() => setCreating(true)}>
              <Plus className="size-3.5" aria-hidden />
              {t("diff.gitNewBranch")}
            </button>
          )}
        </div>
        {creating && (
          <form
            className="flex flex-wrap items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              if (!blocked && name.trim()) void checkout({ kind: "new_branch", name: name.trim() });
            }}
          >
            <Input
              autoFocus
              aria-label={t("diff.gitBranchName")}
              placeholder={t("diff.gitBranchName")}
              value={name}
              disabled={blocked}
              onChange={(e) => setName(e.target.value)}
              className="h-8 min-w-0 grow basis-28 font-mono text-xs"
            />
            <button type="submit" className={BUTTON} disabled={blocked || !name.trim()}>
              {t("diff.gitCreateAndCheckout")}
            </button>
            <button type="button" className={BUTTON} disabled={pending} onClick={() => setCreating(false)}>
              {t("common.cancel")}
            </button>
          </form>
        )}
        {selected && (
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className={BUTTON}
              disabled={blocked || (!history?.branch && selected.sha === history?.head)}
              onClick={() => void checkout({ kind: "commit", sha: selected.sha })}
            >
              <GitCommitHorizontal className="size-3.5" aria-hidden />
              {t("diff.gitCheckoutCommit", { hash: selected.short_sha })}
            </button>
            <CopyButton key={selected.sha} text={selected.sha} label={t("diff.gitCopyCommit")} />
          </div>
        )}
        {busy && <p className="text-xs text-muted-foreground">{t("diff.busyDuringTurn")}</p>}
        {history && sessionBranch && history.branch !== sessionBranch && <p className="text-xs text-muted-foreground">{t("diff.branchChanged")}</p>}
        {actionError && (
          <p role="alert" className="text-xs wrap-break-word whitespace-pre-wrap text-error">
            {actionError}
          </p>
        )}
        {loadError && (
          <p role="alert" className="text-xs wrap-break-word whitespace-pre-wrap text-error">
            {loadError}
          </p>
        )}
      </div>
      <div ref={setScrollEl} aria-label={t("diff.gitHistory")} className="@container min-h-0 grow overflow-auto p-2">
        {!history && !loadError && <p className="px-2 py-1 text-xs text-muted-foreground">{t("diff.loading")}</p>}
        {history && history.commits.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("diff.gitNoHistory")}</p>}
        {topSpacer > 0 && <div aria-hidden style={{ height: topSpacer }} />}
        {(commits ? (start === 0 && end === commits.length ? commits : commits.slice(start, end)) : []).map((commit, offset) => {
          const i = start + offset;
          const labels = refs.get(commit.sha) ?? [];
          const current = commit.sha === history?.head;
          const merge = commit.parents.length > 1;
          const date = new Date(commit.time * 1000);
          const fullDate = Number.isFinite(date.getTime()) && commit.time > 0 ? fullDateFormat.format(date) : "";
          const decoration = [...(current ? ["HEAD"] : []), ...labels.map(({ name }) => name)].join(", ");
          return (
            <button
              key={commit.sha}
              type="button"
              aria-current={current || undefined}
              aria-pressed={selectedCommit === commit.sha}
              title={[commit.subject, commit.sha, commit.author, fullDate, decoration].filter(Boolean).join("\n")}
              className={cn("flex w-full items-center rounded-md pr-2 text-left hover:bg-accent", selectedCommit === commit.sha && "bg-muted")}
              style={{ minWidth: width + 160 }}
              onClick={() => setSelectedCommit((prev) => (prev === commit.sha ? undefined : commit.sha))}
            >
              <CommitGraphCell row={lanes.rows[i]} width={width} height={labels.length ? 64 : 48} head={current} merge={merge} />
              <span className="flex min-w-0 grow flex-col gap-0.5 pl-1.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  {merge && (
                    <span title={t("diff.gitMergeCommit")} className="shrink-0 text-muted-foreground">
                      <GitMerge className="size-3.5" aria-hidden />
                      <span className="sr-only">{t("diff.gitMergeCommit")}</span>
                    </span>
                  )}
                  <span className="min-w-0 grow truncate font-medium">{commit.subject}</span>
                  {current && <span className="shrink-0 rounded-sm border border-working/30 px-1 font-mono text-xs text-working">HEAD</span>}
                </span>
                <span className="flex min-w-0 items-center gap-2 overflow-hidden text-xs text-muted-foreground">
                  <span className="shrink-0 font-mono tabular">{commit.short_sha}</span>
                  {fullDate && (
                    <time dateTime={date.toISOString()} title={fullDate} className="shrink-0 tabular">
                      {dateFormat.format(date)}
                    </time>
                  )}
                  {commit.author && <span className="min-w-0 truncate">{commit.author}</span>}
                </span>
                <CommitRefs labels={labels} />
              </span>
            </button>
          );
        })}
        {bottomSpacer > 0 && <div aria-hidden style={{ height: bottomSpacer }} />}
        {history?.truncated && <p className="px-2 py-1 text-xs text-muted-foreground">{t("diff.gitHistoryLimited")}</p>}
      </div>
    </div>
  );
}
