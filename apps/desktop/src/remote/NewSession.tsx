import { ArrowUp, Folder, FolderOpen, GitBranch, ImagePlus, MessageSquare } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { AgentLogo, Spinner } from "@/components/agentLogo";
import { COMPOSER_PRIMARY_BUTTON } from "@/components/pane/chip";
import { COMPOSER_FRAME } from "@/components/pane/composerParts";
import { useT } from "@/i18n";
import { chosenBase, filterBranches } from "@/lib/startBranchParts";
import { cn } from "@/lib/utils";
import { draftKey, MessageText, sendsIt } from "./Composer";
import { computerName, useComputer, useComputers, useSend } from "./computers";
import { tell } from "./notes";
import { MAX_PHOTOS, PhotoInput, PhotoRow, usePhotos } from "./photos";
import { choices as readChoices, readBranches, unsent, type Branches, type Choices, type Failure } from "./send";
import { profileName } from "./status";
import { Empty, Heading, IconButton, Loading, Row, Rows, Scroll, SearchField, Sheet, SheetRow, TopBar } from "./ui";

const DRAFT = draftKey("new");
/** What the last session on a computer was started with */
const lastKey = (computer: string) => `plyfold.newSession${computer && `.${computer}`}`;

function last(computer: string): { folder?: string | null; profile?: string; worktree?: boolean } {
  try {
    return (JSON.parse(localStorage.getItem(lastKey(computer)) ?? "{}") ?? {}) as ReturnType<typeof last>;
  } catch {
    return {};
  }
}

/** `failure`: the session is there but its first message did not go */
type OnStarted = (session: string, failure: Failure | null) => void;

/** `version`: the computer's. One from before 0.33 starts sessions only in a folder, and from its usual branch */
export function NewSession({ version, onStarted }: { version: string | null; onStarted: OnStarted }) {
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
  const usable = choices && choices.profiles.length > 0 && (version !== null || choices.folders.length > 0);
  return (
    <>
      <TopBar title={t("remote.newSession")} detail={one ? <span className="truncate">{computerName(one)}</span> : undefined} parent={{ page: "home" }} />
      {usable ? (
        <Form choices={choices} full={version !== null} onStarted={onStarted} />
      ) : failed || choices ? (
        <Empty text={t(failed ? "remote.offline" : choices?.profiles.length ? "remote.noFolders" : "remote.noProfiles")} />
      ) : (
        <Loading rows={3} />
      )}
    </>
  );
}

const nameOf = (p: Choices["profiles"][number]) => profileName({ ...p, profile: p.name });
const ICON = "size-[18px] shrink-0 text-muted-foreground";
/** More than fit on a phone without scrolling */
const MANY = 8;

function Form({ choices, full, onStarted }: { choices: Choices; full: boolean; onStarted: OnStarted }) {
  const t = useT();
  const computer = useComputer();
  const send = useSend();
  const { folders, profiles } = choices;
  const [folderId, setFolder] = useState<string | null>(() => {
    const before = last(computer).folder;
    if (full && (before === null || !folders.length)) return null;
    return folders.find((f) => f.id === before)?.id ?? folders[0].id;
  });
  const [profileId, setProfile] = useState(
    () => (profiles.find((p) => p.name === choices.profile) ?? profiles.find((p) => p.name === last(computer).profile) ?? profiles[0]).name,
  );
  const [worktree, setWorktree] = useState(() => last(computer).worktree ?? true);
  const [base, setBase] = useState<string | null>(null);
  const [text, setText] = useState(() => localStorage.getItem(DRAFT) ?? "");
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<"folder" | "place" | "branch" | "profile" | null>(null);
  const [query, setQuery] = useState("");
  // Stays the same while the same session is tried again, so the computer starts it once
  const id = useRef<string | null>(null);
  const files = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const changed = () => (id.current = null);
  const photos = usePhotos(changed);
  const folder = folders.find((f) => f.id === folderId) ?? null;
  const profile = profiles.find((p) => p.name === profileId)!;
  const branched = !!folder?.git && worktree;
  const branches = useBranches(full && branched ? folder.id : null);
  const from = base ?? (branches ? chosenBase(branches, null) : null);

  const open = (which: typeof sheet) => {
    setQuery("");
    setSheet(which);
  };
  const pick = (act: () => void) => () => {
    changed();
    act();
    setSheet(null);
  };
  const ready = !busy && !photos.reading && (!!text.trim() || photos.photos.length > 0);
  const submit = async () => {
    if (!ready) return;
    setBusy(true);
    id.current ??= crypto.randomUUID();
    const answer = await send.start({
      id: id.current,
      folder: folder?.id ?? null,
      profile: profileId,
      worktree: branched,
      base: branched ? base : null,
      text,
      images: photos.images,
    });
    setBusy(false);
    if ("reason" in answer) return tell(answer);
    localStorage.setItem(lastKey(computer), JSON.stringify({ folder: folder?.id ?? null, profile: profileId, worktree }));
    const why: Failure | null = answer.unsent ? { reason: "failed", message: answer.unsent } : null;
    if (why) {
      // It waits in that session's box
      localStorage.setItem(draftKey(answer.session), text);
      unsent.set(answer.session, { photos: photos.photos });
    }
    localStorage.removeItem(DRAFT);
    onStarted(answer.session, why);
  };

  const words = query.trim().toLowerCase();
  const fitting = folders.filter((f) => f.name.toLowerCase().includes(words));
  const found = branches && filterBranches(branches, query);

  return (
    <form
      className="flex min-h-0 grow flex-col"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <Scroll className="px-4 pt-5 pb-4">
        <Rows note={folder && !folder.git ? t("remote.noWorktree") : undefined}>
          <Row
            label={t("remote.folder")}
            value={<span className="truncate text-foreground">{folder?.name ?? t("remote.noFolder")}</span>}
            leads
            disabled={busy}
            onClick={() => open("folder")}
          />
          {folder?.git && (
            <Row
              label={t("remote.place")}
              value={<span className="truncate text-foreground">{t(worktree ? "draft.worktree" : "draft.inPlace")}</span>}
              leads
              disabled={busy}
              onClick={() => open("place")}
            />
          )}
          {full && branched && (
            <Row
              label={t("draft.startBranch")}
              value={
                from ? (
                  <span className="truncate font-mono text-xs text-foreground">{from}</span>
                ) : (
                  <Spinner className="size-4" aria-label={t("draft.startBranchLoading")} />
                )
              }
              leads
              disabled={busy || !branches}
              onClick={() => open("branch")}
            />
          )}
          <Row
            label={t("remote.profile")}
            value={
              <>
                <AgentLogo agent={profile.agent} />
                <span className="truncate text-foreground">{nameOf(profile)}</span>
              </>
            }
            leads
            disabled={busy}
            onClick={() => open("profile")}
          />
        </Rows>
      </Scroll>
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
            onKeyDown={(e) => {
              if (!sendsIt(e)) return;
              e.preventDefault();
              void submit();
            }}
            onChange={(e) => {
              changed();
              setText(e.target.value);
              localStorage.setItem(DRAFT, e.target.value);
            }}
          />
          <div className="flex min-w-0 items-center justify-between">
            <IconButton
              Icon={ImagePlus}
              label={t("remote.addPhoto")}
              disabled={busy || photos.reading || photos.photos.length >= MAX_PHOTOS}
              onClick={() => files.current?.click()}
              className="size-10"
            />
            <button
              type="submit"
              aria-label={t(busy ? "remote.starting" : "remote.start")}
              disabled={!ready}
              className={cn(COMPOSER_PRIMARY_BUTTON, "size-10")}
            >
              {busy ? <Spinner className="size-4" aria-hidden /> : <ArrowUp className="size-5" aria-hidden />}
            </button>
          </div>
        </div>
      </div>
      <PhotoInput ref={files} photos={photos} />
      <Sheet title={t("remote.folder")} open={sheet === "folder"} onClose={() => setSheet(null)}>
        {folders.length > MANY && (
          <div className="px-1 pb-2">
            <SearchField value={query} onChange={setQuery} label={t("remote.searchFolder")} />
          </div>
        )}
        {full && !words && (
          <SheetRow
            icon={<MessageSquare className={ICON} aria-hidden />}
            label={t("remote.noFolder")}
            detail={t("remote.noFolderHint")}
            on={!folder}
            onClick={pick(() => setFolder(null))}
          />
        )}
        {fitting.map((f) => (
          <SheetRow
            key={f.id}
            icon={f.git ? <FolderOpen className={ICON} aria-hidden /> : <Folder className={ICON} aria-hidden />}
            label={f.name}
            on={f.id === folder?.id}
            onClick={pick(() => {
              setFolder(f.id);
              setBase(null);
            })}
          />
        ))}
        {fitting.length === 0 && <p className="px-2 py-3 text-muted-foreground">{t("remote.noMatch")}</p>}
      </Sheet>
      <Sheet title={t("remote.place")} open={sheet === "place"} onClose={() => setSheet(null)}>
        {[true, false].map((on) => (
          <SheetRow
            key={String(on)}
            icon={on ? <GitBranch className={ICON} aria-hidden /> : <Folder className={ICON} aria-hidden />}
            label={t(on ? "draft.worktree" : "draft.inPlace")}
            detail={t(on ? "draft.worktreeDetail" : "draft.inPlaceDetail")}
            on={worktree === on}
            onClick={pick(() => setWorktree(on))}
          />
        ))}
      </Sheet>
      <Sheet title={t("draft.startBranch")} open={sheet === "branch"} onClose={() => setSheet(null)}>
        <div className="px-1 pb-1">
          <SearchField value={query} onChange={setQuery} label={t("draft.startBranchSearch")} />
        </div>
        {(["local", "remote"] as const).map(
          (side) =>
            !!found?.[side].length && (
              <section key={side}>
                <Heading>{t(side === "local" ? "draft.startBranchLocal" : "draft.startBranchRemote")}</Heading>
                {found[side].map((name) => (
                  <SheetRow
                    key={name}
                    label={<span className="font-mono text-xs">{name}</span>}
                    detail={name === branches?.default ? t("draft.startBranchDefault") : null}
                    on={name === from}
                    onClick={pick(() => setBase(name === branches?.default ? null : name))}
                  />
                ))}
              </section>
            ),
        )}
        {found && found.local.length + found.remote.length === 0 && <p className="px-2 py-3 text-muted-foreground">{t("draft.startBranchNone")}</p>}
      </Sheet>
      <Sheet title={t("remote.profile")} open={sheet === "profile"} onClose={() => setSheet(null)}>
        {profiles.map((p) => (
          <SheetRow
            key={p.name}
            icon={<AgentLogo agent={p.agent} className="size-[18px]" />}
            label={nameOf(p)}
            on={p.name === profileId}
            onClick={pick(() => setProfile(p.name))}
          />
        ))}
      </Sheet>
    </form>
  );
}

/** What a folder's sessions can start from: at once as the computer knows it, then with the remote's latest */
function useBranches(folder: string | null): Branches | null {
  const computer = useComputer();
  const [read, setRead] = useState<{ folder: string; branches: Branches } | null>(null);
  useEffect(() => {
    if (!folder) return;
    let gone = false;
    const get = (fetch: boolean) => readBranches(computer, folder, fetch).then((branches) => !gone && setRead({ folder, branches }));
    get(false)
      .then(() => (gone ? undefined : get(true)))
      // The computer starts from its usual branch
      .catch(() => {});
    return () => {
      gone = true;
    };
  }, [computer, folder]);
  return read?.folder === folder ? read.branches : null;
}
