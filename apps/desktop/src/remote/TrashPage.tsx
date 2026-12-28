import { useCallback, useEffect, useState } from "react";

import { AgentLogo } from "@/components/agentLogo";
import { useT } from "@/i18n";
import { age } from "@/lib/format";
import { useComputer, useSend } from "./computers";
import { note, tell } from "./notes";
import { readTrash, type Trashed } from "./send";
import { Empty, Loading, Scroll, TopBar } from "./ui";

/** Sessions that can still be taken back. Deleting them for good is left to the computer */
export function TrashPage() {
  const t = useT();
  const computer = useComputer();
  const send = useSend();
  const [all, setAll] = useState<Trashed[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = useCallback(
    () =>
      readTrash(computer)
        .then(setAll)
        .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))),
    [computer],
  );
  useEffect(() => void load(), [load]);
  const restore = async (s: Trashed) => {
    setBusy(s.id);
    const failure = await send.session(s.id, { act: "restore" });
    setBusy(null);
    tell(failure);
    if (failure) return;
    note(t("remote.restored", { title: s.title }));
    setAll((now) => now?.filter((x) => x.id !== s.id) ?? null);
  };
  return (
    <>
      <TopBar title={t("sidebar.trash")} parent={{ page: "home" }} />
      <Scroll className="px-2 pt-2 pb-[calc(var(--home)+1rem)]">
        {error !== null ? (
          <Empty text={t("remote.failed", { error })} />
        ) : !all ? (
          <Loading />
        ) : all.length === 0 ? (
          <Empty text={t("sidebar.trashEmpty")} />
        ) : (
          <>
            <ul>
              {all.map((s) => (
                <li key={s.id} className="flex min-h-15 items-center gap-2 pl-2">
                  <span className="flex min-w-0 grow flex-col gap-1">
                    <span className="flex min-w-0 items-center gap-2">
                      <AgentLogo agent={s.agent} />
                      <span className="truncate">{s.title}</span>
                    </span>
                    <span className="flex min-w-0 gap-2 pl-[22px] text-xs text-muted-foreground">
                      {s.folder && <span className="truncate">{s.folder}</span>}
                      <span className="shrink-0 font-mono tabular">{age(s.trashed_at)}</span>
                    </span>
                  </span>
                  <button
                    type="button"
                    aria-label={t("sidebar.restore", { title: s.title })}
                    disabled={busy !== null}
                    onClick={() => void restore(s)}
                    className="h-11 shrink-0 rounded-lg px-3 font-medium active:bg-accent disabled:opacity-40"
                  >
                    {t("remote.restore")}
                  </button>
                </li>
              ))}
            </ul>
            <p className="px-2 pt-3 text-xs leading-relaxed text-muted-foreground">{t("remote.trashNote")}</p>
          </>
        )}
      </Scroll>
    </>
  );
}
