// Opening a PR for a comparison candidate: the same push and PR creation as the Git pane, with a title and body
// drafted from the comparison. gh being missing or signed out is found before anything is pushed
import { ExternalLink, GitPullRequest, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";

import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { GH_INSTALL } from "@/lib/platform";
import type { GhStatus, PullRequest, SessionRecord } from "@/lib/types";
import { knownPr, notePullRequest, requestGitStatus, retryPullRequest, useGitStatus } from "@/state/gitStatus";
import { usePluginsVersion } from "@/state/plugins";
import { useStore } from "@/state/store";
import { Spinner } from "../icons";
import { CompareAction as Action } from "./CompareAction";
import { PrRow } from "./GitMenu";

/**
 * The candidate's PR, as the sidebar's Git state last saw it or as just created: null for none, undefined while that is
 * not known. Asks for the state to be read while the comparison is on screen
 */
export function useCandidatePr(r: SessionRecord, active: boolean, created: PullRequest | null) {
  const version = useStore((s) => s.diffVersion);
  const entry = useGitStatus((s) => s[r.id]);
  useEffect(() => {
    if (active && r.worktree_path) requestGitStatus(r.id, version);
  }, [active, r.id, r.worktree_path, version]);
  return { ...(created ? { pr: created } : knownPr(entry, r.branch)), retry: () => retryPullRequest(r.id, version) };
}

/** The PR's state, as the Git pane shows it; or only its link when the lookup after creating it found nothing yet */
export function CandidatePrState({ pr, url, title }: { pr?: PullRequest; url: string | null; title: string }) {
  const t = useT();
  if (pr) return <PrRow pr={pr} title={title} />;
  if (!url) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <span className="min-w-0 truncate text-muted-foreground" title={url}>
        {t("diff.prCreated", { url })}
      </span>
      <Action icon={<ExternalLink className="size-3.5" aria-hidden />} onClick={() => void api.openUrl(url)}>
        {t("pane.gitOpenPr")}
      </Action>
    </div>
  );
}

/** The command that fixes what keeps gh from opening a PR, shown for the user to run */
function nextStep(status: GhStatus): string | null {
  if (status.state === "missing") return GH_INSTALL;
  if (status.state === "signed_out") return `gh auth login --hostname ${status.host}`;
  if (status.state === "no_remote") return "git remote add origin <url>";
  return null;
}

/**
 * Check that gh can open a PR, then the drafted title and body to edit, then push and create. Uncommitted changes
 * are committed first (as merging does)
 */
/** The plugins that may set the title and body of this repository's pull requests: what they give wins over the form */
function usePrPlugins(repo: string | null): string[] {
  const version = usePluginsVersion((s) => s.n);
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    api.listPlugins(repo ? [repo] : []).then(
      (all) =>
        live && setNames(all.filter((p) => p.hooks_enabled && p.state.kind === "loaded" && p.hooks.some((h) => h.on === "pr_create")).map((p) => p.name)),
      () => live && setNames([]),
    );
    return () => {
      live = false;
    };
  }, [repo, version]);
  return names;
}

export function CandidatePrForm({
  r,
  base,
  draft,
  blocked,
  onCancel,
  onCreated,
}: {
  r: SessionRecord;
  /** The start branch the PR goes into, once known */
  base: string | null;
  draft: () => Promise<{ title: string; body: string }>;
  blocked: boolean;
  onCancel: () => void;
  onCreated: (url: string, pr: PullRequest | null) => void;
}) {
  const t = useT();
  const [gh, setGh] = useState<GhStatus | "checking" | { failed: string }>("checking");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const deciding = usePrPlugins(r.repo_path);

  useEffect(() => {
    let alive = true;
    void (async () => {
      setGh("checking");
      try {
        const [status, text] = await Promise.all([api.ghStatus(r.id), draft()]);
        if (!alive) return;
        setTitle((old) => old || text.title);
        setBody((old) => old || text.body);
        setGh(status);
      } catch (problem) {
        if (alive) setGh({ failed: String(problem) });
      }
    })();
    return () => {
      alive = false;
    };
    // The draft is read once per check; a new function from each render does not start another
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [r.id, attempt]);

  const create = async () => {
    if (creating || blocked || !title.trim()) return;
    setCreating(true);
    setError(null);
    try {
      const wt = await api.worktreeStatus(r.id);
      if (wt.dirty) await api.commitSession(r.id, title.trim());
      const url = await api.createPr(r.id, { title: title.trim(), body });
      const { bumpDiff, diffVersion } = useStore.getState();
      const pr = await api.pullRequest(r.id).catch(() => null);
      if (pr && r.branch) notePullRequest(r.id, r.branch, pr, diffVersion);
      bumpDiff();
      onCreated(url, pr);
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : String(problem));
      useStore.getState().bumpDiff();
    } finally {
      setCreating(false);
    }
  };

  const status = typeof gh === "object" && "state" in gh ? gh : null;
  const ready = status?.state === "ready";
  const problem =
    typeof gh === "object" && "failed" in gh
      ? gh.failed
      : status?.state === "missing"
        ? t("compare.prGhMissing")
        : status?.state === "no_remote"
          ? t("compare.prNoRemote")
          : status?.state === "signed_out"
            ? t("compare.prGhSignedOut", { host: status.host })
            : null;
  const command = status ? nextStep(status) : null;

  return (
    <form
      aria-label={t("pane.gitCreatePr")}
      className="flex basis-full flex-col gap-2 border-t pt-2"
      onSubmit={(event) => {
        event.preventDefault();
        void create();
      }}
    >
      {gh === "checking" && (
        <p role="status" className="m-0 flex items-center gap-2 text-xs text-muted-foreground">
          <Spinner className="size-3.5" />
          {t("compare.prCheckingGh")}
        </p>
      )}
      {problem && (
        <div className="flex flex-col gap-2 text-xs">
          <p role="alert" className="m-0 whitespace-pre-wrap text-error">
            {problem}
          </p>
          {command && <code className="w-fit rounded-md bg-muted px-2 py-1 font-mono select-text">{command}</code>}
          <div className="flex flex-wrap items-center gap-2">
            <Action icon={<RefreshCw className="size-3.5" aria-hidden />} onClick={() => setAttempt((n) => n + 1)}>
              {t("compare.prCheckAgain")}
            </Action>
            <Action onClick={onCancel}>{t("sessionMenu.cancel")}</Action>
          </div>
        </div>
      )}
      {ready && (
        <fieldset disabled={creating} className="m-0 flex min-w-0 flex-col gap-2 p-0">
          <label className="flex flex-col gap-1 text-xs">
            {t("compare.prTitle")}
            <Input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={256} className="h-8 text-xs md:text-xs" />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            {t("compare.prBody")}
            <Textarea
              value={body}
              onChange={(event) => setBody(event.target.value)}
              rows={8}
              className="max-h-80 font-mono text-xs md:text-xs"
              onKeyDown={(event) => {
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void create();
                }
              }}
            />
          </label>
          {deciding.length > 0 && <p className="m-0 text-xs text-muted-foreground">{t("compare.prPluginDecides", { names: deciding.join(", ") })}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <span className="grow text-xs text-muted-foreground">
              {base ? t("compare.prConfirm", { branch: r.branch ?? "", base }) : t("compare.prConfirmNoBase", { branch: r.branch ?? "" })}
            </span>
            <button
              type="submit"
              disabled={blocked || !title.trim()}
              className="flex h-7 items-center gap-1.5 rounded-lg bg-primary px-2 text-xs text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-40"
            >
              {creating ? <Spinner className="size-3.5" /> : <GitPullRequest className="size-3.5" aria-hidden />}
              {t("pane.gitPushAndCreatePr")}
            </button>
            <Action onClick={onCancel}>{t("sessionMenu.cancel")}</Action>
          </div>
          {error && (
            <p role="alert" className="m-0 text-xs whitespace-pre-wrap text-error">
              {error}
            </p>
          )}
        </fieldset>
      )}
    </form>
  );
}
