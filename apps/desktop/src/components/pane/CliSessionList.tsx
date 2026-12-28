// Conversations this CLI already has in the chosen repository (when the agent advertises session/list): what stands in the
// message box's place when a session is continued
import { MessageSquare } from "lucide-react";
import { useEffect, useState } from "react";

import { useT } from "@/i18n";
import { canList } from "@/lib/agents";
import { api } from "@/lib/api";
import type { CliSession } from "@/lib/types";
import { useStore } from "@/state/store";

/** Drawn anew for each profile and repository (a key) */
export function CliSessionList({ draftId, agent, profile, repo }: { draftId: string; agent: string | undefined; profile: string; repo: string }) {
  const t = useT();
  const listed = canList(agent);
  const [items, setItems] = useState<CliSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!listed || !repo) return;
    let current = true;
    void api.listCliSessions(profile, repo).then(
      (rows) => current && setItems(rows),
      (e: unknown) => current && setError(String(e)),
    );
    return () => {
      current = false;
    };
  }, [listed, profile, repo]);

  const note = !listed
    ? t("draft.cliSessionsUnsupported")
    : items === null
      ? t("draft.cliSessionsLoading")
      : items.length === 0
        ? t("draft.cliSessionsEmpty")
        : null;
  return (
    <section aria-label={t("draft.cliSessions")} className="flex flex-col gap-1 nested-surface-1.5 border border-input bg-card">
      {error ? (
        <p className="m-0 px-2 py-1.5 text-xs whitespace-pre-wrap wrap-anywhere text-error">{error}</p>
      ) : note ? (
        <p className="m-0 px-2 py-1.5 text-xs text-muted-foreground">{note}</p>
      ) : (
        <>
          <p className="m-0 px-2 pt-1 text-xs text-muted-foreground">{t("draft.cliSessionsHint")}</p>
          <ul className="m-0 flex max-h-72 list-none flex-col gap-0.5 overflow-y-auto p-0">
            {items!.map((s) => (
              <li key={s.acp_session_id}>
                <button
                  type="button"
                  title={s.updated_at ?? undefined}
                  onClick={() => void useStore.getState().adoptCliSession(draftId, s.acp_session_id, s.title ?? "")}
                  className="flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
                >
                  <MessageSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="truncate">{s.title?.trim() || t("draft.cliSessionsUntitled")}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
