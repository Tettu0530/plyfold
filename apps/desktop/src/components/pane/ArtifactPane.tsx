// Dedicated pane for the built-in Open Artifact library and editors, independent of the general web browser pane.
// Uses an iframe so Open Artifact's official host postMessage protocol (theme sync, close, open_artifact, open_session)
// works seamlessly and HTML overlays (menus, search, modals, pane drag) never get covered or flicker.
// Reached from the browser's start page, and shown under the same h-9 bar as a web page: when embedded with `?plyfold=1`,
// Open Artifact hides its own 48px top bar while keeping its Share/Export popover, comments, and dialogs active,
// bridging state and commands to this unified bar.
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Download,
  ExternalLink,
  FolderOpen,
  History,
  LayoutGrid,
  Link2,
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

import { PLAIN_TEXT } from "@/lib/fields";
import { useLang, useT } from "@/i18n";
import { api, inTauri } from "@/lib/api";
import { isImeKey } from "@/lib/keys";
import { isMac } from "@/lib/platform";
import { artifactLibraryUrl, openArtifactLink } from "@/lib/urls";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useStore, type ArtifactPage } from "@/state/store";
import { Spinner } from "../icons";
import { MENU_ITEM } from "../SessionMenu";
import { startDrag } from "./dnd";
import { PaneMenu } from "./PaneMenu";
import { buildHostHello, parseArtifactMessage, withPlyfoldParam, type ArtifactSaveState, type ArtifactShellState } from "./artifactBridge";

/** After this long without a load event, offer reload / external browser hints */
const SLOW_MS = 8000;

export function isArtifactEditorUrl(url: string): boolean {
  return openArtifactLink(url) === "view";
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
  const { closeTab, focusPane, openInPane, setArtifactUrl } = useStore.getState();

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
    iframeRef.current?.contentWindow?.postMessage({ openArtifacts: "plyfold_cmd", ...payload }, origin);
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

  // A theme picked while the page is open
  const { scheme } = useTheme();
  const schemeRef = useRef(scheme);
  useEffect(() => {
    if (schemeRef.current === scheme) return;
    schemeRef.current = scheme;
    const origin = libraryUrl && originOf(libraryUrl);
    if (origin) iframeRef.current?.contentWindow?.postMessage(buildHostHello(true, scheme), origin);
  }, [scheme, libraryUrl]);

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
          frame.contentWindow?.postMessage(buildHostHello(true, schemeRef.current), origin);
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
          frame.contentWindow?.postMessage(buildHostHello(hasBridge, schemeRef.current), origin);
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
            closeTab(index, id);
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
          useStore.getState().newDraft(message.prompt || undefined, undefined, undefined, null);
          break;
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [closeTab, fromLibrary, id, index, libraryUrl, openInPane, setArtifactUrl]);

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
      className={cn("@container relative flex min-w-0 grow flex-col", focused && "bg-foreground/[0.01]")}
    >
      {/* The same bar as a web page's (PreviewPane): back at the left; reload, open outside and close at the right */}
      <PaneMenu slot={index}>
        <div
          onPointerDown={(e) => startDrag(e, () => ({ kind: "pane", slot: index, title: paneTitle }))}
          className="flex h-9 shrink-0 cursor-grab items-center gap-1.5 border-b pr-1.5 pl-3"
        >
          <button
            type="button"
            aria-label={inEditor ? t("pane.artifactBack") : t("pane.previewBack")}
            title={inEditor ? t("pane.artifactBack") : t("pane.previewBack")}
            onClick={inEditor ? goLibrary : () => useStore.getState().showBrowserStart(id)}
            className={ICON}
          >
            <ArrowLeft className="size-3.5" aria-hidden />
          </button>
          {!inEditor ? (
            <>
              <LayoutGrid className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 grow truncate text-sm font-medium">{t("pane.artifact")}</span>
            </>
          ) : (
            <div data-artifact-header="detail" className="flex min-w-0 grow items-center gap-1.5">
              {renaming ? (
                <input
                  ref={renameInputRef}
                  type="text"
                  {...PLAIN_TEXT}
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
                      {!loaded && <Spinner className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />}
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
                          {shell?.canManageModels && (
                            <DropdownMenu.Item className={MENU_ITEM} onSelect={() => sendCmd({ cmd: "open_models" })}>
                              <Cpu className="size-3.5 text-muted-foreground" aria-hidden />
                              {t("pane.artifactModels")}
                            </DropdownMenu.Item>
                          )}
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
                  <Spinner className="size-3 shrink-0 text-working" aria-hidden />
                  <span className="hidden truncate @[28rem]:inline">{t("pane.artifactWorking", { agent: shell.agentName })}</span>
                </span>
              )}
              {shell && <SaveStatusBadge state={shell.saveState} onRetry={() => sendCmd({ cmd: "save_now" })} />}

              <span className="grow" />
              {/* What only an artifact has: history, comments, sharing */}
              {bridged && (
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
              )}
            </div>
          )}
          <button
            type="button"
            aria-label={t("pane.previewReload")}
            title={t("pane.previewReload")}
            onClick={() => (inEditor && bridged ? sendCmd({ cmd: "refresh" }) : reload())}
            className={ICON}
          >
            <RotateCw className="size-3.5" aria-hidden />
          </button>
          <button type="button" aria-label={t("pane.previewExternal")} title={t("pane.previewExternal")} onClick={openOutside} className={ICON}>
            <ExternalLink className="size-3.5" aria-hidden />
          </button>
          <button type="button" aria-label={t("common.close")} onClick={() => closeTab(index, id)} className={ICON}>
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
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
            if (origin) iframeRef.current?.contentWindow?.postMessage(buildHostHello(true, schemeRef.current), origin);
          }}
          className="absolute inset-0 size-full border-0"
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
          <Spinner className="size-3" aria-hidden />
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

const MENU_CONTENT = "z-[80] flex min-w-52 flex-col gap-0.5 nested-surface-1 border bg-popover text-popover-foreground shadow-[0_8px_24px_var(--shadow-color)]";

const MENU_SEP = "mx-1 my-0.5 h-px bg-border";
