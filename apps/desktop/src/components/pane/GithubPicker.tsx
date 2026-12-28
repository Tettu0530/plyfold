// Start from a GitHub link: a repository, a branch, a pull request or an issue. Part of the folder picker in a new session
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { CircleAlert, CircleDot, FolderOpen, GitBranch, GitPullRequest } from "lucide-react";
import { useEffect, useRef } from "react";

import { useT } from "@/i18n";
import { inTauri } from "@/lib/api";
import type { GithubLink } from "@/lib/types";
import { acceptSetup, cancelGithubClone, dismissSetup, readGithubLink, useGithubStart, useGithubStarts } from "@/state/githubStart";
import { useStore } from "@/state/store";
import { Spinner } from "../icons";

/** Wait this long after the last key before reading the link */
const READ_DELAY_MS = 250;
const PRIMARY = "h-7 rounded-md bg-primary px-3 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40";
const SECONDARY = "h-7 rounded-md border border-input px-3 text-xs hover:bg-accent";

function TargetRow({ target, title }: { target: GithubLink["target"]; title: string | undefined }) {
  if (target.kind === "repo") return null;
  const Icon = target.kind === "branch" ? GitBranch : target.kind === "pull" ? GitPullRequest : CircleDot;
  return (
    <p className="m-0 flex min-w-0 items-center gap-1.5">
      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
      <span className="shrink-0 font-mono tabular">{target.kind === "branch" ? target.path : `#${target.number}`}</span>
      {title && <span className="min-w-0 truncate text-muted-foreground">{title}</span>}
    </p>
  );
}

/** What the link in the folder picker points at, where its clone goes, and the button that starts it */
export function GithubDetails({ id, onStart }: { id: string; onStart: () => void }) {
  const t = useT();
  const { text, link, item, itemError, reading, busy, progress, error } = useGithubStart(id);
  const cloneDir = useStore((s) => s.settings.clone_dir ?? "");
  // Read again when the folder for clones changes: it says where this one goes
  const openedWith = useRef(cloneDir);
  useEffect(() => {
    // Opened again after it failed: why it did stays until the link or the folder changes
    if (cloneDir === openedWith.current && useGithubStarts.getState()[id]?.error) return;
    const timer = setTimeout(() => void readGithubLink(id), READ_DELAY_MS);
    return () => clearTimeout(timer);
  }, [id, text, cloneDir]);

  const changeFolder = async () => {
    const picked = await openDialog({ directory: true, multiple: false, title: t("settings.cloneDir") }).catch(() => null);
    if (typeof picked !== "string" || !picked) return;
    const store = useStore.getState();
    await store.saveSettings({ ...store.settings, clone_dir: picked });
  };
  const stage =
    progress &&
    t(progress.stage === "receiving" ? "draft.githubReceiving" : progress.stage === "resolving" ? "draft.githubResolving" : "draft.githubCheckingOut");

  return (
    <div className="flex flex-col gap-2 p-1 text-xs">
      {!link && !error && <p className="m-0 text-muted-foreground">{t("draft.sourceLoading")}</p>}
      {link && (
        <>
          <TargetRow target={link.target} title={item?.title} />
          {itemError && <p className="m-0 whitespace-pre-wrap text-muted-foreground">{t("draft.githubItemError", { error: itemError })}</p>}
          <div className="flex min-w-0 items-center gap-1.5">
            <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 grow truncate font-mono text-muted-foreground" title={link.existing ?? link.dest}>
              {link.existing ?? link.dest_label}
            </span>
            {link.existing ? (
              <span className="shrink-0 text-muted-foreground">{t("draft.githubHere")}</span>
            ) : (
              !busy &&
              inTauri && (
                <button
                  type="button"
                  onClick={() => void changeFolder()}
                  className="shrink-0 rounded-md px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                >
                  {t("draft.githubChangeFolder")}
                </button>
              )
            )}
          </div>
        </>
      )}
      {busy && (
        <p role="status" className="m-0 flex items-center gap-1.5 text-muted-foreground">
          <Spinner className="size-3" />
          {busy === "cloning" ? (stage ?? t("draft.githubCloning")) : t("draft.githubPreparing")}
          {progress && <span className="font-mono tabular">{progress.percent}%</span>}
        </p>
      )}
      {error && <p className="m-0 whitespace-pre-wrap text-error">{error}</p>}
      {(link || busy) && (
        <div className="flex justify-end gap-2">
          {busy === "cloning" ? (
            <button type="button" onClick={() => cancelGithubClone(id)} className={SECONDARY}>
              {t("draft.githubCancel")}
            </button>
          ) : (
            <button type="button" onClick={onStart} disabled={!!busy || reading} className={PRIMARY}>
              {link?.existing ? t("draft.githubUse") : t("draft.githubClone")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** On the folder picker's button, in place of the folder: a clone that is running, or one that failed */
export function GithubTriggerState({ id }: { id: string }) {
  const t = useT();
  const { busy, progress, error } = useGithubStart(id);
  if (!busy && !error) return null;
  return (
    <>
      {busy ? <Spinner className="size-3" /> : <CircleAlert className="size-3 text-error" aria-hidden />}
      <span>{t(busy === "cloning" ? "draft.githubCloning" : busy ? "draft.githubPreparing" : "draft.githubFailed")}</span>
      {progress?.stage === "receiving" && <span className="font-mono tabular">{progress.percent}%</span>}
    </>
  );
}

/** After a clone: offer to keep the command that installs its dependencies as the repository's setup */
export function GithubSetupRow({ id, repo }: { id: string; repo: string }) {
  const t = useT();
  const { suggest, error } = useGithubStart(id);
  if (!suggest || suggest.repo !== repo) return null;
  return (
    <div role="group" aria-label={t("draft.githubSetup")} className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1.5 py-1 text-xs">
      <span className="text-muted-foreground">{t("draft.githubSetup")}</span>
      <code className="font-mono select-text">{suggest.command}</code>
      <span className="ml-auto flex shrink-0 gap-1">
        <button type="button" onClick={() => dismissSetup(id)} className="h-6 rounded-md px-2 text-muted-foreground hover:bg-accent hover:text-foreground">
          {t("draft.githubSetupSkip")}
        </button>
        <button type="button" onClick={() => void acceptSetup(id)} className="h-6 rounded-md border border-input px-2 hover:bg-accent">
          {t("draft.githubSetupAdd")}
        </button>
      </span>
      {error && <p className="m-0 w-full whitespace-pre-wrap text-error">{error}</p>}
    </div>
  );
}
