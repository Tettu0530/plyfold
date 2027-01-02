import { ArrowUp, ListPlus, Square, Terminal } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ApprovalMode, Category, ProfileSummary, SessionDetails, SessionRecord, SlashCommand } from "@/lib/types";
import { cn } from "@/lib/utils";
import { COMPOSER_PRIMARY_BUTTON, COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP } from "./chip";
import type { Attached } from "@/lib/attachments";
import { readComposerDraft, saveComposerDraft } from "@/state/composerDrafts";

import { AttachBox, useAttachments } from "./Attachments";
import { MentionMenu, useMention } from "./Mention";
import { commandAt, ghostHint, SlashMenu, useSlash } from "./Slash";
import { useAutoGrow } from "./autoGrow";
import { isImeKey, isSendKey } from "@/lib/keys";
import { useStore, type Queued } from "@/state/store";
import { api, inTauri } from "@/lib/api";
import { mergeCommands, pluginCommandAt, usePluginCommands } from "@/state/plugins";
import { recipientMentions, type SessionRecipient } from "@/lib/sessionAddress";
import { useT } from "@/i18n";
import { cdPath, cdTarget } from "@/lib/cdPath";
import { besides, plainOf } from "@/lib/computerMark";
import { removeMention, writtenMentions } from "@/lib/mention";
import { canStepPromptHistory, extractPromptHistory, INITIAL_HISTORY_STATE, stepPromptHistory, type PromptHistoryState } from "@/lib/promptHistory";
import { currentMode, modeChoices, ModelSelect, ModeSelect, option } from "./SessionOptions";
import { ContextMeter, contextShare } from "./ContextMeter";
import { MailList, QueueList } from "./WaitingMessages";
import { CommandLayer } from "./CommandLayer";
import { QuoteCard } from "./QuoteCard";
import { quoteBlock } from "@/lib/quote";

const EMPTY_QUEUE: Queued[] = [];
const EMPTY_COMMANDS: SlashCommand[] = [];
/** Plyfold's own command that opens the form for an Ultra Workflow, and a line that runs it */
const ULTRA_COMMAND = "ultra-workflow";
const ULTRA_LINE = /^\/ultra-workflow(?:\s+([\s\S]*))?$/;
const CLEAR_COMMAND = "clear";
const HANDOFF_COMMAND = "handoff";
const EMPTY_MODELS: string[] = [];

export const Composer = memo(function Composer({
  scope,
  agent,
  info,
  disabled,
  busy = false,
  placeholder,
  onSend,
  sessionRecipients,
  profileRecipients,
  ownProfile,
  onSendTo,
  onSet,
  onStop,
  queue = EMPTY_QUEUE,
  onUnqueue,
  onSendQueued,
  onShell,
  onCd,
  onUltraWorkflow,
  onReset,
  onHandoff,
  root = null,
  commands,
  noPickers = false,
  noMode = false,
  noAttachments = false,
  approvalMode,
  approvalHint,
  onApprovalMode,
}: {
  scope: string;
  agent: string;
  info: SessionDetails | null;
  disabled: boolean;
  /** Mid-turn (sending queues the message; with empty text the send button becomes stop) */
  busy?: boolean;
  placeholder: string;
  onSend: (text: string, attachments: Attached[]) => void;
  sessionRecipients?: readonly SessionRecord[];
  /** Profiles that can be given work with @ */
  profileRecipients?: readonly ProfileSummary[];
  /** The session's profile */
  ownProfile?: string;
  /** Send a message addressed to sessions or profiles: as written, and what follows the addresses. The error, if any */
  onSendTo?: (recipients: SessionRecipient[], text: string, attachments: Attached[], body: string) => Promise<string | null>;
  onSet: (c: Category, v: string) => void;
  onStop?: () => void;
  queue?: Queued[];
  onUnqueue?: (key: string) => void;
  onSendQueued?: (key: string) => void;
  /** `!command` in the input runs the command instead of sending it to the agent */
  onShell?: (command: string) => void;
  /** `/cd folder` moves the session to another folder (only for a session working in a folder directly); the error, if any */
  onCd?: (path: string) => Promise<string | null>;
  /** /ultra-workflow opens the form that starts an Ultra Workflow from this session, with what was typed after it */
  onUltraWorkflow?: (goal: string, attachments: Attached[]) => void;
  /** /clear: the agent starts over with an empty context. Resolves to why it could not, or null */
  onReset?: () => Promise<string | null>;
  /** /handoff: the same after the agent has written a note to carry over */
  onHandoff?: () => Promise<string | null>;
  /** Working directory for @-mentions (the session's worktree or repository) */
  root?: string | null;
  /** Slash commands to complete after "/" */
  commands?: SlashCommand[];
  /** Hide the model, effort and mode pickers, and ⇧⇥ (the side chat) */
  noPickers?: boolean;
  /** Hide only the mode picker and ⇧⇥ */
  noMode?: boolean;
  /** Takes no files: no attach menu, drop, pasted images or @ files (the side chat) */
  noAttachments?: boolean;
  /** Auto vs Ask approval mode toggle */
  approvalMode?: ApprovalMode;
  approvalHint?: string;
  onApprovalMode?: (mode: ApprovalMode) => void;
}) {
  const t = useT();
  // What was typed here and not sent comes back when the input shows again (another tab, a reopened pane, a restart)
  const [saved] = useState(() => readComposerDraft(scope));
  const [text, setText] = useState(saved?.text ?? "");
  // The sessions and profiles a message is addressed to: each one picked with @ and still mentioned somewhere in the text
  const [recipients, setRecipients] = useState<SessionRecipient[]>(saved?.recipients ?? []);
  const [recipientError, setRecipientError] = useState<string | null>(null);
  const [sendingToSession, setSendingToSession] = useState(false);
  const range = recipients.length ? recipientMentions(text, recipients) : null;
  const updateText = (value: string) => {
    setText(value);
    if (recipients.length) {
      const still = recipientMentions(value, recipients)?.tokens ?? [];
      const kept = recipients.filter((r) => still.some((t) => t.address === r.address));
      if (kept.length !== recipients.length) setRecipients(kept);
    }
    setRecipientError(null);
  };
  // Shell mode: typing "!" into an empty input turns it into a command line. The "!" itself is not kept
  const [shell, setShell] = useState(false);
  const shellMode = shell && !!onShell;
  // Prompt history (↑/↓): recalls sent messages or local `!command` runs while keeping the unsent draft
  const [history, setHistory] = useState<PromptHistoryState>(INITIAL_HISTORY_STATE);
  const browsingHistory = history.index !== null;
  const pendingCaret = useRef<number | null>(null);
  useEffect(() => setHistory(INITIAL_HISTORY_STATE), [scope, shellMode]);
  // A chip added with @ and its "@path" in the text are kept together: removing either removes the other
  const att = useAttachments({
    scope,
    initialItems: noAttachments ? undefined : saved?.attachments,
    disabled: noAttachments,
    onMentionRemoved: (path) =>
      setText((cur) => {
        const lead = recipients.length ? (recipientMentions(cur, recipients)?.leadEnd ?? 0) : 0;
        return cur.slice(0, lead) + removeMention(cur.slice(lead), path);
      }),
  });
  const attRef = useRef(att);
  attRef.current = att;
  // What the message replies to. Set from the conversation, so it is in the store; kept with what is typed
  const quote = useStore((s) => s.quotes[scope]);
  const { setQuote } = useStore.getState();
  useEffect(() => {
    if (saved?.quote && !useStore.getState().quotes[scope]) setQuote(scope, saved.quote);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => saveComposerDraft(scope, { text, recipients, attachments: att.items, quote }), [scope, text, recipients, att.items, quote]);
  const sendKey = useStore((s) => s.settings.send_key ?? "enter");
  const steer = useStore((s) => s.settings.steer_while_working !== false) && !!info?.supports_steering;
  const textRef = useAutoGrow(text);
  useEffect(() => {
    const pos = pendingCaret.current;
    if (pos === null) return;
    pendingCaret.current = null;
    textRef.current?.setSelectionRange(pos, pos);
  }, [text, history, textRef]);
  const pickedMentions = useMemo(() => att.items.flatMap((a) => (a.mention ? [a.mention] : [])), [att.items]);
  const mention = useMention({
    root: noAttachments ? null : root,
    agent,
    text: shellMode || sendingToSession || browsingHistory ? "" : text,
    setText: updateText,
    textRef,
    sessions: sessionRecipients,
    profiles: profileRecipients,
    own: ownProfile,
    recipients,
    onPick: (h) => att.addMention(h.abs, h.path),
    onPickRecipient: (picked) => setRecipients((cur) => (cur.some((r) => r.id === picked.id) ? cur : [...cur, picked])),
    picked: pickedMentions,
  });
  // "/" at the start lists the agent's slash commands
  // and the session's plugin commands after them
  const pluginCommands = usePluginCommands(scope);
  const cdCommand = useMemo<SlashCommand | null>(
    () => (onCd ? { name: "cd", description: t("composer.cdDescription"), hint: t("composer.cdHint"), local: true } : null),
    [onCd, t],
  );
  const ultraCommand = useMemo<SlashCommand | null>(
    () => (onUltraWorkflow ? { name: ULTRA_COMMAND, description: t("composer.ultraDescription"), hint: t("composer.ultraHint"), local: true } : null),
    [onUltraWorkflow, t],
  );
  const contextCommands = useMemo<SlashCommand[]>(
    () => [
      ...(onReset ? [{ name: CLEAR_COMMAND, description: t("composer.clearDescription"), hint: null, local: true }] : []),
      ...(onHandoff ? [{ name: HANDOFF_COMMAND, description: t("composer.handoffDescription"), hint: null, local: true }] : []),
    ],
    [onReset, onHandoff, t],
  );
  const cmds = useMemo(() => {
    const merged = mergeCommands(commands ?? info?.commands ?? EMPTY_COMMANDS, pluginCommands);
    const own = [cdCommand, ultraCommand, ...contextCommands].filter((c): c is SlashCommand => c !== null);
    return own.length
      ? mergeCommands(
          own,
          merged.filter((c) => !own.some((o) => o.name === c.name)),
        )
      : merged;
  }, [commands, info?.commands, pluginCommands, cdCommand, ultraCommand, contextCommands]);
  // Folders for what is typed after /cd, relative to the session's folder unless it is a full path
  const cdQuery = cdCommand && !shellMode ? (/^\/cd\s+(\S*)$/.exec(text)?.[1] ?? null) : null;
  const [dirs, setDirs] = useState<string[]>([]);
  useEffect(() => {
    if (cdQuery === null || !inTauri) {
      setDirs([]);
      return;
    }
    let live = true;
    const input = besides(root, cdPath(cdQuery, root));
    const timer = setTimeout(() => {
      void api
        .completeDirs(input)
        .then((found) => live && setDirs(found.map((d) => `${plainOf(d.path)}/`)))
        .catch(() => live && setDirs([]));
    }, 80);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [cdQuery, root]);
  const supportsCompaction = useMemo(() => cmds.some((command) => command.name === "compact"), [cmds]);
  const models = useMemo(() => option(info, "model")?.choices.map((c) => c.value) ?? EMPTY_MODELS, [info]);
  const handleRemoveQueued = useCallback((k: string) => onUnqueue?.(k), [onUnqueue]);
  const handleSendQueued = useCallback((key: string) => onSendQueued?.(key), [onSendQueued]);
  const handleCompact = useCallback(() => onSend("/compact", []), [onSend]);
  const runContext = useCallback(
    (name: string) => {
      const run = name === CLEAR_COMMAND ? onReset : name === HANDOFF_COMMAND ? onHandoff : undefined;
      if (!run) return false;
      setRecipientError(null);
      void run().then(setRecipientError);
      return true;
    },
    [onReset, onHandoff],
  );
  const handleHandoff = useCallback(() => void runContext(HANDOFF_COMMAND), [runContext]);
  const runLocal = useCallback(
    (c: SlashCommand, rest: string) => {
      if (!c.local || c.name !== ULTRA_COMMAND || !onUltraWorkflow) return false;
      onUltraWorkflow(rest, attRef.current.items);
      attRef.current.clear();
      return true;
    },
    [onUltraWorkflow],
  );
  const slash = useSlash({ commands: cmds, models, dirs, text: shellMode || browsingHistory ? "" : text, setText, textRef, onRun: runLocal });
  // A whole command at the start is shown in blue, and its input hint faintly after "/name " (see CommandLayer)
  const command = shellMode ? null : commandAt(text, cmds);
  // In shell mode the command's name is coloured the same way
  const head = command ? command.name.length + 1 : shellMode ? (/^\s*\S*/.exec(text)?.[0].length ?? 0) : 0;
  const ghost = shellMode ? null : ghostHint(text, slash.caret, cmds);
  useEffect(() => {
    att.syncMentions(range ? text.slice(range.leadEnd) : text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text, range?.leadEnd]);
  // Text sent here from elsewhere (an answer from the side chat), or just a request for focus (empty text)
  const insert = useStore((s) => (s.composerInsert?.scope === scope ? s.composerInsert : null));
  useEffect(() => {
    if (!insert || useStore.getState().composerInsert !== insert) return;
    if (insert.text) {
      setHistory(INITIAL_HISTORY_STATE);
      setText((cur) => (cur.trim() ? `${cur.trimEnd()}\n\n${insert.text}` : insert.text));
    }
    textRef.current?.focus({ preventScroll: true });
    useStore.getState().insertTaken(insert.n);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insert?.n]);
  const files = shellMode ? [] : writtenMentions(text, att.items);
  // Something in the text is drawn in another way than the textarea can
  const layered = !!command || shellMode || !!range || files.length > 0;
  const typed = (range ? text.slice(range.leadEnd) : text).trim();
  const canSend = !disabled && !sendingToSession && (shellMode ? !!typed : !!typed || att.items.length > 0);
  // Mid-turn with empty text, the send button becomes stop
  const stopMode = !shellMode && busy && !text.trim() && att.items.length === 0 && !!onStop;
  const send = async () => {
    if (!canSend) return;
    if (shellMode) {
      onShell?.(text.trim());
      setHistory(INITIAL_HISTORY_STATE);
      setText("");
      setShell(false);
      return;
    }
    // /cd moves the session; nothing is sent to the agent
    const cd = cdCommand ? /^\/cd(?:\s+([\s\S]*))?$/.exec(typed) : null;
    if (cd && onCd) {
      const error = await onCd(cdTarget(cd[1] ?? "", root));
      if (error) {
        setRecipientError(error);
        return;
      }
      setHistory(INITIAL_HISTORY_STATE);
      updateText("");
      att.clear();
      return;
    }
    // /clear and /handoff are Plyfold's own, for every agent
    const own = /^\/(\S+)$/.exec(typed)?.[1];
    if (own && runContext(own)) {
      setHistory(INITIAL_HISTORY_STATE);
      updateText("");
      att.clear();
      return;
    }
    // /ultra-workflow opens its form with the goal typed after it; nothing is sent to the agent
    const ultra = ultraCommand ? ULTRA_LINE.exec(typed) : null;
    if (ultra && onUltraWorkflow) {
      onUltraWorkflow((ultra[1] ?? "").trim(), att.items);
      setHistory(INITIAL_HISTORY_STATE);
      updateText("");
      att.clear();
      return;
    }
    // A plugin command is sent as the prompt its template expands to
    let body = typed;
    const plugin = pluginCommandAt(typed, cmds);
    if (plugin) {
      try {
        body = await api.expandPluginCommand(scope, plugin.name, plugin.args);
      } catch (e) {
        setRecipientError(String(e));
        return;
      }
    }
    // A command has to start the message, so the quote waits for the next one
    const lead = quote && (plugin || !command) ? quoteBlock(quote) : "";
    if (recipients.length && range?.all && onSendTo) {
      setSendingToSession(true);
      try {
        const error = await (lead
          ? // The addresses stay in the message: after the quote, they do not lead it
            onSendTo(recipients, lead + text.trim(), att.items, lead + (body === typed ? text.trim() : body))
          : onSendTo(recipients, text, att.items, body));
        if (error) {
          setRecipientError(error);
          return;
        }
      } catch {
        setRecipientError(t("composer.sessionRecipientUnavailable"));
        return;
      } finally {
        setSendingToSession(false);
      }
    } else onSend(lead + body, att.items);
    if (lead) setQuote(scope, null);
    setHistory(INITIAL_HISTORY_STATE);
    updateText("");
    att.clear();
  };
  const modes = noPickers || noMode || info?.mode_locked ? [] : modeChoices(info);
  const mode = currentMode(info);
  const ctxPct = contextShare(info);

  return (
    // Same width as the conversation above in a wide pane (its edges line up with the messages, as in a narrow one)
    <div data-session-composer className="flex shrink-0 flex-col gap-1 px-[max(0.75rem,calc((100%_-_53rem)/2))] pb-1.5">
      <MailList scope={scope} busy={busy} />
      <QueueList
        scope={scope}
        items={queue}
        busy={busy}
        steer={steer}
        root={noAttachments ? null : root}
        agent={agent}
        sessions={sessionRecipients}
        profiles={profileRecipients}
        ownProfile={ownProfile}
        onRemove={handleRemoveQueued}
        onSendNow={handleSendQueued}
      />
      <MentionMenu m={mention} boxRef={att.boxRef} />
      <SlashMenu m={slash} boxRef={att.boxRef} />
      {recipientError && (
        <p role="alert" className="px-1 text-xs text-error">
          {recipientError}
        </p>
      )}
      <AttachBox
        att={att}
        head={quote && !shellMode && <QuoteCard quote={quote} onRemove={() => setQuote(scope, null)} className="mx-2 mt-2" />}
        lead={
          shellMode ? (
            <button
              type="button"
              aria-label={t("composer.shellMode")}
              title={t("composer.shellModeHint")}
              onClick={() => {
                setShell(false);
                textRef.current?.focus({ preventScroll: true });
              }}
              className="flex h-7 shrink-0 items-center gap-1 rounded-lg px-1.5 text-xs text-command hover:bg-accent"
            >
              <Terminal className="size-4" aria-hidden />
              <span className="hidden @[24rem]:inline">{t("composer.shellMode")}</span>
            </button>
          ) : undefined
        }
        tools={
          !noMode &&
          (approvalMode || !noPickers) && (
            <ModeSelect info={info} onSet={onSet} approvalMode={approvalMode} approvalHint={approvalHint} onApprovalMode={onApprovalMode} compact />
          )
        }
        actions={
          <>
            {info && ctxPct != null && (
              <ContextMeter
                info={info}
                pct={ctxPct}
                session={scope}
                onCompact={supportsCompaction ? handleCompact : undefined}
                onHandoff={onHandoff ? handleHandoff : undefined}
                compactDisabled={disabled || busy}
              />
            )}
            {/* The side chat keeps the main session's model and effort: changing them would drop the prompt cache it shares */}
            {!noPickers && <ModelSelect agent={agent} profile={ownProfile} info={info} onSet={onSet} align="end" />}
            {stopMode ? (
              <button type="button" aria-label={t("composer.stopEsc")} title={t("composer.stopEsc")} onClick={onStop} className={COMPOSER_PRIMARY_BUTTON}>
                <Square className="size-3 fill-current" aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                aria-label={busy && !range ? t("composer.addToQueue") : t("composer.send")}
                title={busy && !range ? t(steer && !command ? "composer.addFollowupHint" : "composer.addToQueueHint") : undefined}
                disabled={!canSend}
                onClick={() => void send()}
                className={COMPOSER_PRIMARY_BUTTON}
              >
                {busy && !range ? <ListPlus className="size-3.5" aria-hidden /> : <ArrowUp className="size-3.5" aria-hidden />}
              </button>
            )}
          </>
        }
      >
        <div className="relative flex min-h-0 min-w-0 grow">
          {layered && <CommandLayer text={text} head={head} ghost={command ? ghost : null} textRef={textRef} recipients={range?.tokens} files={files} />}
          <textarea
            ref={textRef}
            aria-label={t("composer.message")}
            rows={1}
            wrap="soft"
            value={text}
            readOnly={sendingToSession}
            placeholder={shellMode ? t("composer.shellPlaceholder") : placeholder}
            onChange={(e) => {
              const value = e.target.value;
              if (browsingHistory) setHistory(INITIAL_HISTORY_STATE);
              if (onShell && !shell && text === "" && value.startsWith("!")) {
                setShell(true);
                setText(value.slice(1));
              } else updateText(value);
              mention.syncCaret();
              slash.syncCaret();
            }}
            onSelect={() => {
              mention.syncCaret();
              slash.syncCaret();
            }}
            onKeyDown={(e) => {
              // The @-mention list takes ↑↓, ⏎, ⇥ and esc while it is open
              if (mention.onKeyDown(e) || slash.onKeyDown(e)) return;
              if (shellMode && !isImeKey(e) && (e.key === "Escape" || (e.key === "Backspace" && text === ""))) {
                // Back to a normal message
                e.preventDefault();
                setShell(false);
              } else if (isSendKey(e, sendKey)) {
                e.preventDefault();
                void send();
              } else if (e.key === "Escape" && busy && onStop && !isImeKey(e)) {
                // While working, esc interrupts (same as Claude Code)
                e.preventDefault();
                onStop();
              } else if (e.key === "Escape" && browsingHistory && !isImeKey(e)) {
                e.preventDefault();
                pendingCaret.current = history.draft.length;
                setHistory(INITIAL_HISTORY_STATE);
                updateText(history.draft);
              } else if (
                (e.key === "ArrowUp" || e.key === "ArrowDown") &&
                !sendingToSession &&
                !isImeKey(e) &&
                !e.metaKey &&
                !e.ctrlKey &&
                !e.altKey &&
                !e.shiftKey
              ) {
                const direction = e.key === "ArrowUp" ? "up" : "down";
                const field = e.currentTarget;
                if (canStepPromptHistory(text, field.selectionStart, field.selectionEnd, direction, browsingHistory)) {
                  const session = useStore.getState().sessions[scope];
                  const entries = session
                    ? extractPromptHistory(session.transcript.items, shellMode ? "shell" : "user", shellMode ? undefined : session.startingPrompt)
                    : [];
                  const stepped = stepPromptHistory(entries, history, text, direction);
                  if (stepped) {
                    e.preventDefault();
                    pendingCaret.current = stepped.caret;
                    setHistory(stepped.state);
                    updateText(stepped.text);
                  }
                }
              } else if (e.key === "Tab" && e.shiftKey && approvalMode && onApprovalMode) {
                e.preventDefault();
                onApprovalMode(approvalMode === "ask" ? "auto" : "ask");
              } else if (e.key === "Tab" && e.shiftKey && modes.length > 0) {
                e.preventDefault();
                const i = mode ? modes.indexOf(mode) : -1;
                onSet("mode", modes[(i + 1) % modes.length]);
              }
            }}
            onScroll={(e) => {
              const layer = e.currentTarget.previousElementSibling as HTMLElement | null;
              if (layer) layer.scrollTop = e.currentTarget.scrollTop;
            }}
            className={cn(
              "relative min-h-0 min-w-0 w-full grow resize-none overflow-x-hidden bg-transparent outline-none placeholder:text-muted-foreground",
              COMPOSER_TEXT_METRICS,
              COMPOSER_TEXT_WRAP,
              // The layer behind draws the text while a command is recognised; the caret and selection stay here
              layered && "text-transparent caret-foreground",
            )}
          />
        </div>
      </AttachBox>
    </div>
  );
});
