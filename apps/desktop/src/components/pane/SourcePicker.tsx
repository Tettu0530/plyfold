// Start from an item a plugin reads from a service, such as a tracker's issue (plugin sources, schema 5): the draft's
// prompt is filled with its title, text and link, and the person edits it before starting
import { ListTodo, Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { POPOVER_FIT, Popover, PopoverContent, PopoverList, PopoverTrigger } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { api } from "@/lib/api";
import type { PluginInfo, SourceItem } from "@/lib/types";
import { cn } from "@/lib/utils";

interface Source {
  key: string;
  plugin: PluginInfo;
  id: string;
  name: string;
}

/** What an item puts in the prompt */
export function sourcePrompt(item: SourceItem): string {
  return [item.title, item.body.trim(), item.url ?? ""].filter(Boolean).join("\n\n");
}

/** Wait this long after the last key before asking the source again */
const QUERY_DELAY_MS = 300;

export function SourcePicker({ repo, disabled, onPick }: { repo: string; disabled: boolean; onPick: (text: string) => void }) {
  const t = useT();
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<SourceItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let current = true;
    void api.listPlugins(repo ? [repo] : []).then(
      (rows) => current && setPlugins(rows),
      () => current && setPlugins([]),
    );
    return () => {
      current = false;
    };
  }, [repo]);

  const sources = useMemo<Source[]>(
    () =>
      plugins
        .filter((p) => p.state.kind === "loaded")
        .flatMap((p) => (p.sources ?? []).map((s) => ({ key: `${p.dir}\n${s.id}`, plugin: p, id: s.id, name: s.name }))),
    [plugins],
  );
  const source = sources.find((s) => s.key === chosen) ?? sources[0];

  useEffect(() => {
    if (!open || !source) return;
    let current = true;
    const timer = setTimeout(
      () => {
        setLoading(true);
        setError(null);
        void api.sourceItems(source.plugin.dir, source.plugin.repo, source.id, query.trim()).then(
          (rows) => {
            if (!current) return;
            setItems(rows);
            setLoading(false);
          },
          (e: unknown) => {
            if (!current) return;
            setItems([]);
            setError(String(e));
            setLoading(false);
          },
        );
      },
      query ? QUERY_DELAY_MS : 0,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [open, source, query]);

  if (!sources.length) return null;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className="relative flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40 data-[state=open]:bg-accent"
        >
          <ListTodo className="size-3" aria-hidden />
          {t("draft.fromSource")}
        </button>
      </PopoverTrigger>
      <PopoverContent inset="compact" side="top" align="start" sideOffset={6} className={cn(POPOVER_FIT, "z-[58] w-96 gap-1")}>
        {sources.length > 1 && (
          <div role="radiogroup" aria-label={t("draft.sourceList")} className="flex shrink-0 flex-wrap gap-1 px-1 pt-1">
            {sources.map((s) => {
              const on = s.key === source?.key;
              return (
                <button
                  key={s.key}
                  type="button"
                  role="radio"
                  aria-checked={on}
                  onClick={() => setChosen(s.key)}
                  className={cn(
                    "h-6 rounded-md px-2 text-xs",
                    on ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  {s.name}
                </button>
              );
            })}
          </div>
        )}
        <label className="mx-1 flex h-7 shrink-0 items-center gap-1.5 rounded-md border border-input px-2">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <input
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("draft.sourceSearch", { source: source?.name ?? "" })}
            aria-label={t("draft.sourceSearch", { source: source?.name ?? "" })}
            className="min-w-0 grow bg-transparent text-sm outline-none placeholder:text-muted-foreground"
          />
        </label>
        {loading && <p className="px-2 py-1 text-xs text-muted-foreground">{t("draft.sourceLoading")}</p>}
        {error && <p className="px-2 py-1 text-xs whitespace-pre-wrap text-error">{t("draft.sourceError", { error })}</p>}
        {!loading && !error && items.length === 0 && <p className="px-2 py-1 text-xs text-muted-foreground">{t("draft.sourceEmpty")}</p>}
        <PopoverList className="flex max-h-72 flex-col gap-0.5">
          {items.map((item) => (
            <button
              key={item.id}
              type="button"
              title={item.url ?? undefined}
              onClick={() => {
                setOpen(false);
                onPick(sourcePrompt(item));
              }}
              className="flex h-7 shrink-0 items-center gap-2 rounded-md px-2 text-left text-sm hover:bg-accent"
            >
              <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{item.id}</span>
              <span className="min-w-0 truncate">{item.title}</span>
            </button>
          ))}
        </PopoverList>
      </PopoverContent>
    </Popover>
  );
}
