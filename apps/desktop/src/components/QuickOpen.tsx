// Quick open (⌘P): find a file by name in the focused session's working folder and open it in the session's Files view.
import { FolderOpen } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { PLAIN_TEXT } from "@/lib/fields";
import { isImeKey } from "@/lib/keys";
import { filesInside } from "@/lib/paths";
import type { FileHit } from "@/lib/types";
import { cn } from "@/lib/utils";
import { useStore } from "@/state/store";
import { Keys } from "./Keys";
import { FileKindIcon } from "./pane/fileIcon";

const DEBOUNCE_MS = 80;

export function QuickOpen() {
  const sid = useStore((s) => s.quickOpen);
  const record = useStore((s) => (s.quickOpen ? s.records[s.quickOpen] : undefined));
  const base = record ? (record.worktree_path ?? record.repo_path) : null;
  if (!sid || !base) return null;
  return <QuickOpenContent key={sid} sessionId={sid} base={base} title={record?.title ?? ""} />;
}

function QuickOpenContent({ sessionId, base, title }: { sessionId: string; base: string; title: string }) {
  const t = useT();
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<FileHit[] | null>(null);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const close = () => useStore.getState().setQuickOpen(null);

  useEffect(() => {
    input.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      void api.searchFiles(base, q.trim(), false).then(
        (h) => {
          if (!alive) return;
          setHits(filesInside(h));
          setSel(0);
        },
        () => alive && setHits([]),
      );
    }, DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [base, q]);

  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-index="${sel}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [sel]);

  const choose = (hit: FileHit | undefined) => {
    if (!hit) return;
    close();
    useStore.getState().showInFiles(sessionId, hit.path);
  };
  const shown = hits ?? [];

  return (
    <>
      <button type="button" aria-label={t("search.close")} onClick={close} className="fixed inset-0 z-50 cursor-default bg-scrim" />
      <div
        role="dialog"
        aria-label={t("pane.quickOpen")}
        className="fixed top-24 left-1/2 z-[70] -ml-[280px] flex w-[560px] flex-col nested-radius [--nested-padding:calc(var(--spacing)*2)] border bg-popover/85 shadow-[0_16px_48px_var(--shadow-color),inset_0_1px_0_rgba(255,255,255,.06)] backdrop-blur-2xl backdrop-saturate-150"
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            close();
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setSel((s) => Math.min(s + 1, shown.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setSel((s) => Math.max(s - 1, 0));
          } else if (e.key === "Enter" && !isImeKey(e)) {
            e.preventDefault();
            choose(shown[sel]);
          }
        }}
      >
        <div className="flex h-11 items-center gap-2.5 border-b px-3.5">
          <FolderOpen className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <input
            ref={input}
            {...PLAIN_TEXT}
            role="combobox"
            aria-expanded
            aria-controls="quick-open-list"
            aria-activedescendant={shown[sel] ? `quick-open-${sel}` : undefined}
            aria-label={t("pane.quickOpenIn", { title })}
            placeholder={t("pane.quickOpenPlaceholder")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            className="min-w-0 grow bg-transparent text-base outline-none placeholder:text-muted-foreground"
          />
          <Keys keys={["esc"]} />
        </div>
        <div ref={list} id="quick-open-list" role="listbox" className="flex max-h-[420px] flex-col gap-0.5 overflow-y-auto p-(--nested-padding)">
          {hits !== null && shown.length === 0 && <p className="px-2 py-3 text-xs text-muted-foreground">{t("pane.filesNoMatch")}</p>}
          {shown.map((h, i) => {
            const slash = h.path.lastIndexOf("/");
            const name = slash >= 0 ? h.path.slice(slash + 1) : h.path;
            const dir = slash >= 0 ? h.path.slice(0, slash) : "";
            return (
              <button
                key={h.path}
                id={`quick-open-${i}`}
                data-index={i}
                type="button"
                role="option"
                aria-selected={i === sel}
                tabIndex={-1}
                onMouseEnter={() => setSel(i)}
                onClick={() => choose(h)}
                className={cn("flex h-8 w-full shrink-0 items-center gap-2.5 rounded-md px-2 text-left", i === sel && "bg-muted")}
              >
                <FileKindIcon path={h.path} />
                <span className="flex min-w-0 grow items-baseline gap-2 font-mono text-[13px]">
                  <span className="shrink-0 truncate">{name}</span>
                  {dir && <span className="min-w-0 truncate text-xs text-muted-foreground">{dir}</span>}
                </span>
              </button>
            );
          })}
        </div>
        <div className="flex h-8 items-center gap-4 border-t px-3.5 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5">
            <Keys keys={["up", "down"]} />
            {t("search.navigate")}
          </span>
          <span className="flex items-center gap-1.5">
            <Keys keys={["enter"]} />
            {t("search.open")}
          </span>
        </div>
      </div>
    </>
  );
}
