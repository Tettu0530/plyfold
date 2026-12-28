import { ArrowUp, ChevronsUpDown, Folder, FolderOpen, GitBranch, ImagePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { AgentLogo, Spinner } from "@/components/agentLogo";
import { COMPOSER_PRIMARY_BUTTON } from "@/components/pane/chip";
import { COMPOSER_FRAME } from "@/components/pane/composerParts";
import { useT } from "@/i18n";
import { cn } from "@/lib/utils";
import { draftKey, MessageText } from "./Composer";
import { computerName, useComputer, useComputers, useSend } from "./computers";
import { CHIP } from "./Options";
import { MAX_PHOTOS, PhotoInput, PhotoRow, usePhotos } from "./photos";
import { choices as readChoices, unsent, type Choices, type Failure } from "./send";
import { profileName } from "./status";
import { Empty, IconButton, Sheet, SheetRow, TopBar } from "./ui";

const DRAFT = draftKey("new");
/** What the last session on a computer was started with */
const lastKey = (computer: string) => `plyfold.newSession${computer && `.${computer}`}`;

function last(computer: string): { folder?: string; profile?: string; worktree?: boolean } {
  try {
    return (JSON.parse(localStorage.getItem(lastKey(computer)) ?? "{}") ?? {}) as ReturnType<typeof last>;
  } catch {
    return {};
  }
}

/** `failure`: the session is there but its first message did not go */
type OnStarted = (session: string, failure: Failure | null) => void;

export function NewSession({ onStarted }: { onStarted: OnStarted }) {
  const [choices, setChoices] = useState<Choices | null>(null);
  const [failed, setFailed] = useState(false);
  const t = useT();
  const computer = useComputer();
  const computers = useComputers();
  const one = computers.length > 1 && computers.find((c) => c.id === computer);
  useEffect(() => {
    let gone = false;
    readChoices(computer)
      .then((c) => !gone && setChoices(c))
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
    };
  }, [computer]);
  return (
    <>
      <TopBar title={t("remote.newSession")} parent={{ page: "home" }}>
        {one && <span className="max-w-[50%] shrink-0 truncate pr-2 text-xs text-muted-foreground">{computerName(one)}</span>}
      </TopBar>
      {choices?.folders.length ? (
        <Form choices={choices} onStarted={onStarted} />
      ) : (
        <Empty text={t(failed ? "remote.offline" : choices ? "remote.noFolders" : "remote.loading")} />
      )}
    </>
  );
}

const nameOf = (p: Choices["profiles"][number]) => profileName({ ...p, profile: p.name });

function Form({ choices, onStarted }: { choices: Choices; onStarted: OnStarted }) {
  const t = useT();
  const computer = useComputer();
  const send = useSend();
  const { folders, profiles } = choices;
  const [folderId, setFolder] = useState(() => folders.find((f) => f.id === last(computer).folder)?.id ?? folders[0].id);
  const [profileId, setProfile] = useState(
    () => (profiles.find((p) => p.name === choices.profile) ?? profiles.find((p) => p.name === last(computer).profile) ?? profiles[0])?.name ?? "",
  );
  const [worktree, setWorktree] = useState(() => last(computer).worktree ?? true);
  const [text, setText] = useState(() => localStorage.getItem(DRAFT) ?? "");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [sheet, setSheet] = useState<"folder" | "place" | "profile" | null>(null);
  // Stays the same while the same session is tried again, so the computer starts it once
  const id = useRef<string | null>(null);
  const files = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const changed = () => (id.current = null);
  const photos = usePhotos(changed);
  const folder = folders.find((f) => f.id === folderId) ?? folders[0];
  const profile = profiles.find((p) => p.name === profileId);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    id.current ??= crypto.randomUUID();
    const answer = await send.start({
      id: id.current,
      folder: folder.id,
      profile: profileId,
      worktree: worktree && folder.git,
      text,
      images: photos.images,
    });
    setBusy(false);
    if ("reason" in answer) return setFailure(answer);
    localStorage.setItem(lastKey(computer), JSON.stringify({ folder: folder.id, profile: profileId, worktree }));
    const why: Failure | null = answer.unsent ? { reason: "failed", message: answer.unsent } : null;
    if (why) {
      // It waits in that session's box
      localStorage.setItem(draftKey(answer.session), text);
      unsent.set(answer.session, { photos: photos.photos });
    }
    localStorage.removeItem(DRAFT);
    onStarted(answer.session, why);
  };

  return (
    <form
      className="flex min-h-0 grow flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="min-h-0 grow" />
      {failure && (
        <p role="alert" className="shrink-0 px-4 pb-2 text-xs wrap-anywhere text-error">
          {t(`remote.${failure.reason}`, { error: failure.message })}
        </p>
      )}
      <div className="flex shrink-0 items-center gap-1 px-3 pb-1">
        <button type="button" aria-label={`${t("remote.folder")}: ${folder.name}`} disabled={busy} onClick={() => setSheet("folder")} className={CHIP}>
          <FolderOpen className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="truncate font-mono">{folder.name}</span>
          <ChevronsUpDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
        </button>
        {folder.git && (
          <button type="button" disabled={busy} onClick={() => setSheet("place")} className={CHIP}>
            <GitBranch className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="truncate">{t(worktree ? "draft.worktree" : "draft.inPlace")}</span>
            <ChevronsUpDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        )}
      </div>
      {!folder.git && <p className="shrink-0 px-4 pb-2 text-xs leading-relaxed text-muted-foreground">{t("remote.noWorktree")}</p>}
      <div className="shrink-0 px-3 pb-[calc(var(--home)+0.5rem)]">
        <div className={cn(COMPOSER_FRAME, "p-1.5")}>
          <div className="px-1.5 pt-1.5 pb-1 empty:hidden">
            <PhotoRow photos={photos} disabled={busy} />
          </div>
          <MessageText
            ref={box}
            value={text}
            className="min-h-20"
            readOnly={busy}
            aria-label={t("remote.message")}
            placeholder={t("draft.firstPromptPlaceholder")}
            onChange={(e) => {
              changed();
              setText(e.target.value);
              localStorage.setItem(DRAFT, e.target.value);
            }}
          />
          <div className="flex min-w-0 items-center gap-0.5">
            <IconButton
              Icon={ImagePlus}
              label={t("remote.addPhoto")}
              disabled={busy || photos.reading || photos.photos.length >= MAX_PHOTOS}
              onClick={() => files.current?.click()}
              className="size-9 rounded-md"
            />
            <span className="grow" />
            {profile && (
              <button
                type="button"
                aria-label={`${t("remote.profile")}: ${nameOf(profile)}`}
                disabled={busy}
                onClick={() => setSheet("profile")}
                className={CHIP}
              >
                <AgentLogo agent={profile.agent} className="size-3" />
                <span className="truncate font-semibold">{nameOf(profile)}</span>
                <ChevronsUpDown className="size-3 shrink-0 text-muted-foreground" aria-hidden />
              </button>
            )}
            <button
              type="submit"
              aria-label={t(busy ? "remote.starting" : "remote.start")}
              disabled={busy || photos.reading || !profile || (!text.trim() && !photos.photos.length)}
              className={cn(COMPOSER_PRIMARY_BUTTON, "size-9")}
            >
              {busy ? <Spinner className="size-4" aria-hidden /> : <ArrowUp className="size-4" aria-hidden />}
            </button>
          </div>
        </div>
      </div>
      <PhotoInput ref={files} photos={photos} />
      <Sheet title={folder.name} open={sheet === "place"} onClose={() => setSheet(null)}>
        {[true, false].map((on) => (
          <SheetRow
            key={String(on)}
            icon={
              on ? (
                <GitBranch className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              ) : (
                <Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              )
            }
            label={t(on ? "draft.worktree" : "draft.inPlace")}
            detail={t(on ? "draft.worktreeDetail" : "draft.inPlaceDetail")}
            on={worktree === on}
            onClick={() => (changed(), setWorktree(on), setSheet(null))}
          />
        ))}
      </Sheet>
      <Sheet title={t("remote.folder")} open={sheet === "folder"} onClose={() => setSheet(null)}>
        {folders.map((f) => (
          <SheetRow
            key={f.id}
            icon={<Folder className="size-4 shrink-0 text-muted-foreground" aria-hidden />}
            label={f.name}
            on={f.id === folder.id}
            onClick={() => (changed(), setFolder(f.id), setSheet(null))}
          />
        ))}
      </Sheet>
      <Sheet title={t("remote.profile")} open={sheet === "profile"} onClose={() => setSheet(null)}>
        {profiles.map((p) => (
          <SheetRow
            key={p.name}
            icon={<AgentLogo agent={p.agent} className="size-4" />}
            label={nameOf(p)}
            on={p.name === profileId}
            onClick={() => (changed(), setProfile(p.name), setSheet(null))}
          />
        ))}
      </Sheet>
    </form>
  );
}
