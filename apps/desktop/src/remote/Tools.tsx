// What an agent did between two things it said: one row, which opens a sheet with every step
import { ChevronRight, CircleX, FilePen, FileText, Globe, Search, SquareTerminal, Wrench, type LucideIcon } from "lucide-react";
import { useMemo, useState } from "react";

import { Spinner } from "@/components/agentLogo";
import { useT } from "@/i18n";
import { seconds } from "@/lib/format";
import { lineDiff } from "@/lib/lineDiff";
import type { DiffPreview, ToolCall } from "@/state/transcript";
import { DiffLines } from "./DiffLines";
import { Code } from "./Markdown";
import { Plus, Sheet } from "./ui";

const ICONS: Record<string, LucideIcon> = {
  read: FileText,
  edit: FilePen,
  delete: FilePen,
  move: FilePen,
  execute: SquareTerminal,
  search: Search,
  fetch: Globe,
};

const isOn = (tool: ToolCall) => tool.status === "pending" || tool.status === "in_progress";

export function Tools({ tools, live }: { tools: ToolCall[]; live: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const last = tools[tools.length - 1];
  // A log that ends mid-step, such as after a restart, leaves steps that never finish
  const running = live && isOn(last);
  const Icon = running ? Spinner : (ICONS[last.toolKind] ?? Wrench);
  const label = tools.length === 1 || running ? last.note || last.title : t("remote.actions", { count: tools.length });
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="flex min-h-11 w-full shrink-0 items-center gap-2.5 rounded-lg border px-3 text-left text-xs text-muted-foreground active:bg-accent"
      >
        <Icon className="size-4 shrink-0" aria-hidden />
        <span className="min-w-0 grow truncate">{label}</span>
        {running && tools.length > 1 && <span className="tabular-nums">{tools.length}</span>}
        <ChevronRight className="size-4 shrink-0" aria-hidden />
      </button>
      <Sheet title={t("remote.actions", { count: tools.length })} open={open} onClose={() => setOpen(false)}>
        {tools.map((tool) => (
          <Step key={tool.id} tool={tool} live={live} />
        ))}
      </Sheet>
    </>
  );
}

function Step({ tool, live }: { tool: ToolCall; live: boolean }) {
  const t = useT();
  const Icon = live && isOn(tool) ? Spinner : (ICONS[tool.toolKind] ?? Wrench);
  const output = tool.stream || tool.result;
  const path = tool.diffs.length === 0 ? tool.path : null;
  return (
    <section className="flex flex-col gap-2 border-b px-4 py-3 last:border-0">
      <h3 className="flex items-start gap-2.5">
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 grow break-words">{tool.note || tool.title}</span>
        {tool.status === "failed" && <CircleX className="mt-0.5 size-4 shrink-0 text-error" aria-label={t("status.error")} />}
        {tool.startedAt !== null && tool.endedAt !== null && tool.endedAt - tool.startedAt >= 1000 && (
          <span className="mt-0.5 shrink-0 text-xs text-muted-foreground tabular-nums">{seconds(tool.endedAt - tool.startedAt)}</span>
        )}
      </h3>
      {tool.command ? (
        <Code code={tool.command} lang="shellscript" />
      ) : (
        path && <code className="font-mono text-xs break-all text-muted-foreground">{path}</code>
      )}
      {tool.diffs.map((d, i) => (
        <Edit key={i} diff={d} />
      ))}
      {output && tool.diffs.length === 0 && (
        <pre className="max-h-80 overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-5 whitespace-pre-wrap [overflow-wrap:anywhere]">{output}</pre>
      )}
    </section>
  );
}

function Edit({ diff }: { diff: DiffPreview }) {
  const { lines, added, removed } = useMemo(() => (diff.omitted ? { lines: [], ...diff.omitted } : lineDiff(diff.oldText, diff.newText)), [diff]);
  return (
    <div className="overflow-hidden rounded-md border">
      <div className="flex items-center gap-3 border-b px-3 py-2">
        <code className="min-w-0 grow font-mono text-xs break-all">{diff.path}</code>
        <Plus added={added} removed={removed} />
      </div>
      <DiffLines lines={lines} />
    </div>
  );
}
