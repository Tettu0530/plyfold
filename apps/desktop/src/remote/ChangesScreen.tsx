import { ChevronRight, RotateCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { FileKindIcon } from "@/components/pane/fileIcon";
import { useT } from "@/i18n";
import { parsePatch, type FilePatch } from "@/lib/patch";
import { cn } from "@/lib/utils";
import { useComputer } from "./computers";
import { DiffLines } from "./DiffLines";
import type { RemoteSession } from "./feed";
import { read } from "./send";
import { Empty, IconButton, Plus, Scroll, TopBar } from "./ui";

interface FileStat {
  path: string;
  added: number;
  removed: number;
  binary: boolean;
}

export function ChangesScreen({ session, sessionId }: { session: RemoteSession | null; sessionId: string }) {
  const t = useT();
  const computer = useComputer();
  const [changes, setChanges] = useState<{ files: FileStat[]; patch: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asked, setAsked] = useState(0);
  const refresh = useCallback(() => setAsked((n) => n + 1), []);
  const status = session?.status;
  useEffect(() => {
    let gone = false;
    read(computer, `/api/changes?session=${encodeURIComponent(sessionId)}`)
      .then(async (r) => {
        const body = (await r.json()) as { files: FileStat[]; patch: string; message?: string };
        if (!r.ok) throw new Error(body.message);
        if (gone) return;
        setChanges(body);
        setError(null);
      })
      .catch((e: unknown) => !gone && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      gone = true;
    };
    // Read again when a turn starts or ends
  }, [computer, sessionId, asked, status]);
  const patches = useMemo(() => new Map(parsePatch(changes?.patch ?? "").map((p) => [p.path, p])), [changes]);
  const files = changes?.files ?? [];
  const sum = (key: "added" | "removed") => files.reduce((n, f) => n + f[key], 0);
  return (
    <>
      <TopBar title={t("remote.changes")} parent={{ page: "session", computer, session: sessionId }}>
        {files.length > 0 && (
          <>
            <span className="shrink-0 pr-1.5 text-xs text-muted-foreground tabular">{t("remote.fileCount", { count: files.length })}</span>
            <Plus added={sum("added")} removed={sum("removed")} />
          </>
        )}
        <IconButton Icon={RotateCw} label={t("remote.refresh")} onClick={refresh} iconClassName="size-3.5" />
      </TopBar>
      <Scroll>
        {error ? (
          <Empty text={t("remote.failed", { error })} />
        ) : !changes ? (
          <Empty text={t("remote.loading")} />
        ) : files.length === 0 ? (
          <Empty text={t("remote.noChanges")} />
        ) : (
          files.map((f) => <File key={f.path} stat={f} patch={patches.get(f.path)} />)
        )}
      </Scroll>
    </>
  );
}

function File({ stat, patch }: { stat: FileStat; patch: FilePatch | undefined }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const at = stat.path.lastIndexOf("/") + 1;
  return (
    <section className="border-b">
      <h2 className={cn("bg-background", open && "sticky top-0 z-10 border-b")}>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((o) => !o)}
          className="flex min-h-11 w-full items-center gap-2 px-3 py-1.5 text-left text-xs active:bg-accent"
        >
          <FileKindIcon path={stat.path} className="size-3.5 shrink-0" />
          <span className="flex min-w-0 grow flex-col">
            <span className={cn("truncate font-mono", patch?.status === "deleted" && "line-through")}>{stat.path.slice(at)}</span>
            {at > 0 && <span className="truncate font-mono text-muted-foreground">{stat.path.slice(0, at - 1)}</span>}
          </span>
          {!stat.binary && <Plus added={stat.added} removed={stat.removed} />}
          <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")} aria-hidden />
        </button>
      </h2>
      {open &&
        (stat.binary || !patch || patch.lines.length === 0 ? (
          <p className="px-4 py-3 text-xs text-muted-foreground">{t(stat.binary || patch ? "remote.noText" : "remote.tooLarge")}</p>
        ) : (
          <DiffLines lines={patch.lines} />
        ))}
    </section>
  );
}
