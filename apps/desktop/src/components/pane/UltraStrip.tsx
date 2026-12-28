import { Workflow } from "lucide-react";

import { useT } from "@/i18n";
import { useStore } from "@/state/store";
import { StatusMark } from "./workflowParts";

/** In the session that asked: the Ultra Workflow it waits for, and the way to its tab */
export function UltraStrip({ sessionId }: { sessionId: string }) {
  const t = useT();
  const id = useStore(
    (s) =>
      (s.workflowsBySession[sessionId] ?? []).findLast((w) => {
        const record = s.workflows[w];
        return !!record?.ultra && (record.status === "running" || record.status === "pending");
      }) ?? null,
  );
  const workflow = useStore((s) => (id ? s.workflows[id] : undefined));
  if (!workflow) return null;
  return (
    <div className="flex px-[max(0.75rem,calc((100%_-_53rem)/2))] pt-2">
      <button
        type="button"
        title={t("subagent.ultraOpen")}
        onClick={() => useStore.getState().openUltra(sessionId, workflow.id)}
        className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg border bg-card px-2.5 text-left text-xs hover:bg-accent"
      >
        <Workflow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 grow truncate text-foreground">{workflow.title}</span>
        <StatusMark status={workflow.status} />
      </button>
    </div>
  );
}
