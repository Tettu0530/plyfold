// Dedicated pane for the built-in Open Artifact library and editors, independent of the general web browser pane.
// Uses an iframe so Open Artifact's official host postMessage protocol (theme sync, close, open_artifact, open_session)
// works seamlessly and HTML overlays (menus, search, modals, pane drag) never get covered or flicker.
// Both the library view and artifact detail view share Plyfold's unified h-9 pane header: when embedded with `?plyfold=1`,
// Open Artifact hides its own 48px top bar while keeping its Share/Export popover, comments, and dialogs active,
// bridging state and commands to this unified bar.
import {
  AlertCircle,
  AppWindow,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  History,
  LayoutGrid,
  Link2,
  LoaderCircle,
  Lock,
  MessageSquare,
  MessageSquareText,
  Pencil,
  Pin,
  PinOff,
  RotateCw,
  Share2,
  Trash2,
  X,
} from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { useEffect, useRef, useState } from "react";

import { useLang, useT, type Lang } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { isImeKey } from "@/lib/keys";
import { isMac } from "@/lib/platform";
import { artifactLibraryUrl, isArtifactId, openArtifactLink } from "@/lib/urls";
import { cn } from "@/lib/utils";
import { useStore, type ArtifactPage } from "@/state/store";
import { MENU_ITEM } from "../SessionMenu";
import { startDrag } from "./dnd";
import { PaneMenu, paneHeadAnchor } from "./PaneMenu";

/** After this long without a load event, offer reload / external browser hints */
const SLOW_MS = 8000;

export function isArtifactEditorUrl(url: string): boolean {
  return openArtifactLink(url) === "view";
}

const ARTIFACT_LANG: Record<Lang, string> = { ja: "ja", en: "en", zh: "zh-CN" };

/** Append `?plyfold=1&lang=...` to local Open Artifact URLs for iframe rendering while keeping stored/external URLs clean. */
export function withPlyfoldParam(url: string, lang?: Lang): string {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    parsed.searchParams.set("plyfold", "1");
    if (lang) parsed.searchParams.set("lang", ARTIFACT_LANG[lang]);
    return parsed.href;
  } catch {
    return url;
  }
}

export interface ArtifactAction {
  id: string;
  label: string;
  disabled: boolean;
}

export interface ArtifactLibraryItem {
  id: string;
  title: string;
  typeTitle: string;
}

export interface ArtifactCommentsState {
  on: boolean;
  open: boolean;
  count: number;
  unread: boolean;
  ready: boolean;
}

export interface ArtifactOwnerState {
  session: string;
  harness: string;
  harnessTitle: string;
  live: boolean;
}

export type ArtifactSaveState = "none" | "saving" | "reconnecting" | "unsaved" | "retry" | "readonly";

export interface ArtifactShellState {
  id: string;
  title: string;
  type: string;
  pageReady: boolean;
  typeTitle: string;
  root: string;
  bytes: number | null;
  pinned: boolean;
  readOnly: boolean;
  isTypeServer: boolean;
  canRename: boolean;
  canPin: boolean;
  canDuplicate: boolean;
  canDelete: boolean;
  canExport: boolean;
  shareOpen: boolean;
  shared: boolean;
  agentName: string;
  working: boolean;
  saveState: ArtifactSaveState;
  hasHistory: boolean;
  historyReady: boolean;
  comments: ArtifactCommentsState | null;
  actions: ArtifactAction[];
  owner: ArtifactOwnerState | null;
  library: ArtifactLibraryItem[] | null;
  libraryTotal: number | null;
}

export type ArtifactMessage =
  | { kind: "home_hello" }
  | { kind: "shell_hello"; id?: string; title?: string; plyfoldChrome?: boolean }
  | { kind: "plyfold_state"; state: ArtifactShellState }
  | { kind: "open_artifact"; id: string; title?: string }
  | { kind: "close" }
  | { kind: "open_external"; url: string }
  | { kind: "open_session"; session: string }
  | { kind: "new_session"; prompt: string };

const SAVE_STATES = new Set<ArtifactSaveState>(["none", "saving", "reconnecting", "unsaved", "retry", "readonly"]);

function parseShellState(record: Record<string, unknown>): ArtifactShellState | null {
  if (typeof record.id !== "string" || !isArtifactId(record.id)) return null;
  const saveState =
    typeof record.saveState === "string" && SAVE_STATES.has(record.saveState as ArtifactSaveState) ? (record.saveState as ArtifactSaveState) : "none";

  const rawComments =
    record.comments && typeof record.comments === "object" && !Array.isArray(record.comments) ? (record.comments as Record<string, unknown>) : null;
  const comments: ArtifactCommentsState | null = rawComments
    ? {
        on: rawComments.on === true,
        open: rawComments.open === true,
        count: typeof rawComments.count === "number" && Number.isFinite(rawComments.count) ? Math.max(0, rawComments.count) : 0,
        unread: rawComments.unread === true,
        ready: rawComments.ready === true,
      }
    : null;

  const actions: ArtifactAction[] = Array.isArray(record.actions)
    ? record.actions.flatMap((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const item = entry as Record<string, unknown>;
        if (typeof item.id !== "string" || typeof item.label !== "string") return [];
        return [{ id: item.id, label: item.label, disabled: item.disabled === true }];
      })
    : [];

  const rawOwner = record.owner && typeof record.owner === "object" && !Array.isArray(record.owner) ? (record.owner as Record<string, unknown>) : null;
  const owner: ArtifactOwnerState | null =
    rawOwner && typeof rawOwner.session === "string" && rawOwner.session.length > 0
      ? {
          session: rawOwner.session,
          harness: typeof rawOwner.harness === "string" ? rawOwner.harness : "",
          harnessTitle: typeof rawOwner.harnessTitle === "string" ? rawOwner.harnessTitle : typeof rawOwner.harness === "string" ? rawOwner.harness : "",
          live: rawOwner.live === true,
        }
      : null;

  const library: ArtifactLibraryItem[] | null = Array.isArray(record.library)
    ? record.library.flatMap((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) return [];
        const item = entry as Record<string, unknown>;
        if (typeof item.id !== "string" || !isArtifactId(item.id)) return [];
        return [
          { id: item.id, title: typeof item.title === "string" ? item.title : item.id, typeTitle: typeof item.typeTitle === "string" ? item.typeTitle : "" },
        ];
      })
    : null;

  return {
    id: record.id,
    title: typeof record.title === "string" ? record.title : "",
    type: typeof record.type === "string" ? record.type : "",
    pageReady: record.pageReady === true,
    typeTitle: typeof record.typeTitle === "string" ? record.typeTitle : "",
    root: typeof record.root === "string" ? record.root : "",
    bytes: typeof record.bytes === "number" && Number.isFinite(record.bytes) ? record.bytes : null,
    pinned: record.pinned === true,
    readOnly: record.readOnly === true,
    isTypeServer: record.isTypeServer === true,
    canRename: record.canRename === true,
    canPin: record.canPin === true,
    canDuplicate: record.canDuplicate === true,
    canDelete: record.canDelete === true,
    canExport: record.canExport === true,
    shareOpen: record.shareOpen === true,
    shared: record.shared === true,
    agentName: typeof record.agentName === "string" && record.agentName.trim() ? record.agentName.trim() : "Agent",
    working: record.working === true,
    saveState,
    hasHistory: record.hasHistory === true,
    historyReady: record.historyReady === true,
    comments,
    actions,
    owner,
    library,
    libraryTotal: typeof record.libraryTotal === "number" && Number.isFinite(record.libraryTotal) ? record.libraryTotal : null,
  };
}

export function parseArtifactMessage(data: unknown): ArtifactMessage | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  switch (record.openArtifact) {
    case "home_hello":
      return { kind: "home_hello" };
    case "shell_hello":
      return {
        kind: "shell_hello",
        id: typeof record.id === "string" && isArtifactId(record.id) ? record.id : undefined,
        title: typeof record.title === "string" ? record.title : undefined,
        ...(typeof record.plyfoldChrome === "boolean" ? { plyfoldChrome: record.plyfoldChrome } : {}),
      };
    case "plyfold_state": {
      const state = parseShellState(record);
      return state ? { kind: "plyfold_state", state } : null;
    }
    case "open_artifact":
      return typeof record.id === "string" && isArtifactId(record.id)
        ? { kind: "open_artifact", id: record.id, title: typeof record.title === "string" ? record.title : undefined }
        : null;
    case "close":
      return { kind: "close" };
    case "open_external":
      return typeof record.url === "string" && /^https?:\/\//i.test(record.url) ? { kind: "open_external", url: record.url } : null;
    case "open_session":
      return typeof record.session === "string" && record.session.length > 0 ? { kind: "open_session", session: record.session } : null;
    case "new_session":
      return { kind: "new_session", prompt: typeof record.prompt === "string" ? record.prompt : "" };
    default:
      return null;
  }
}

export function buildHostHello(unifiedToolbar = true) {
  return {
    openArtifact: "host_hello" as const,
    harness: "plyfold",
    protocol: 1,
    theme: { scheme: "dark" as const },
    caps: { toolbar: unifiedToolbar, artifacts: true },
  };
}

/** Watch body classes used during pane drag / divider resize so the iframe does not swallow pointer events. */
function usePointerShield(): boolean {
  const [shielded, setShielded] = useState(false);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = () => setShielded(document.body.classList.contains("dragging") || document.body.classList.contains("resizing"));
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return shielded;
}

export function ArtifactPane({ index, id }: { index: number; id: string }) {
  const page = useStore((s) => s.artifacts[id]);
  const focused = useStore((s) => s.focusedPane === index);
  if (!page) return null;
  return <ArtifactPaneView index={index} id={id} page={page} focused={focused} />;
}

export function ArtifactPaneView({ index, id, page, focused }: { index: number; id: string; page: ArtifactPage; focused: boolean }) {
  const t = useT();
  const lang = useLang();
  const { closePane, focusPane, openInPane, setArtifactUrl } = useStore.getState();

  const iframeRef = useRef<HTMLIFrameElement>(null);
  const currentUrlRef = useRef(page.url);
  // Separate iframe src from store url so self-navigations reported via shell_hello / home_hello never reload the iframe.
  const [frameUrl, setFrameUrl] = useState(page.url);
  const [nonce, setNonce] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const [slow, setSlow] = useState(false);
  const [title, setTitle] = useState("");
  const [bridged, setBridged] = useState(false);
  const [shell, setShell] = useState<ArtifactShellState | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement>(null);
  const shielded = usePointerShield();

  const url = page.url;
  const libraryUrl = page.libraryUrl || artifactLibraryUrl(url) || url;
  const fromLibrary = page.fromLibrary;
  const inEditor = isArtifactEditorUrl(url);
  const iframeSrc = withPlyfoldParam(frameUrl, lang);
  const pageReady = shell?.pageReady === true;

  useEffect(() => {
    const frame = iframeRef.current;
    if (!inTauri || !isMac || !pageReady || !frame) return;
    // WKWebView can leave nested frames blank until their viewport changes.
    // Give the ready editor a one-pixel resize without moving the pane divider or reloading it.
    let restore = 0;
    const resize = requestAnimationFrame(() => {
      frame.style.width = "calc(100% - 1px)";
      restore = requestAnimationFrame(() => {
        frame.style.removeProperty("width");
      });
    });
    return () => {
      cancelAnimationFrame(resize);
      cancelAnimationFrame(restore);
      frame.style.removeProperty("width");
    };
  }, [iframeSrc, nonce, pageReady]);

  const originOf = (target: string): string | null => {
    try {
      return new URL(target).origin;
    } catch {
      return null;
    }
  };

  const sendCmd = (payload: Record<string, unknown>) => {
    const origin = originOf(libraryUrl);
    if (!origin) return;
    iframeRef.current?.contentWindow?.postMessage({ openArtifact: "plyfold_cmd", ...payload }, origin);
  };

  // Navigate the iframe only when the store URL changed externally (e.g. sidebar click, chat link, back to library).
  useEffect(() => {
    if (!url || url === currentUrlRef.current) return;
    currentUrlRef.current = url;
    setFrameUrl(url);
    setShell(null);
    setBridged(false);
    setRenaming(false);
    if (!isArtifactEditorUrl(url)) setTitle("");
  }, [url]);

  useEffect(() => {
    setLoaded(false);
    setSlow(false);
    const timer = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(timer);
  }, [iframeSrc, nonce]);

  useEffect(() => {
    if (!renaming) return;
    const raf = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(raf);
  }, [renaming]);

  // Clicking inside an iframe blurs the parent window; keep focusedPane in sync so shortcuts (e.g. ⌘W) target this pane.
  useEffect(() => {
    const onBlur = () => {
      if (document.activeElement === iframeRef.current) focusPane(index);
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [focusPane, index]);

  // Open Artifact host protocol: sync theme, unified top bar state, navigation, close, external links, and session links.
  useEffect(() => {
    if (!libraryUrl) return;
    const origin = originOf(libraryUrl);
    if (!origin) return;
    const onMessage = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow || event.origin !== origin) return;
      const message = parseArtifactMessage(event.data);
      if (!message) return;

      switch (message.kind) {
        case "home_hello":
          frame.contentWindow?.postMessage(buildHostHello(true), origin);
          currentUrlRef.current = libraryUrl;
          setTitle("");
          setShell(null);
          setBridged(false);
          setRenaming(false);
          setArtifactUrl(id, libraryUrl, true);
          break;
        case "shell_hello": {
          const hasBridge = message.plyfoldChrome === true;
          setBridged(hasBridge);
          frame.contentWindow?.postMessage(buildHostHello(hasBridge), origin);
          if (message.title !== undefined) setTitle(message.title);
          if (message.id) {
            const resolved = new URL(`/a/${message.id}`, libraryUrl).href;
            currentUrlRef.current = resolved;
            setArtifactUrl(id, resolved);
          }
          break;
        }
        case "plyfold_state":
          setBridged(true);
          setShell(message.state);
          if (message.state.title) setTitle(message.state.title);
          break;
        case "open_artifact": {
          const next = new URL(`/a/${message.id}`, libraryUrl).href;
          currentUrlRef.current = next;
          setShell(null);
          setBridged(false);
          setRenaming(false);
          if (message.title) setTitle(message.title);
          setFrameUrl(next);
          setArtifactUrl(id, next, true);
          break;
        }
        case "close":
          if (fromLibrary && libraryUrl) {
            currentUrlRef.current = libraryUrl;
            setTitle("");
            setShell(null);
            setBridged(false);
            setRenaming(false);
            setFrameUrl(libraryUrl);
            setArtifactUrl(id, libraryUrl, true);
          } else {
            closePane(index);
          }
          break;
        case "open_external":
          if (inTauri) void api.openUrl(message.url).catch(() => {});
          else window.open(message.url, "_blank", "noopener");
          break;
        case "open_session":
          if (useStore.getState().sessions[message.session]) void openInPane(message.session);
          break;
        case "new_session":
          useStore.getState().newDraft(message.prompt || undefined);
          break;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [closePane, fromLibrary, id, index, libraryUrl, openInPane, setArtifactUrl]);

  const effectiveTitle = shell?.title || title;
  const paneTitle = effectiveTitle || t("pane.artifact");

  const openOutside = () => {
    if (!url) return;
    if (inTauri) void api.openUrl(url).catch(() => {});
    else window.open(url, "_blank", "noopener");
  };
  const goLibrary = () => {
    if (!libraryUrl) return;
    currentUrlRef.current = libraryUrl;
    setTitle("");
    setShell(null);
    setBridged(false);
    setRenaming(false);
    setFrameUrl(libraryUrl);
    setArtifactUrl(id, libraryUrl, true);
  };
  const switchArtifact = (targetId: string, targetTitle?: string) => {
    if (!libraryUrl) return;
    const next = new URL(`/a/${encodeURIComponent(targetId)}`, libraryUrl).href;
    if (next === currentUrlRef.current) return;
    currentUrlRef.current = next;
    setShell(null);
    setBridged(false);
    setRenaming(false);
    setTitle(targetTitle ?? "");
    setFrameUrl(next);
    setArtifactUrl(id, next, fromLibrary);
  };
  const reload = () => setNonce((n) => n + 1);

  const startRename = () => {
    if (shell?.type === "docs") {
      sendCmd({ cmd: "rename" });
      return;
    }
    setRenameDraft(effectiveTitle);
    setRenaming(true);
  };
  const commitRename = () => {
    const next = renameDraft.trim();
    setRenaming(false);
    if (!next || next === effectiveTitle) return;
    setTitle(next);
    sendCmd({ cmd: "rename", title: next });
  };

  const linkedSessionId = shell?.owner?.session;
  const hasLinkedSession = useStore((s) => !!(linkedSessionId && s.sessions[linkedSessionId]));

  return (
    <section
      aria-label={effectiveTitle ? t("pane.artifactLabel", { title: effectiveTitle }) : t("pane.artifact")}
      onMouseDown={() => focusPane(index)}
      className={cn("@container relative flex min-w-0 grow flex-col", focused && "bg-white/[0.01]")}
    >
      <PaneMenu slot={index}>
        {!inEditor ? (
          <div
            ref={paneHeadAnchor(index)}
            data-artifact-header="library"
            onPointerDown={(e) => startDrag(e, () => ({ kind: "pane", slot: index, title: paneTitle }))}
            className="flex h-9 shrink-0 cursor-grab items-center gap-2 border-b pr-1.5 pl-3"
          >
            {loaded ? (
              <AppWindow className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            ) : (
              <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
            )}
            <span className="min-w-0 grow truncate font-medium">{paneTitle}</span>
            <button type="button" aria-label={t("pane.previewReload")} title={t("pane.previewReload")} onClick={reload} className={ICON}>
              <RotateCw className="size-3.5" aria-hidden />
            </button>
            <button type="button" aria-label={t("pane.previewExternal")} title={t("pane.previewExternal")} onClick={openOutside} className={ICON}>
              <ExternalLink className="size-3.5" aria-hidden />
            </button>
            <button type="button" aria-label={t("common.close")} title={t("pane.removePane")} onClick={() => closePane(index)} className={ICON}>
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        ) : (
          <div
            ref={paneHeadAnchor(index)}
            data-artifact-header="detail"
            onPointerDown={(e) => startDrag(e, () => ({ kind: "pane", slot: index, title: paneTitle }))}
            className="flex h-9 shrink-0 cursor-grab items-center gap-1.5 border-b pr-1.5 pl-2"
          >
            <button type="button" aria-label={t("pane.artifactBack")} title={t("pane.artifactBack")} onClick={goLibrary} className={ICON}>
              <ArrowLeft className="size-3.5" aria-hidden />
            </button>

            {renaming ? (
              <input
                ref={renameInputRef}
                type="text"
                value={renameDraft}
                maxLength={200}
                aria-label={t("pane.artifactRenameLabel")}
                onChange={(e) => setRenameDraft(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (isImeKey(e)) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitRename();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    setRenaming(false);
                  }
                }}
                className="h-6 w-52 max-w-[40vw] rounded-md border bg-background px-1.5 text-sm font-medium outline-none focus:border-ring"
              />
            ) : (
              <DropdownMenu.Root
                onOpenChange={(open) => {
                  if (open && bridged) sendCmd({ cmd: "refresh_library" });
                }}
              >
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    aria-label={t("pane.artifactOptions")}
                    title={shell?.typeTitle ? `${paneTitle} · ${shell.typeTitle}` : paneTitle}
                    className="flex h-6 min-w-0 max-w-full items-center gap-1 rounded-md px-1.5 text-sm font-medium hover:bg-accent data-[state=open]:bg-accent"
                  >
                    {!loaded && <LoaderCircle className="size-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />}
                    <span className="truncate">{paneTitle}</span>
                    <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content align="start" sideOffset={4} className={MENU_CONTENT}>
                    {bridged && shell?.library && shell.library.length > 0 && (
                      <>
                        <DropdownMenu.Sub>
                          <DropdownMenu.SubTrigger className={MENU_ITEM}>
                            <LayoutGrid className="size-3.5 text-muted-foreground" aria-hidden />
                            <span className="grow">{t("pane.artifactSwitch")}</span>
                            {shell.libraryTotal != null && <span className="text-xs text-muted-foreground">{shell.libraryTotal}</span>}
                            <ChevronRight className="size-3.5 text-muted-foreground" aria-hidden />
                          </DropdownMenu.SubTrigger>
                          <DropdownMenu.Portal>
                            <DropdownMenu.SubContent sideOffset={6} className={MENU_CONTENT}>
                              {shell.library.map((item) => (
                                <DropdownMenu.Item key={item.id} className={MENU_ITEM} onSelect={() => switchArtifact(item.id, item.title)}>
                                  <span className="flex size-3.5 shrink-0 items-center justify-center">
                                    {item.id === shell.id && <Check className="size-3.5 text-foreground" aria-hidden />}
                                  </span>
                                  <span className={cn("max-w-52 truncate", item.id === shell.id && "font-medium")}>{item.title}</span>
                                </DropdownMenu.Item>
                              ))}
                              <DropdownMenu.Separator className={MENU_SEP} />
                              <DropdownMenu.Item className={MENU_ITEM} onSelect={goLibrary}>
                                <LayoutGrid className="size-3.5 text-muted-foreground" aria-hidden />
                                {t("pane.artifactAll")}
                              </DropdownMenu.Item>
                            </DropdownMenu.SubContent>
                          </DropdownMenu.Portal>
                        </DropdownMenu.Sub>
                        <DropdownMenu.Separator className={MENU_SEP} />
                      </>
                    )}

                    {bridged && (
                      <>
                        <DropdownMenu.Item className={MENU_ITEM} onSelect={() => sendCmd({ cmd: "open_share" })}>
                          <Share2 className="size-3.5 text-muted-foreground" aria-hidden />
                          {t("pane.artifactShare")}
                        </DropdownMenu.Item>
                        <DropdownMenu.Item className={MENU_ITEM} disabled={!shell?.canExport} onSelect={() => sendCmd({ cmd: "open_export" })}>
                          <Download className="size-3.5 text-muted-foreground" aria-hidden />
                          {t("pane.artifactExport")}
                        </DropdownMenu.Item>
                      </>
                    )}

                    {hasLinkedSession && shell?.owner && (
                      <DropdownMenu.Item className={MENU_ITEM} onSelect={() => void openInPane(shell.owner!.session)}>
                        <MessageSquare className="size-3.5 text-muted-foreground" aria-hidden />
                        {t("pane.artifactOpenSession")}
                      </DropdownMenu.Item>
                    )}

                    {bridged && shell && shell.actions.length > 0 && (
                      <>
                        <DropdownMenu.Separator className={MENU_SEP} />
                        {shell.actions.map((action) => (
                          <DropdownMenu.Item
                            key={action.id}
                            className={MENU_ITEM}
                            disabled={action.disabled}
                            onSelect={() => sendCmd({ cmd: "editor_action", id: action.id })}
                          >
                            {action.label}
                          </DropdownMenu.Item>
                        ))}
                      </>
                    )}

                    {bridged && shell && (shell.canPin || shell.canRename || shell.canDuplicate || shell.hasHistory) && (
                      <>
                        <DropdownMenu.Separator className={MENU_SEP} />
                        {shell.canPin && (
                          <DropdownMenu.Item className={MENU_ITEM} onSelect={() => sendCmd({ cmd: "pin" })}>
                            {shell.pinned ? (
                              <PinOff className="size-3.5 text-muted-foreground" aria-hidden />
                            ) : (
                              <Pin className="size-3.5 text-muted-foreground" aria-hidden />
                            )}
                            {shell.pinned ? t("pane.artifactUnpin") : t("pane.artifactPin")}
                          </DropdownMenu.Item>
                        )}
                        {shell.canRename && (
                          <DropdownMenu.Item className={MENU_ITEM} onSelect={startRename}>
                            <Pencil className="size-3.5 text-muted-foreground" aria-hidden />
                            {t("pane.artifactRename")}
                          </DropdownMenu.Item>
                        )}
                        {shell.canDuplicate && (
                          <DropdownMenu.Item className={MENU_ITEM} onSelect={() => sendCmd({ cmd: "duplicate" })}>
                            <Copy className="size-3.5 text-muted-foreground" aria-hidden />
                            {t("pane.artifactDuplicate")}
                          </DropdownMenu.Item>
                        )}
                        {shell.hasHistory && (
                          <DropdownMenu.Item className={MENU_ITEM} disabled={!shell.historyReady} onSelect={() => sendCmd({ cmd: "history" })}>
                            <History className="size-3.5 text-muted-foreground" aria-hidden />
                            {t("pane.artifactHistory")}
                          </DropdownMenu.Item>
                        )}
                      </>
                    )}

                    <DropdownMenu.Separator className={MENU_SEP} />
                    {bridged && (
                      <DropdownMenu.Item className={MENU_ITEM} onSelect={() => sendCmd({ cmd: "copy_link" })}>
                        <Link2 className="size-3.5 text-muted-foreground" aria-hidden />
                        {t("pane.artifactCopyLink")}
                      </DropdownMenu.Item>
                    )}
                    {bridged && shell?.root && (
                      <DropdownMenu.Item className={MENU_ITEM} onSelect={() => sendCmd({ cmd: "copy_path" })}>
                        <FolderOpen className="size-3.5 text-muted-foreground" aria-hidden />
                        {t("pane.artifactCopyPath")}
                      </DropdownMenu.Item>
                    )}
                    <DropdownMenu.Item className={MENU_ITEM} onSelect={() => (bridged ? sendCmd({ cmd: "refresh" }) : reload())}>
                      <RotateCw className="size-3.5 text-muted-foreground" aria-hidden />
                      {t("pane.previewReload")}
                    </DropdownMenu.Item>
                    <DropdownMenu.Item className={MENU_ITEM} onSelect={openOutside}>
                      <ExternalLink className="size-3.5 text-muted-foreground" aria-hidden />
                      {t("pane.previewExternal")}
                    </DropdownMenu.Item>

                    {bridged && shell?.canDelete && (
                      <>
                        <DropdownMenu.Separator className={MENU_SEP} />
                        <DropdownMenu.Item className={cn(MENU_ITEM, "text-destructive")} onSelect={() => sendCmd({ cmd: "delete" })}>
                          <Trash2 className="size-3.5" aria-hidden />
                          {t("pane.artifactDelete")}
                        </DropdownMenu.Item>
                      </>
                    )}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            )}

            {/* Inline status badges (working / saving / unsaved / read-only) */}
            {shell?.working && (
              <span role="status" className="inline-flex min-w-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
                <LoaderCircle className="size-3 shrink-0 animate-spin text-working" aria-hidden />
                <span className="hidden truncate @[28rem]:inline">{t("pane.artifactWorking", { agent: shell.agentName })}</span>
              </span>
            )}
            {shell && <SaveStatusBadge state={shell.saveState} onRetry={() => sendCmd({ cmd: "save_now" })} />}

            <span className="grow" />

            {/* Right-side unified artifact actions */}
            {bridged ? (
              <>
                {shell?.hasHistory && (
                  <button
                    type="button"
                    aria-label={t("pane.artifactHistory")}
                    title={t("pane.artifactHistory")}
                    disabled={!shell.historyReady}
                    onClick={() => sendCmd({ cmd: "history" })}
                    className={ICON}
                  >
                    <History className="size-3.5" aria-hidden />
                  </button>
                )}

                {shell?.comments && (
                  <button
                    type="button"
                    aria-label={t("pane.artifactComments")}
                    title={t("pane.artifactComments")}
                    aria-pressed={shell.readOnly ? shell.comments.open : shell.comments.on}
                    disabled={!shell.comments.ready}
                    onClick={() => sendCmd({ cmd: "comments_toggle" })}
                    className={cn(ICON, "relative", (shell.readOnly ? shell.comments.open : shell.comments.on) && "bg-accent text-foreground")}
                  >
                    <MessageSquareText className="size-3.5" aria-hidden />
                    {(shell.comments.unread || (!shell.comments.on && shell.comments.count > 0)) && (
                      <span aria-hidden className="absolute top-1 right-1 size-1.5 rounded-full bg-command" />
                    )}
                  </button>
                )}

                <button
                  type="button"
                  aria-label={t("pane.artifactShare")}
                  title={shell?.shared ? `${t("pane.artifactShare")} · ${t("pane.artifactShared")}` : t("pane.artifactShare")}
                  aria-expanded={shell?.shareOpen ?? false}
                  onClick={() => sendCmd({ cmd: "open_share" })}
                  className={cn(PILL, shell?.shareOpen && "bg-accent text-foreground")}
                >
                  <Share2 className="size-3.5 shrink-0" aria-hidden />
                  <span className="hidden @[26rem]:inline">{t("pane.artifactShare")}</span>
                  {shell?.shared && <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-working" />}
                </button>
              </>
            ) : (
              <>
                <button type="button" aria-label={t("pane.previewReload")} title={t("pane.previewReload")} onClick={reload} className={ICON}>
                  <RotateCw className="size-3.5" aria-hidden />
                </button>
                <button type="button" aria-label={t("pane.previewExternal")} title={t("pane.previewExternal")} onClick={openOutside} className={ICON}>
                  <ExternalLink className="size-3.5" aria-hidden />
                </button>
              </>
            )}

            <button type="button" aria-label={t("common.close")} title={t("pane.removePane")} onClick={() => closePane(index)} className={ICON}>
              <X className="size-3.5" aria-hidden />
            </button>
          </div>
        )}
      </PaneMenu>

      <div className="relative min-h-0 grow bg-background">
        <iframe
          ref={iframeRef}
          key={`${iframeSrc}#${nonce}`}
          title={paneTitle}
          src={iframeSrc}
          allow="clipboard-read; clipboard-write"
          referrerPolicy="no-referrer"
          onLoad={() => {
            setLoaded(true);
            const origin = originOf(libraryUrl);
            if (origin) iframeRef.current?.contentWindow?.postMessage(buildHostHello(true), origin);
          }}
          className={cn("absolute inset-0 size-full border-0", shielded && "pointer-events-none")}
        />
        {!loaded && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-background text-xs text-muted-foreground">
            <p className="m-0 max-w-sm px-6 text-center">{slow ? t("pane.artifactSlow") : t("pane.previewLoading")}</p>
          </div>
        )}
      </div>
    </section>
  );
}

function SaveStatusBadge({ state, onRetry }: { state: ArtifactSaveState; onRetry: () => void }) {
  const t = useT();
  switch (state) {
    case "saving":
    case "reconnecting":
      return (
        <span role="status" className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-muted-foreground">
          <LoaderCircle className="size-3 animate-spin" aria-hidden />
          <span className="hidden @[32rem]:inline">{t(state === "saving" ? "pane.artifactSaving" : "pane.artifactReconnecting")}</span>
        </span>
      );
    case "unsaved":
      return (
        <span role="status" className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-xs text-error">
          <AlertCircle className="size-3" aria-hidden />
          <span className="hidden @[32rem]:inline">{t("pane.artifactUnsaved")}</span>
        </span>
      );
    case "retry":
      return (
        <button type="button" onClick={onRetry} className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-xs text-error hover:bg-accent">
          <AlertCircle className="size-3" aria-hidden />
          <span className="hidden @[32rem]:inline">{t("pane.artifactSaveRetry")}</span>
        </button>
      );
    case "readonly":
      return (
        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-secondary px-2 py-0.5 text-[11px] font-medium text-muted-foreground">
          <Lock className="size-3" aria-hidden />
          <span className="hidden @[30rem]:inline">{t("pane.artifactReadOnly")}</span>
        </span>
      );
    default:
      return null;
  }
}

const ICON =
  "flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40";

const PILL =
  "flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40";

const MENU_CONTENT = "z-[80] flex min-w-52 flex-col gap-0.5 rounded-[10px] border bg-popover p-1 text-popover-foreground shadow-[0_8px_24px_rgba(0,0,0,.45)]";

const MENU_SEP = "mx-1 my-0.5 h-px bg-border";
