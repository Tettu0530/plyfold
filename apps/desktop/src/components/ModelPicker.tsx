// Choosing a model by what its provider lists, before any CLI has started. A name that is not listed can be typed
import { ChevronDown, Plus, RotateCw, Search } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import type { ProviderModel } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Spinner } from "./icons";
import { POPOVER_FIT, Popover, PopoverContent, PopoverList, PopoverTrigger } from "./ui/popover";

export function ModelPicker({
  load,
  value,
  disabled,
  busy = false,
  onPick,
}: {
  load: () => Promise<ProviderModel[]>;
  value: string | null;
  disabled?: boolean;
  /** The picked model is being saved */
  busy?: boolean;
  onPick: (model: string) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [models, setModels] = useState<ProviderModel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const asked = useRef(0);

  const read = () => {
    const n = ++asked.current;
    setModels(null);
    setError(null);
    load().then(
      (m) => n === asked.current && setModels(m),
      (e: unknown) => n === asked.current && setError(String(e)),
    );
  };
  const toggle = (o: boolean) => {
    setOpen(o);
    if (!o) {
      asked.current++;
      return;
    }
    setQuery("");
    setActive(0);
    read();
  };

  const loading = open && !models && !error;
  const typed = query.trim();
  const q = typed.toLowerCase();
  const found = (models ?? []).filter((m) => m.id.toLowerCase().includes(q) || m.name?.toLowerCase().includes(q));
  const rows: { id: string; name?: string | null; typed?: boolean }[] = [
    ...found,
    // Last, so Enter takes a listed one first
    ...(typed && !(models ?? []).some((m) => m.id === typed) ? [{ id: typed, typed: true }] : []),
  ];
  const cur = Math.min(active, rows.length - 1);
  useEffect(() => {
    list.current?.querySelector(`[data-row="${cur}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cur]);
  const pick = (id: string) => {
    toggle(false);
    onPick(id);
  };

  return (
    <Popover open={open} onOpenChange={toggle}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled || busy}
          aria-busy={busy || loading || undefined}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-input px-2.5 text-xs hover:bg-accent disabled:opacity-40 data-[state=open]:bg-accent"
        >
          {t("profiles.modelChoose")}
          {busy || loading ? <Spinner className="size-3.5" /> : <ChevronDown className="size-3.5 text-muted-foreground" aria-hidden />}
        </button>
      </PopoverTrigger>
      <PopoverContent inset="compact" align="end" className={cn(POPOVER_FIT, "z-[58] w-[min(24rem,calc(100vw-2rem))] gap-1")}>
        <div className="flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-input px-2 focus-within:border-ring">
          <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <input
            {...PLAIN_TEXT}
            autoFocus
            role="combobox"
            aria-expanded={rows.length > 0}
            aria-controls="model-picker-list"
            aria-activedescendant={cur >= 0 ? `model-row-${cur}` : undefined}
            aria-label={t("profiles.modelSearch")}
            placeholder={t("profiles.modelSearch")}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={(e) => {
              if (isImeKey(e)) return;
              if ((e.key === "ArrowDown" || e.key === "ArrowUp") && rows.length) {
                e.preventDefault();
                setActive((cur + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length);
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (rows[cur]) pick(rows[cur].id);
              }
            }}
            className="min-w-0 grow bg-transparent font-mono text-xs outline-none placeholder:font-sans placeholder:text-muted-foreground"
          />
          <button
            type="button"
            aria-label={t("composer.modelRefresh")}
            title={t("composer.modelRefresh")}
            disabled={loading}
            onClick={read}
            className="-mr-1 flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            {loading ? <Spinner className="size-3.5" /> : <RotateCw className="size-3.5" aria-hidden />}
          </button>
        </div>
        {loading && (
          <p role="status" className="m-0 shrink-0 px-2 py-1.5 text-xs text-muted-foreground">
            {t("profiles.modelsLoading")}
          </p>
        )}
        {error && (
          <p role="alert" className="m-0 shrink-0 px-2 py-1.5 text-xs leading-relaxed wrap-anywhere text-muted-foreground">
            {t("profiles.providerModelsFailed", { error })}
            <br />
            {t("profiles.modelTypeIt")}
          </p>
        )}
        <PopoverList ref={list} id="model-picker-list" role="listbox" aria-label={t("profiles.model")} className="max-h-72 empty:hidden">
          {rows.map((m, i) => (
            <button
              key={m.typed ? "\0typed" : m.id}
              type="button"
              role="option"
              id={`model-row-${i}`}
              data-row={i}
              aria-selected={i === cur}
              onMouseMove={() => setActive(i)}
              onClick={() => pick(m.id)}
              className={cn("flex min-h-8 w-full items-center gap-2 rounded-md px-2 text-left text-xs", i === cur && "bg-accent")}
            >
              {m.typed && <Plus className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
              <span className={cn("min-w-0 truncate font-mono", m.id === value && "font-medium")}>
                {m.typed ? t("profiles.modelUse", { model: m.id }) : m.id}
              </span>
              {m.name && <span className="ml-auto min-w-0 shrink-[2] truncate text-muted-foreground">{m.name}</span>}
            </button>
          ))}
        </PopoverList>
      </PopoverContent>
    </Popover>
  );
}
