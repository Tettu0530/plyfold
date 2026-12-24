import { ArrowUp, ChevronRight, Folder, ImagePlus } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { AgentLogo, builtInAgentName, Spinner } from "@/components/agentLogo";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import { draftKey } from "./Composer";
import { MAX_PHOTOS, PhotoInput, PhotoRow, usePhotos } from "./photos";
import { send, unsent, type Choices, type Failure } from "./send";
import { Empty, IconButton, Sheet, SheetRow, TopBar } from "./ui";

const DRAFT = draftKey("new");
/** What the last session was started with */
const LAST = "plyfold.newSession";

function last(): { folder?: string; profile?: string; worktree?: boolean } {
  try {
    return (JSON.parse(localStorage.getItem(LAST) ?? "{}") ?? {}) as ReturnType<typeof last>;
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
  useEffect(() => {
    let gone = false;
    fetch("/api/new", { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<Choices>) : Promise.reject(new Error(String(r.status)))))
      .then((c) => !gone && setChoices(c))
      .catch(() => !gone && setFailed(true));
    return () => {
      gone = true;
    };
  }, []);
  return (
    <>
      <TopBar title={t("remote.newSession")} parent={{ page: "home" }} />
      {choices?.folders.length ? (
        <Form choices={choices} onStarted={onStarted} />
      ) : (
        <Empty text={t(failed ? "remote.offline" : choices ? "remote.noFolders" : "remote.loading")} />
      )}
    </>
  );
}

const profileName = (p: Choices["profiles"][number]) => (p.name === p.agent ? (builtInAgentName(p.agent) ?? p.label) : p.label);

function Form({ choices, onStarted }: { choices: Choices; onStarted: OnStarted }) {
  const t = useT();
  const { folders, profiles } = choices;
  const [folderId, setFolder] = useState(() => folders.find((f) => f.id === last().folder)?.id ?? folders[0].id);
  const [profileId, setProfile] = useState(
    () => (profiles.find((p) => p.name === choices.profile) ?? profiles.find((p) => p.name === last().profile) ?? profiles[0])?.name ?? "",
  );
  const [worktree, setWorktree] = useState(() => last().worktree ?? true);
  const [text, setText] = useState(() => localStorage.getItem(DRAFT) ?? "");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [sheet, setSheet] = useState<"folder" | "profile" | null>(null);
  // Stays the same while the same session is tried again, so the computer starts it once
  const id = useRef<string | null>(null);
  const files = useRef<HTMLInputElement>(null);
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
    localStorage.setItem(LAST, JSON.stringify({ folder: folder.id, profile: profileId, worktree }));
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
      <div className="flex min-h-0 grow flex-col gap-4 overflow-y-auto overscroll-contain px-4 py-4">
        <div className="flex shrink-0 flex-col rounded-xl border border-input bg-card focus-within:border-ring">
          <textarea
            rows={5}
            value={text}
            readOnly={busy}
            aria-label={t("remote.message")}
            placeholder={t("remote.message")}
            onChange={(e) => {
              changed();
              setText(e.target.value);
              localStorage.setItem(DRAFT, e.target.value);
            }}
            className="w-full resize-none bg-transparent px-3.5 pt-3 leading-normal outline-none"
          />
          <div className="px-3 pt-2 empty:hidden">
            <PhotoRow photos={photos} disabled={busy} />
          </div>
          <IconButton
            Icon={ImagePlus}
            label={t("remote.addPhoto")}
            disabled={busy || photos.reading || photos.photos.length >= MAX_PHOTOS}
            onClick={() => files.current?.click()}
            className="m-1 text-muted-foreground"
          />
        </div>
        <PhotoInput ref={files} photos={photos} />
        <div className="shrink-0 divide-y rounded-lg border">
          <Pick label={t("remote.folder")} disabled={busy} onClick={() => setSheet("folder")}>
            {folder.name}
          </Pick>
          <Pick label={t("remote.profile")} disabled={busy} onClick={() => setSheet("profile")}>
            {profile && <AgentLogo agent={profile.agent} className="size-4" />}
            <span className="truncate">{profile && profileName(profile)}</span>
          </Pick>
          {folder.git && (
            <label className="flex min-h-12 items-center justify-between gap-4 px-3.5">
              {t("remote.worktree")}
              <Switch checked={worktree} disabled={busy} onCheckedChange={(on) => (changed(), setWorktree(on))} />
            </label>
          )}
        </div>
        {!folder.git && <p className="shrink-0 text-xs leading-relaxed text-muted-foreground">{t("remote.noWorktree")}</p>}
        {failure && (
          <p role="alert" className="shrink-0 text-xs break-words text-error">
            {t(`remote.${failure.reason}`, { error: failure.message })}
          </p>
        )}
      </div>
      <div className="shrink-0 border-t px-4 pt-3 pb-[calc(var(--home)+0.75rem)]">
        <Button type="submit" className="h-12 w-full" disabled={busy || photos.reading || !profile || (!text.trim() && !photos.photos.length)}>
          {busy ? <Spinner aria-hidden /> : <ArrowUp aria-hidden />}
          {t(busy ? "remote.starting" : "remote.start")}
        </Button>
      </div>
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
            label={profileName(p)}
            on={p.name === profileId}
            onClick={() => (changed(), setProfile(p.name), setSheet(null))}
          />
        ))}
      </Sheet>
    </form>
  );
}

function Pick({ label, disabled, onClick, children }: { label: string; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" disabled={disabled} onClick={onClick} className="flex min-h-12 w-full items-center gap-4 px-3.5 text-left active:bg-accent">
      <span className="shrink-0">{label}</span>
      <span className="flex min-w-0 grow items-center justify-end gap-2 text-muted-foreground">{children}</span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
    </button>
  );
}
