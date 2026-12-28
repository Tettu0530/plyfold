import { ChevronRight, RotateCw, Send } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Spinner } from "@/components/agentLogo";
import { FileKindIcon } from "@/components/pane/fileIcon";
import { Button } from "@/components/ui/button";
import { useT } from "@/i18n";
import { commentKey, diffAnchor, diffRevision, formatFinding, readDiffComments, type DiffAnchor, type DiffComment, type DiffSide } from "@/lib/diffAnnotations";
import { parsePatch, type FilePatch } from "@/lib/patch";
import { cn } from "@/lib/utils";
import { useComputer, useSend } from "./computers";
import { DiffLines } from "./DiffLines";
import { type Access, operates, type RemoteSession } from "./feed";
import { BranchBar, BranchPanel, useBranch } from "./Git";
import { goBack } from "./nav";
import { note, tell } from "./notes";
import { read } from "./send";
import { Empty, IconButton, Loading, Plus, Scroll, Sheet, SheetButtons, TopBar } from "./ui";

interface FileStat {
  path: string;
  added: number;
  removed: number;
  binary: boolean;
}

/** Files are open to begin with until together they are this long */
const OPEN_LINES = 160;

/** What is being written about a line: a new comment, or one from before */
type Writing = { anchor: DiffAnchor; id: string | null; text: string };

export function ChangesScreen({ session, sessionId, access }: { session: RemoteSession | null; sessionId: string; access: Access }) {
  const t = useT();
  const operate = operates(access);
  const computer = useComputer();
  const send = useSend();
  const [changes, setChanges] = useState<{ files: FileStat[]; patch: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  const [reading, setReading] = useState(true);
  /** Files the person opened or closed */
  const [turned, setTurned] = useState<Record<string, boolean>>({});
  const [comments, setComments] = useState(() => readDiffComments(sessionId).filter((c) => !c.sent));
  const [writing, setWriting] = useState<Writing | null>(null);
  const [sending, setSending] = useState(false);
  const refresh = useCallback(() => setAsked((n) => n + 1), []);
  const status = session?.status;
  const branch = useBranch(session, sessionId, access === "full", asked);
  const bar = (operate && comments.length > 0) || (!!session && !!branch?.git);
  useEffect(() => {
    let gone = false;
    setReading(true);
    read(computer, `/api/changes?session=${encodeURIComponent(sessionId)}`)
      .then(async (r) => {
        const body = (await r.json()) as { files: FileStat[]; patch: string; message?: string };
        if (!r.ok) throw new Error(body.message);
        if (gone) return;
        setChanges(body);
        setError(null);
      })
      .catch((e: unknown) => !gone && setError(e instanceof Error ? e.message : String(e)))
      .finally(() => !gone && setReading(false));
    return () => {
      gone = true;
    };
    // Read again when a turn starts or ends
  }, [computer, sessionId, asked, status]);
  const patches = useMemo(() => new Map(parsePatch(changes?.patch ?? "").map((p) => [p.path, p])), [changes]);
  const revision = useMemo(() => diffRevision("phone", changes?.patch ?? ""), [changes]);
  const files = changes?.files ?? [];
  const sum = (key: "added" | "removed") => files.reduce((n, f) => n + f[key], 0);
  const opened = useMemo(() => {
    const open = new Set<string>();
    let lines = 0;
    for (const f of changes?.files ?? []) {
      const own = patches.get(f.path)?.lines.length;
      // A picture, or too large to be sent: opening it only says so
      if (!own) continue;
      lines += own;
      if (lines > OPEN_LINES) break;
      open.add(f.path);
    }
    return open;
  }, [changes, patches]);

  const keep = useCallback(
    (next: DiffComment[]) => {
      setComments(next);
      if (next.length) localStorage.setItem(commentKey(sessionId), JSON.stringify(next));
      else localStorage.removeItem(commentKey(sessionId));
    },
    [sessionId],
  );
  const place = (c: DiffAnchor) =>
    t("diff.commentLocation", { path: c.path, side: t(c.side === "old" ? "diff.commentOldSide" : "diff.commentNewSide"), lines: String(c.end) });
  const save = () => {
    if (!writing) return;
    const text = writing.text.trim();
    if (!text) return;
    keep(
      writing.id
        ? comments.map((c) => (c.id === writing.id ? { ...c, text } : c))
        : [...comments, { ...writing.anchor, id: crypto.randomUUID(), text, sent: false }],
    );
    setWriting(null);
  };
  const submit = async () => {
    setSending(true);
    const findings = comments.map((c) =>
      formatFinding(c.revision === revision ? place(c) : t("diff.commentPreviousLocation", { location: place(c) }), c.excerpt, c.text),
    );
    const failure = await send.prompt(sessionId, {
      id: crypto.randomUUID(),
      text: t("diff.commentRequestSession", { findings: findings.join("\n\n") }),
      images: [],
      files: [],
      to: null,
    });
    setSending(false);
    tell(failure);
    if (failure) return;
    keep([]);
    note(t("remote.commentsSent"));
    goBack({ page: "session", computer, session: sessionId });
  };

  return (
    <>
      <TopBar
        title={t("remote.changes")}
        detail={
          files.length > 0 && (
            <>
              <span className="tabular">{t("remote.fileCount", { count: files.length })}</span>
              <Plus added={sum("added")} removed={sum("removed")} />
            </>
          )
        }
        parent={{ page: "session", computer, session: sessionId }}
      >
        {reading ? (
          <span className="grid size-11 shrink-0 place-items-center text-muted-foreground">
            <Spinner className="size-[18px]" aria-label={t("remote.loading")} />
          </span>
        ) : (
          <IconButton Icon={RotateCw} label={t("remote.refresh")} onClick={refresh} />
        )}
      </TopBar>
      <Scroll className={bar ? "pb-4" : "pb-[calc(var(--home)+1rem)]"}>
        <BranchPanel branch={branch} />
        {error !== null ? (
          <Empty text={t("remote.failed", { error })} />
        ) : !changes ? (
          <Loading />
        ) : files.length === 0 ? (
          <Empty text={t("remote.noChanges")} />
        ) : (
          files.map((f) => (
            <File
              key={f.path}
              stat={f}
              patch={patches.get(f.path)}
              open={turned[f.path] ?? opened.has(f.path)}
              onOpen={(open) => setTurned((all) => ({ ...all, [f.path]: open }))}
              comments={comments}
              onLine={
                operate
                  ? (side, number) => setWriting({ anchor: diffAnchor(patches.get(f.path)!.lines, revision, f.path, side, number, number), id: null, text: "" })
                  : null
              }
              onComment={(c) => setWriting({ anchor: c, id: c.id, text: c.text })}
            />
          ))
        )}
      </Scroll>
      {operate && comments.length > 0 ? (
        <div className="shrink-0 border-t bg-card px-4 pt-3 pb-[calc(var(--home)+0.75rem)]">
          <Button type="button" disabled={sending} onClick={() => void submit()} className="h-12 w-full text-sm">
            {sending ? <Spinner className="size-4" aria-hidden /> : <Send className="size-4" aria-hidden />}
            {t("diff.commentSend", { count: comments.length })}
          </Button>
        </div>
      ) : (
        session && <BranchBar branch={branch} session={session} onDone={refresh} />
      )}
      <Comment
        writing={writing}
        place={writing ? place(writing.anchor) : ""}
        onText={(text) => setWriting((w) => w && { ...w, text })}
        onSave={save}
        onRemove={() => {
          keep(comments.filter((c) => c.id !== writing?.id));
          setWriting(null);
        }}
        onClose={() => setWriting(null)}
      />
    </>
  );
}

function Comment({
  writing,
  place,
  onText,
  onSave,
  onRemove,
  onClose,
}: {
  writing: Writing | null;
  place: string;
  onText: (text: string) => void;
  onSave: () => void;
  onRemove: () => void;
  onClose: () => void;
}) {
  const t = useT();
  // What it shows while it leaves
  const last = useRef(writing);
  if (writing) last.current = writing;
  const shown = writing ?? last.current;
  return (
    <Sheet title={t("remote.comment")} open={writing !== null} onClose={onClose}>
      {shown && (
        <form
          className="flex flex-col gap-3 px-2"
          onSubmit={(e) => {
            e.preventDefault();
            onSave();
          }}
        >
          {place && <p className="text-xs wrap-anywhere text-muted-foreground">{place}</p>}
          <pre className="max-h-24 overflow-hidden rounded-lg bg-muted px-3 py-2 font-mono text-xs leading-5 whitespace-pre-wrap wrap-anywhere">
            {shown.anchor.excerpt}
          </pre>
          <textarea
            autoFocus
            rows={3}
            value={shown.text}
            onChange={(e) => onText(e.target.value)}
            aria-label={t("diff.commentText")}
            placeholder={t("diff.commentText")}
            className="w-full resize-none rounded-lg border border-input bg-transparent px-3 py-2.5 leading-6 outline-none placeholder:text-muted-foreground focus:border-ring"
          />
          <div className="-mx-2 -mt-3">
            <SheetButtons>
              {shown.id && (
                <Button type="button" variant="outline" onClick={onRemove}>
                  {t("sessionMenu.delete")}
                </Button>
              )}
              <Button type="submit" disabled={!shown.text.trim()}>
                {t(shown.id ? "remote.save" : "diff.commentAdd")}
              </Button>
            </SheetButtons>
          </div>
        </form>
      )}
    </Sheet>
  );
}

function File({
  stat,
  patch,
  open,
  onOpen,
  comments,
  onLine,
  onComment,
}: {
  stat: FileStat;
  patch: FilePatch | undefined;
  open: boolean;
  onOpen: (open: boolean) => void;
  comments: DiffComment[];
  onLine: ((side: DiffSide, number: number) => void) | null;
  onComment: (comment: DiffComment) => void;
}) {
  const t = useT();
  const at = stat.path.lastIndexOf("/") + 1;
  const own = useMemo(() => comments.filter((c) => c.path === stat.path), [comments, stat.path]);
  return (
    <section className="border-b">
      <h2 className={cn("bg-background", open && "sticky top-0 z-10 border-b")}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => onOpen(!open)}
          className="flex min-h-13 w-full items-center gap-2.5 px-4 py-2 text-left text-xs active:bg-accent"
        >
          <FileKindIcon path={stat.path} className="size-4 shrink-0" />
          <span className="flex min-w-0 grow flex-col">
            <span className={cn("truncate font-mono", patch?.status === "deleted" && "line-through")}>{stat.path.slice(at)}</span>
            {at > 0 && <span className="truncate font-mono text-muted-foreground">{stat.path.slice(0, at - 1)}</span>}
          </span>
          {!stat.binary && <Plus added={stat.added} removed={stat.removed} />}
          <ChevronRight className={cn("size-4 shrink-0 text-muted-foreground", open && "rotate-90")} aria-hidden />
        </button>
      </h2>
      {open &&
        (stat.binary || !patch || patch.lines.length === 0 ? (
          <p className="px-4 py-3 text-xs text-muted-foreground">{t(stat.binary || patch ? "remote.noText" : "remote.tooLarge")}</p>
        ) : (
          <DiffLines path={stat.path} lines={patch.lines} comments={own} onLine={onLine} onComment={onComment} />
        ))}
    </section>
  );
}
