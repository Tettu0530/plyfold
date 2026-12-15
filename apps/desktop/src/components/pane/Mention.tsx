// @-mentions in the composer search the workspace or resolve a path directly. Picking a result
// inserts the mention and attaches the file as an ACP resource_link.
//   ↑↓ to choose, ⏎ or ⇥ to pick, esc to close.
import { FileText, Folder } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import { useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { isImeKey } from "@/lib/keys";
import type { FileHit, SessionRecord } from "@/lib/types";
import { cn } from "@/lib/utils";
import { sessionAddress } from "@/lib/sessionAddress";
import { ProviderLogo } from "../icons";

/** The "@query" being typed right before the caret, or null */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@("(?:[^"\r\n]|"")*"?|[^\s@"]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  return { start: caret - m[2].length - 1, query: m[2] };
}

/** The @token still being written at the caret: not one that names a path already picked (the caret back after a
 * quoted path, for example), which is finished */
export function activeMention(text: string, caret: number, picked?: readonly string[]): { start: number; query: string } | null {
  const at = mentionAt(text, caret);
  return at && picked?.includes(queryPath(at.query)) ? null : at;
}

// Quote paths with spaces or token delimiters. A doubled quote represents a literal quote.
const mentionToken = (path: string) => (/[\s@"]/.test(path) ? `@"${path.replaceAll('"', '""')}"` : `@${path}`);

function queryPath(query: string): string {
  return query.startsWith('"') ? query.slice(1).replace(/"$/, "").replaceAll('""', '"') : query;
}

const explicitPath = (query: string) => /^(?:["/\\]|[a-z]:|~[/\\]|\.{1,2}[/\\])/i.test(query);

/** Replace "@query" (from start to caret) with "@path" plus a space, and return the new text and the caret after the space */
export function insertMention(text: string, start: number, caret: number, path: string): { text: string; caret: number } {
  const rest = text.slice(caret);
  // Add a space after the path unless one already follows
  const mention = mentionToken(path);
  const token = /^\s/.test(rest) ? mention : `${mention} `;
  const caretAt = start + token.length + (token.endsWith(" ") ? 0 : 1);
  return { text: text.slice(0, start) + token + rest, caret: caretAt };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** "@path" as a whole token: at the start or after whitespace, and followed by whitespace or the end */
const mentionRe = (path: string, flags = "") => new RegExp(`(^|\\s)${escapeRe(mentionToken(path))}(?=\\s|$)`, flags);

/** Whether the text still mentions this path */
export function hasMention(text: string, path: string): boolean {
  return mentionRe(path).test(text);
}

/** Delete every "@path" token (and the space after it) from the text */
export function removeMention(text: string, path: string): string {
  const out = text
    .replace(mentionRe(path, "g"), "$1")
    .replace(/(^|\s) (?=\s|$)/g, "$1")
    .replace(/ {2,}/g, " ");
  // A mention at the very start leaves a leading space behind
  return /^\s/.test(text) ? out : out.replace(/^ +/, "");
}

interface Options {
  /** Directory to search (the session's worktree, or the repository for a new session) */
  root: string | null;
  text: string;
  setText: (t: string) => void;
  textRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Element the list rises from (the composer box) */
  onPick: (hit: FileHit, leading: boolean) => void;
  sessions?: readonly SessionRecord[];
  /** Where the addresses already at the start of the text end (a session picked next goes in after them) */
  recipientsEnd?: number;
  /** Sessions that are already recipients: not offered again */
  exclude?: readonly string[];
  onPickSession?: (session: SessionRecord, address: string) => void;
  /** Paths already picked (attached by their "@path"): a token naming one is finished, so nothing is offered for it */
  picked?: readonly string[];
}

type MentionHit = { kind: "session"; session: SessionRecord; address: string } | { kind: "file"; file: FileHit };

export const MENTION_DEBOUNCE_MS = 150;

export interface FileSearchResult {
  root: string | null;
  tokenStart: number;
  query: string;
  hits: FileHit[];
}

/**
 * File hits to display for the current `@query`:
 * - `fresh: true` when `result` matches the current query
 * - `fresh: false` while debouncing/searching, keeping the previous hits for the same token and path mode
 *   so the popover does not collapse and flicker on every keystroke.
 */
export function resolveFileHits(result: FileSearchResult | null, root: string | null, tokenStart: number, query: string): { hits: FileHit[]; fresh: boolean } {
  if (!result || result.root !== root || result.tokenStart !== tokenStart) {
    return { hits: [], fresh: false };
  }
  if (result.query === query) {
    return { hits: result.hits, fresh: true };
  }
  if (explicitPath(result.query) === explicitPath(query)) {
    return { hits: result.hits, fresh: false };
  }
  return { hits: [], fresh: false };
}

/**
 * Put `@address` at the start of the text, after the addresses already there, and take the `@query` being typed out of
 * where it was. A session can be chosen from an `@` anywhere in the message; its address always leads.
 */
export function placeRecipient(text: string, token: { start: number }, caret: number, recipientsEnd: number, address: string): { text: string; caret: number } {
  const before = text.slice(0, token.start);
  let after = text.slice(caret);
  // The space that followed the typed token would double the one before it
  if (before === "" || /\s$/.test(before)) after = after.replace(/^[ \t]/, "");
  const base = before + after;
  const at = token.start < recipientsEnd ? token.start : Math.min(recipientsEnd, base.length);
  const head = base.slice(0, at);
  const rest = base.slice(at);
  const lead = head === "" || /\s$/.test(head) ? "" : " ";
  const tail = /^\s/.test(rest) ? "" : " ";
  const inserted = `${lead}@${address}${tail}`;
  return { text: head + inserted + rest, caret: Math.min(token.start + inserted.length, head.length + inserted.length + rest.length) };
}

export function useMention({ root, text, setText, textRef, onPick, sessions, recipientsEnd = 0, exclude, onPickSession, picked }: Options) {
  const [caret, setCaret] = useState(0);
  const [result, setResult] = useState<FileSearchResult | null>(null);
  const [searchingKey, setSearchingKey] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  // A token the user dismissed with esc stays closed until they start a different one
  const [dismissed, setDismissed] = useState<number | null>(null);
  // Closed by a click outside the list (in the box itself, or elsewhere in the app). Unlike esc this lasts only until the
  // text or the caret changes: a click that moved the caret, or the next key typed, brings the list back
  const [hidden, setHidden] = useState(false);
  useEffect(() => setHidden(false), [text, caret]);
  const token = useMemo(() => activeMention(text, caret, picked), [text, caret, picked]);
  const tokenStart = token?.start ?? -1;
  const query = token?.query ?? "";
  const searchSessions = !!token && !!sessions?.length && !explicitPath(query);
  const searchFiles = !!root || explicitPath(query);
  const enabled = !!token && (searchFiles || searchSessions) && token.start !== dismissed && !hidden;
  const fileHits = searchFiles && token ? resolveFileHits(result, root, tokenStart, query) : { hits: [], fresh: true };
  const hits: MentionHit[] = [];
  if (searchSessions && sessions) {
    const needle = query.toLowerCase();
    const ordered = [...sessions].sort((a, b) => b.updated_at - a.updated_at);
    for (const session of ordered) {
      if (exclude?.includes(session.id)) continue;
      const address = sessionAddress(session);
      if ([address, session.title, session.profile, session.agent, session.branch].some((value) => value?.toLowerCase().includes(needle))) {
        hits.push({ kind: "session", session, address });
      }
    }
  }
  if (searchFiles) hits.push(...fileHits.hits.map((file): MentionHit => ({ kind: "file", file })));
  const loaded = !searchFiles || !inTauri || fileHits.fresh;
  const stale = searchFiles && inTauri && !fileHits.fresh && fileHits.hits.length > 0;
  const searchKey = enabled && searchFiles && inTauri ? `${root ?? ""}\0${tokenStart}\0${query}` : null;
  const searching = searchKey !== null && searchingKey === searchKey;
  // Delay opening an empty file-only popover until the debounce fires or results arrive, avoiding a brief loading flash
  const open = enabled && (hits.length > 0 || loaded || searching);
  useEffect(() => setActive(0), [query]);

  // Search while the token changes (debounced so fast typing doesn't spam searches or flicker the popover)
  useEffect(() => {
    if (!searchKey || !token) return;
    let alive = true;
    const start = token.start;
    const receive = (nextHits: FileHit[]) => {
      if (!alive) return;
      setSearchingKey(null);
      setResult({ root, tokenStart: start, query, hits: nextHits });
    };
    const timer = setTimeout(() => {
      if (!alive) return;
      setSearchingKey(searchKey);
      void api.searchFiles(root, queryPath(query), explicitPath(query)).then(receive, () => receive([]));
    }, MENTION_DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [searchKey, root, query, token]);

  useEffect(() => {
    if (dismissed !== null && token?.start !== dismissed) setDismissed(null);
  }, [token, dismissed]);

  const pick = (hit: MentionHit) => {
    if (!token) return;
    const directory = hit.kind === "file" && hit.file.directory;
    const address = hit.kind === "session" ? hit.address : hit.file.path;
    const path = directory ? `${address}/` : address;
    const prefix = mentionToken(path);
    const next =
      hit.kind === "session"
        ? placeRecipient(text, token, caret, recipientsEnd, address)
        : directory
          ? { text: text.slice(0, token.start) + prefix + text.slice(caret), caret: token.start + prefix.length - (prefix.startsWith('@"') ? 1 : 0) }
          : insertMention(text, token.start, caret, path);
    setText(next.text);
    if (hit.kind === "session") onPickSession?.(hit.session, hit.address);
    else if (!directory) onPick(hit.file, !text.slice(0, token.start).trim());
    // Put the caret after the inserted path once React has applied the new text
    requestAnimationFrame(() => {
      const el = textRef.current;
      if (!el) return;
      el.focus({ preventScroll: true });
      el.setSelectionRange(next.caret, next.caret);
      setCaret(next.caret);
    });
  };

  /** Call first in the textarea's onKeyDown; returns true when the key was used by the list */
  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!enabled || isImeKey(e)) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      setDismissed(token!.start);
      return true;
    }
    const accept = (e.key === "Enter" || e.key === "Tab") && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey;
    if (!open || hits.length === 0) {
      if (!loaded && explicitPath(query) && accept) {
        e.preventDefault();
        return true;
      }
      return false;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => (a + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length);
      return true;
    }
    if (accept) {
      const chosen = hits[Math.min(active, hits.length - 1)];
      // Never auto-accept a stale file hit while the new query is still debouncing/loading
      if (chosen.kind === "file" && !loaded) {
        if (explicitPath(query)) {
          e.preventDefault();
          return true;
        }
        return false;
      }
      e.preventDefault();
      pick(chosen);
      return true;
    }
    return false;
  };

  /** Keep track of the caret (typing, clicking and arrow keys all move it) */
  const syncCaret = () => setCaret(textRef.current?.selectionStart ?? 0);

  return {
    open,
    hits,
    loaded,
    stale,
    active,
    setActive,
    pick,
    onKeyDown,
    syncCaret,
    dismiss: () => setHidden(true),
    /** Esc: closed for this token until a different one is started */
    escape: () => token && setDismissed(token.start),
  };
}

export type MentionState = ReturnType<typeof useMention>;

const separatorAt = (p: string) => Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
const dirOf = (p: string) => p.slice(0, Math.max(0, separatorAt(p)));
const nameOf = (p: string) => p.slice(separatorAt(p) + 1);

/** The list itself. Rendered next to the composer; anchored to the composer box */
export function MentionMenu({ m, boxRef }: { m: MentionState; boxRef: React.RefObject<HTMLElement | null> }) {
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-row="${m.active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [m.active]);
  return (
    <Popover open={m.open} onOpenChange={(o) => !o && m.dismiss()}>
      <PopoverAnchor virtualRef={boxRef as React.RefObject<HTMLElement>} />
      <PopoverContent
        inset="compact"
        side="top"
        align="start"
        sideOffset={6}
        onEscapeKeyDown={() => m.escape()}
        // Keep typing in the composer while the list is open
        onOpenAutoFocus={(e) => e.preventDefault()}
        onCloseAutoFocus={(e) => e.preventDefault()}
        className={cn("z-[58] flex w-[min(28rem,var(--radix-popper-anchor-width))] flex-col")}
      >
        <div ref={listRef} role="listbox" aria-label={t("composer.mentionSuggestions")} className="max-h-64 overflow-y-auto">
          {m.hits.map((h, i) => {
            const Icon = h.kind === "file" && h.file.directory ? Folder : FileText;
            const heading = i === 0 || m.hits[i - 1].kind !== h.kind;
            return (
              <div key={h.kind === "session" ? `session:${h.session.id}` : `file:${h.file.path}`} role="presentation">
                {heading && (
                  <div aria-hidden className="px-1.5 pt-0.5 pb-1 text-xs font-medium text-muted-foreground">
                    {t(h.kind === "session" ? "composer.mentionSessions" : "composer.mentionLabel")}
                  </div>
                )}
                <button
                  type="button"
                  role="option"
                  aria-label={h.kind === "session" ? t("composer.mentionSession", { title: h.session.title, profile: h.session.profile }) : undefined}
                  aria-selected={i === m.active}
                  data-row={i}
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseMove={() => m.setActive(i)}
                  onClick={() => m.pick(h)}
                  className={cn(
                    "flex h-7 w-full items-center gap-2 rounded-md px-1.5 text-left transition-opacity",
                    i === m.active && "bg-accent",
                    h.kind === "file" && m.stale && "opacity-60",
                  )}
                >
                  {h.kind === "session" ? (
                    <>
                      <ProviderLogo agent={h.session.agent} className="size-3.5 shrink-0" />
                      <span className="min-w-0 truncate text-xs font-medium">{h.session.title}</span>
                      <span className="shrink-0 truncate text-xs text-muted-foreground">{h.session.profile}</span>
                      {h.session.branch && <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{h.session.branch}</span>}
                    </>
                  ) : (
                    <>
                      <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="shrink-0 font-mono text-xs">{nameOf(h.file.path)}</span>
                      <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">{dirOf(h.file.path)}</span>
                    </>
                  )}
                </button>
              </div>
            );
          })}
          {m.hits.length === 0 && (
            <p className="m-0 px-1.5 py-1 text-xs text-muted-foreground">{t(m.loaded ? "composer.mentionEmpty" : "composer.mentionLoading")}</p>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
