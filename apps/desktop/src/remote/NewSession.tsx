import { ArrowUp, ChevronDown, LoaderCircle } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useT } from "@/i18n";
import { draftKey } from "./Composer";
import { AddPhoto, PhotoRow, usePhotos } from "./photos";
import { Empty } from "./RemoteApp";
import { send, unsent, type Choices, type Failure } from "./send";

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

export function NewSession({ onStarted }: { onStarted: (session: string) => void }) {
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
  if (failed) return <Empty text={t("remote.offline")} />;
  if (!choices) return <Empty text={t("remote.connecting")} />;
  if (!choices.folders.length) return <Empty text={t("remote.noFolders")} />;
  return <Form choices={choices} onStarted={onStarted} />;
}

function Form({ choices, onStarted }: { choices: Choices; onStarted: (session: string) => void }) {
  const t = useT();
  const { folders, profiles } = choices;
  const [folder, setFolder] = useState(() => folders.find((f) => f.id === last().folder)?.id ?? folders[0].id);
  const [profile, setProfile] = useState(
    () => (profiles.find((p) => p.name === choices.profile) ?? profiles.find((p) => p.name === last().profile) ?? profiles[0])?.name ?? "",
  );
  const [worktree, setWorktree] = useState(() => last().worktree ?? true);
  const [text, setText] = useState(() => localStorage.getItem(DRAFT) ?? "");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  // Stays the same while the same session is tried again, so the computer starts it once
  const id = useRef<string | null>(null);
  const changed = () => (id.current = null);
  const photos = usePhotos(changed);
  const git = folders.find((f) => f.id === folder)?.git ?? false;

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    id.current ??= crypto.randomUUID();
    const answer = await send.start({ id: id.current, folder, profile, worktree: worktree && git, text, images: photos.images });
    setBusy(false);
    if ("reason" in answer) return setFailure(answer);
    localStorage.setItem(LAST, JSON.stringify({ folder, profile, worktree }));
    // The session is there but the message did not go: it waits in that session's box
    if (answer.unsent) {
      localStorage.setItem(draftKey(answer.session), text);
      unsent.set(answer.session, { photos: photos.photos, failure: { reason: "failed", message: answer.unsent } });
    }
    localStorage.removeItem(DRAFT);
    onStarted(answer.session);
  };

  return (
    <form
      className="flex min-h-0 grow flex-col gap-5 overflow-y-auto overscroll-contain px-4 pt-4 pb-[calc(var(--home)+1rem)]"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Pick label={t("remote.folder")} value={folder} disabled={busy} onChange={(v) => (changed(), setFolder(v))}>
        {folders.map((f) => (
          <option key={f.id} value={f.id}>
            {f.name}
          </option>
        ))}
      </Pick>
      <Pick label={t("remote.profile")} value={profile} disabled={busy} onChange={(v) => (changed(), setProfile(v))}>
        {profiles.map((p) => (
          <option key={p.name} value={p.name}>
            {p.label}
          </option>
        ))}
      </Pick>
      {git ? (
        <label className="flex min-h-11 items-center justify-between gap-4">
          {t("remote.worktree")}
          <Switch checked={worktree} disabled={busy} onCheckedChange={(on) => (changed(), setWorktree(on))} />
        </label>
      ) : (
        <p className="text-xs leading-relaxed text-muted-foreground">{t("remote.noWorktree")}</p>
      )}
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
        className="min-h-32 shrink-0 resize-none rounded-md border border-input bg-transparent px-3 py-2.5 leading-normal"
      />
      <PhotoRow photos={photos} disabled={busy} />
      {failure && (
        <p role="alert" className="text-xs break-words text-error">
          {t(`remote.${failure.reason}`, { error: failure.message })}
        </p>
      )}
      <div className="flex items-center justify-between">
        <AddPhoto photos={photos} disabled={busy} />
        <Button type="submit" className="h-11" disabled={busy || photos.reading || !profile || (!text.trim() && !photos.photos.length)}>
          {busy ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <ArrowUp aria-hidden />}
          {t(busy ? "remote.starting" : "remote.start")}
        </Button>
      </div>
    </form>
  );
}

/** The phone's own picker */
function Pick(props: { label: string; value: string; disabled: boolean; onChange: (value: string) => void; children: React.ReactNode }) {
  return (
    <label className="flex flex-col gap-2 text-xs text-muted-foreground">
      {props.label}
      <span className="relative flex items-center text-foreground">
        <select
          value={props.value}
          disabled={props.disabled}
          onChange={(e) => props.onChange(e.target.value)}
          className="h-11 w-full appearance-none truncate rounded-md border border-input bg-transparent pr-10 pl-3"
        >
          {props.children}
        </select>
        <ChevronDown className="pointer-events-none absolute right-3 size-4 text-muted-foreground" aria-hidden />
      </span>
    </label>
  );
}
