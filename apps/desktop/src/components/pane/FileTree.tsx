// The files a session touched, as a folder tree like Finder's. The folders git tracks are listed even when nothing in
// them was touched (they open empty), so the tree reads like the project; a search box narrows it to matching files
import { ChevronRight, FileText, Folder, FolderOpen, ImageIcon, Pencil, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { useT } from "@/i18n";
import { api } from "@/lib/api";
import { isImagePath } from "@/lib/paths";
import { cn } from "@/lib/utils";
import type { TouchedFile } from "@/state/paneData";
import { relative } from "./PaneTools";

const INDENT_PX = 12;

interface DirNode {
  rel: string;
  dirs: Map<string, DirNode>;
  files: { name: string; file: TouchedFile }[];
  /** Touched files anywhere below */
  count: number;
}

const newDir = (rel: string): DirNode => ({ rel, dirs: new Map(), files: [], count: 0 });

/** Files under `base` go into the tree by their relative path; the rest (outside the folder) are returned apart */
function buildTree(files: TouchedFile[], base: string | null): { root: DirNode; outside: TouchedFile[] } {
  const root = newDir("");
  const outside: TouchedFile[] = [];
  for (const file of files) {
    const rel = base ? relative(file.path, base) : file.path;
    if (!base || rel === file.path) {
      outside.push(file);
      continue;
    }
    const parts = rel.split(/[\\/]/).filter(Boolean);
    const name = parts.pop();
    if (!name) continue;
    let node = root;
    node.count++;
    for (const part of parts) {
      const childRel = node.rel ? `${node.rel}/${part}` : part;
      let child = node.dirs.get(part);
      if (!child) {
        child = newDir(childRel);
        node.dirs.set(part, child);
      }
      child.count++;
      node = child;
    }
    node.files.push({ name, file });
  }
  return { root, outside };
}

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

/** Folders that hold a touched file start open */
function touchedDirs(node: DirNode, into: Set<string>): Set<string> {
  for (const child of node.dirs.values()) {
    into.add(child.rel);
    touchedDirs(child, into);
  }
  return into;
}

/**
 * The folders in `want` still to be asked for: not listed yet and not already being asked for. They are marked as
 * asked for in `inflight` (keyed by base and folder), so a re-run while answers arrive asks for each folder once
 */
export function claimDirs(want: readonly string[], base: string, listed: Record<string, string[]>, inflight: Set<string>): string[] {
  const out: string[] = [];
  for (const rel of want) {
    const key = `${base}\0${rel}`;
    if (rel in listed || inflight.has(key)) continue;
    inflight.add(key);
    out.push(rel);
  }
  return out;
}

export function FileTree({ files, base, onPick }: { files: TouchedFile[]; base: string | null; onPick: (f: TouchedFile) => void }) {
  const t = useT();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const shown = useMemo(() => (q ? files.filter((f) => relative(f.path, base).toLowerCase().includes(q)) : files), [files, base, q]);
  const { root, outside } = useMemo(() => buildTree(shown, base), [shown, base]);
  const [opened, setOpened] = useState<Set<string>>(() => touchedDirs(buildTree(files, base).root, new Set()));
  const [closed, setClosed] = useState<Set<string>>(new Set());
  // Tracked folders per folder, read when the folder is first shown open (not while searching)
  const [listed, setListed] = useState<Record<string, string[]>>({});

  // A folder a new file lands in opens by itself, unless the person closed it
  useEffect(() => {
    setOpened((prev) => {
      const next = touchedDirs(buildTree(files, base).root, new Set(prev));
      return next.size === prev.size ? prev : next;
    });
  }, [files, base]);

  const isOpen = (rel: string) => (q ? true : rel === "" || (opened.has(rel) && !closed.has(rel)));
  const toggle = (rel: string) => {
    if (isOpen(rel)) {
      setClosed((prev) => new Set(prev).add(rel));
    } else {
      setClosed((prev) => {
        const next = new Set(prev);
        next.delete(rel);
        return next;
      });
      setOpened((prev) => new Set(prev).add(rel));
    }
  };

  const want = useMemo(() => {
    if (q || !base) return [];
    const out = [""];
    for (const rel of opened) if (!closed.has(rel)) out.push(rel);
    return out;
  }, [q, base, opened, closed]);
  // Read through refs so an arriving answer does not re-run the effect (and ask again for every folder still pending)
  const listedRef = useRef(listed);
  listedRef.current = listed;
  const baseRef = useRef(base);
  baseRef.current = base;
  const inflight = useRef(new Set<string>());
  useEffect(() => {
    if (!base) return;
    for (const rel of claimDirs(want, base, listedRef.current, inflight.current)) {
      void api
        .trackedDirs(base, rel)
        .catch(() => [] as string[])
        .then((names) => {
          inflight.current.delete(`${base}\0${rel}`);
          // An answer for a folder of the previous base is dropped
          if (baseRef.current === base) setListed((prev) => (rel in prev ? prev : { ...prev, [rel]: names }));
        });
    }
  }, [want, base]);

  const fileRow = (name: string, f: TouchedFile, depth: number, title?: string) => (
    <button
      key={f.path}
      type="button"
      title={title ?? f.path}
      onClick={() => onPick(f)}
      style={{ paddingLeft: 8 + depth * INDENT_PX + 18 }}
      className="flex h-6 w-full shrink-0 items-center gap-1.5 rounded-md pr-2 text-left hover:bg-accent"
    >
      {f.edited ? (
        <Pencil className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("pane.fileEdited")} />
      ) : isImagePath(f.path) ? (
        <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("pane.fileRead")} />
      ) : (
        <FileText className="size-3.5 shrink-0 text-muted-foreground" aria-label={t("pane.fileRead")} />
      )}
      <span className="min-w-0 grow truncate font-mono text-xs">{name}</span>
      {f.count > 1 && <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{f.count}</span>}
    </button>
  );

  const dirRows = (node: DirNode, depth: number): React.ReactNode[] => {
    const names = new Set(node.dirs.keys());
    if (!q) for (const name of listed[node.rel] ?? []) names.add(name);
    const rows: React.ReactNode[] = [];
    for (const name of [...names].sort(byName)) {
      const child = node.dirs.get(name);
      const rel = node.rel ? `${node.rel}/${name}` : name;
      const open = isOpen(rel);
      const Icon = open ? FolderOpen : Folder;
      rows.push(
        <button
          key={`d:${rel}`}
          type="button"
          aria-expanded={open}
          onClick={() => toggle(rel)}
          style={{ paddingLeft: 8 + depth * INDENT_PX }}
          className="flex h-6 w-full shrink-0 items-center gap-1 rounded-md pr-2 text-left hover:bg-accent"
        >
          <ChevronRight className={cn("size-3.5 shrink-0 text-muted-foreground", open && "rotate-90")} aria-hidden />
          <Icon className={cn("size-3.5 shrink-0", child ? "text-foreground" : "text-muted-foreground")} aria-hidden />
          <span className={cn("min-w-0 grow truncate font-mono text-xs", !child && "text-muted-foreground")}>{name}</span>
          {child && <span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{child.count}</span>}
        </button>,
      );
      if (open) rows.push(...dirRows(child ?? newDir(rel), depth + 1));
    }
    for (const { name, file } of [...node.files].sort((a, b) => byName(a.name, b.name))) rows.push(fileRow(name, file, depth));
    return rows;
  };

  return (
    <div className="flex min-h-0 grow flex-col">
      <div className="flex shrink-0 items-center gap-1.5 border-b px-2.5">
        <Search className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === "Escape" && query && (e.stopPropagation(), setQuery(""))}
          placeholder={t("pane.filesSearch")}
          aria-label={t("pane.filesSearch")}
          spellCheck={false}
          className="h-8 min-w-0 grow bg-transparent text-xs outline-hidden placeholder:text-muted-foreground"
        />
        {query && (
          <button
            type="button"
            aria-label={t("pane.filesSearchClear")}
            onClick={() => setQuery("")}
            className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X className="size-3" aria-hidden />
          </button>
        )}
      </div>
      <div role="group" aria-label={t("pane.files")} className="flex min-h-0 grow flex-col gap-px overflow-y-auto p-1.5">
        {dirRows(root, 0)}
        {outside.length > 0 && (
          <>
            <p className="m-0 px-2 pt-2 pb-0.5 text-xs text-muted-foreground">{t("pane.filesOutside")}</p>
            {outside.map((f) => fileRow(f.path.split(/[\\/]/).pop() ?? f.path, f, 0))}
          </>
        )}
        {q && shown.length === 0 && <p className="m-0 px-2 py-2 text-xs text-muted-foreground">{t("pane.filesNoMatch")}</p>}
      </div>
    </div>
  );
}
