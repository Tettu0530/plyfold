// Message actions in the transcript (copy, edit and send, send again) and the generating indicator
//
// ACP has no way to rewind the agent's history. Edit and send-again go out as new turns (earlier exchanges stay); a
// rewind starts a new session that continues from before the message, and a fork one that continues after a reply
import {
  ArrowLeftToLine,
  Check,
  Clock,
  Copy,
  FileClock,
  GitFork,
  History,
  MessageCircleQuestionMark,
  MessagesSquare,
  Pencil,
  RotateCcw,
  SendHorizontal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "@/lib/utils";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { lastConversationItemIndex, type TranscriptItem, waitingOnSubagents } from "@/state/transcript";
import { Keys } from "../Keys";
import { isSendKey, sendKeys } from "@/lib/keys";
import { COMPARE_MAX, useStore } from "@/state/store";
import { useT } from "@/i18n";
import { ProfileOption } from "../icons";

const ICON_BUTTON =
  "flex size-6 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-40";

/** Copies the text on click and swaps the icon briefly */
export function CopyButton({ text, label }: { text: string; label?: string }) {
  const t = useT();
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = setTimeout(() => setDone(false), 1500);
    return () => clearTimeout(t);
  }, [done]);
  return (
    <button
      type="button"
      aria-label={done ? t("message.copied") : (label ?? t("message.copy"))}
      title={done ? t("message.copied") : (label ?? t("message.copy"))}
      onClick={() => void navigator.clipboard.writeText(text).then(() => setDone(true))}
      className={ICON_BUTTON}
    >
      {done ? <Check className="size-3.5 text-working" aria-hidden /> : <Copy className="size-3.5" aria-hidden />}
    </button>
  );
}

/** Put this text into another input (a side chat's answer into the main session's input) */
export function QuoteButton({ text, label, onQuote }: { text: string; label: string; onQuote: (text: string) => void }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={() => onQuote(text)} className={ICON_BUTTON}>
      <ArrowLeftToLine className="size-3.5" aria-hidden />
    </button>
  );
}

/** Ask about this answer in the side chat, which is a fork of the session and already has it in context */
export function AskSideButton({ text, label, onAsk }: { text: string; label: string; onAsk: (text: string) => void }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={() => onAsk(text)} className={ICON_BUTTON}>
      <MessageCircleQuestionMark className="size-3.5" aria-hidden />
    </button>
  );
}

/** Send this text to another session as its next instruction (a review finding back to the reviewed session) */
export function SendBackButton({ text, label, onSend }: { text: string; label: string; onSend: (text: string) => void }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={() => onSend(text)} className={ICON_BUTTON}>
      <SendHorizontal className="size-3.5" aria-hidden />
    </button>
  );
}

/** Actions under a message. Hidden by default; shown on hover or focus */
export function ActionRow({ align, children }: { align: "start" | "end"; children: React.ReactNode }) {
  return (
    <div
      className={cn(
        "flex gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100 has-data-[state=open]:opacity-100",
        align === "end" ? "justify-end" : "justify-start",
      )}
    >
      {children}
    </div>
  );
}

/** How a message can be rewound to: `files` is false when only the conversation can be (not a worktree session) */
export interface RewindOptions {
  files: boolean;
  onRewind: (files: boolean) => void;
}

/** Rewind to this message, after choosing whether the files go back too */
export function RewindButton({ busy, files, onRewind }: RewindOptions & { busy: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const choose = (withFiles: boolean) => {
    setOpen(false);
    onRewind(withFiles);
  };
  const choice = "flex h-7 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-40";
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("message.rewind")}
          title={busy ? t("message.rewindBusy") : t("message.rewind")}
          disabled={busy}
          className={ICON_BUTTON}
        >
          <History className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" inset="compact" className="flex w-64 flex-col gap-1">
        <p className="px-2 py-1 text-xs text-muted-foreground">{t("message.rewindHint")}</p>
        <button type="button" onClick={() => choose(false)} className={choice}>
          <MessagesSquare className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          {t("message.rewindConversation")}
        </button>
        {/* A disabled button shows no tooltip, so the reason sits on its wrapper */}
        <span title={files ? t("message.rewindFilesHint") : t("message.rewindNeedsWorktree")} className="flex">
          <button type="button" disabled={!files} onClick={() => choose(true)} className={choice}>
            <FileClock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            {t("message.rewindFiles")}
          </button>
        </span>
      </PopoverContent>
    </Popover>
  );
}

/** Fork after this reply: pick the profiles to carry on with (the session's own by default; several start a
 * comparison) and the message they are sent first */
export function ForkButton({
  busy,
  profile,
  compare,
  onFork,
}: {
  busy: boolean;
  /** The session's own profile */
  profile: string;
  /** Whether several profiles can be picked (not in a conversation, which has no worktree to compare) */
  compare: boolean;
  onFork: (profiles: string[], prompt: string) => void;
}) {
  const t = useT();
  const profiles = useStore((s) => s.profiles);
  const sendKey = useStore((s) => s.settings.send_key ?? "enter");
  const [open, setOpen] = useState(false);
  const [picks, setPicks] = useState<string[]>([profile]);
  const [prompt, setPrompt] = useState("");
  const comparing = picks.length > 1;
  const ready = picks.length > 0 && (!comparing || !!prompt.trim());
  const toggle = (name: string) =>
    setPicks((cur) => {
      if (!compare) return [name];
      if (cur.includes(name)) return cur.filter((n) => n !== name);
      return cur.length < COMPARE_MAX ? [...cur, name] : cur;
    });
  const onOpenChange = (next: boolean) => {
    // Each opening starts again from the session's own profile and no message
    if (next) {
      setPicks([profile]);
      setPrompt("");
    }
    setOpen(next);
  };
  const start = () => {
    if (!ready) return;
    setOpen(false);
    onFork(picks, prompt.trim());
  };
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button type="button" aria-label={t("message.fork")} title={busy ? t("message.forkBusy") : t("message.fork")} disabled={busy} className={ICON_BUTTON}>
          <GitFork className="size-3.5" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" inset="compact" className="flex w-72 flex-col gap-2">
        <p className="px-2 pt-1 text-xs text-muted-foreground">{t("message.forkHint")}</p>
        <div role="group" aria-label={t("message.forkProfiles")} className="flex max-h-48 flex-col gap-0.5 overflow-y-auto">
          {profiles.map((p) => {
            const picked = picks.includes(p.name);
            const full = !picked && compare && picks.length >= COMPARE_MAX;
            return (
              <button
                key={p.name}
                type="button"
                role={compare ? "checkbox" : "radio"}
                aria-checked={picked}
                disabled={full}
                onClick={() => toggle(p.name)}
                className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-40"
              >
                <span className="flex size-3.5 shrink-0 items-center justify-center">{picked && <Check className="size-3.5" aria-hidden />}</span>
                <ProfileOption profile={p} className="grow" />
                {p.name === profile && <span className="shrink-0 text-xs text-muted-foreground">{t("message.forkCurrent")}</span>}
              </button>
            );
          })}
        </div>
        {compare && <p className="px-2 text-xs text-muted-foreground">{t("message.forkProfilesHint")}</p>}
        <textarea
          aria-label={t("message.forkPrompt")}
          placeholder={comparing ? t("message.forkPromptRequired") : t("message.forkPromptOptional")}
          value={prompt}
          rows={3}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={(e) => {
            if (isSendKey(e, sendKey)) {
              e.preventDefault();
              start();
            }
          }}
          className="resize-none rounded-md border border-input bg-transparent px-2 py-1.5 leading-relaxed outline-none placeholder:text-muted-foreground focus:border-ring"
        />
        <button
          type="button"
          disabled={!ready}
          onClick={start}
          className="flex h-7 items-center justify-center gap-1.5 rounded-md bg-primary px-2 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
        >
          <GitFork className="size-3.5" aria-hidden />
          {comparing ? t("message.forkCompare") : t("message.forkStart")}
        </button>
      </PopoverContent>
    </Popover>
  );
}

export function UserActions({
  text,
  busy,
  onEdit,
  onResend,
  rewind,
}: {
  text: string;
  busy: boolean;
  onEdit: () => void;
  onResend: () => void;
  rewind?: RewindOptions;
}) {
  const t = useT();
  return (
    <ActionRow align="end">
      <CopyButton text={text} />
      {rewind && <RewindButton busy={busy} {...rewind} />}
      <button type="button" aria-label={t("message.editAndSend")} title={t("message.editAndSendHint")} disabled={busy} onClick={onEdit} className={ICON_BUTTON}>
        <Pencil className="size-3.5" aria-hidden />
      </button>
      <button type="button" aria-label={t("message.resend")} title={t("message.resendHint")} disabled={busy} onClick={onResend} className={ICON_BUTTON}>
        <RotateCcw className="size-3.5" aria-hidden />
      </button>
    </ActionRow>
  );
}

/** Inline editor for fixing and resending the user's own message */
export function EditBox({ initial, onSend, onCancel }: { initial: string; onSend: (text: string) => void; onCancel: () => void }) {
  const t = useT();
  const [text, setText] = useState(initial);
  const ref = useRef<HTMLTextAreaElement>(null);
  const sendKey = useStore((s) => s.settings.send_key ?? "enter");
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, []);
  // Resize to fit the content
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);
  const send = () => {
    if (text.trim()) onSend(text.trim());
  };
  return (
    <div className="flex w-full flex-col gap-1.5 nested-surface-2 border border-input bg-card focus-within:border-ring">
      <textarea
        ref={ref}
        aria-label={t("message.editLabel")}
        value={text}
        rows={1}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (isSendKey(e, sendKey)) {
            e.preventDefault();
            send();
          } else if (e.key === "Escape") {
            e.preventDefault();
            onCancel();
          }
        }}
        className="resize-none bg-transparent px-1 leading-relaxed outline-none"
      />
      <div className="flex items-center justify-end gap-1.5 text-xs">
        <span className="mr-auto px-1 text-muted-foreground">{t("message.sendsAsNewTurn")}</span>
        <button
          type="button"
          onClick={onCancel}
          className="flex h-6 items-center gap-1.5 rounded-md px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {t("message.cancel")}
          <Keys keys={["esc"]} />
        </button>
        <button
          type="button"
          disabled={!text.trim()}
          onClick={send}
          className="flex h-6 items-center gap-1.5 rounded-md bg-primary px-2 text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
        >
          {t("message.send")}
          <Keys keys={sendKeys(sendKey)} onPrimary />
        </button>
      </div>
    </div>
  );
}

/** Label for the generating indicator: what's happening now, based on the last thing received */
export function workingLabel(items: TranscriptItem[], quiet = false) {
  // If a tool is running in this turn, show "running" whatever arrived last
  for (let i = items.length - 1; i >= 0 && items[i].kind !== "user" && items[i].kind !== "session_received"; i--) {
    const it = items[i];
    if (it.kind === "tool" && (it.status === "pending" || it.status === "in_progress")) return "message.running";
  }
  // The main agent is idle while its subagents work: say so instead of "thinking"
  if (waitingOnSubagents(items, quiet)) return "message.waitingSubagents";
  const last = items[lastConversationItemIndex(items)];
  if (!last || last.kind === "user") return "message.thinking";
  if (last.kind === "thought") return "message.thinking";
  if (last.kind === "tool") return last.status === "pending" || last.status === "in_progress" ? "message.running" : "message.thinking";
  if (last.kind === "agent") return "message.writing";
  if (last.kind === "plan") return "message.planning";
  return "message.thinking";
}

/** `resting`: the turn is open but nothing in it is moving (waiting for subagents): no shimmer, a clock instead */
export function Working({ label, resting = false }: { label: string; resting?: boolean }) {
  if (resting) {
    return (
      <span role="status" className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Clock className="size-3.5 shrink-0" aria-hidden />
        {label}
      </span>
    );
  }
  return (
    // Keyed by the label so the sweep restarts at the new width when it changes (see ToolCalls)
    <span key={label} role="status" className="shimmer text-xs">
      {label}
    </span>
  );
}
