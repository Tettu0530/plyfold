// Message actions in the transcript (copy, edit and send, send again) and the generating indicator
//
// ACP has no way to rewind the agent's history. Edit and send-again go out as new turns (earlier exchanges stay); a
// rewind starts a new session that continues from before the message, and a fork one that continues after a reply
import { useProfilesOf } from "@/state/store/links";
import {
  ArrowLeftToLine,
  Check,
  FileClock,
  GitFork,
  History,
  MessageCircleQuestionMark,
  MessagesSquare,
  Pencil,
  Reply,
  RotateCcw,
  SendHorizontal,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { POPOVER_FIT, Popover, PopoverContent, PopoverList, PopoverTrigger } from "@/components/ui/popover";
import { Keys } from "../Keys";
import { isSendKey, sendKeys } from "@/lib/keys";
import { quotable } from "@/lib/quote";
import { cn } from "@/lib/utils";
import { COMPARE_MAX, useStore } from "@/state/store";
import { useT } from "@/i18n";
import { ProfileOption } from "../icons";
import { ActionRow, CopyButton, ICON_BUTTON } from "./messageParts";

/** Put this text into another input (a side chat's answer into the main session's input) */
export function QuoteButton({ text, label, onQuote }: { text: string; label: string; onQuote: (text: string) => void }) {
  return (
    <button type="button" aria-label={label} title={label} onClick={() => onQuote(text)} className={ICON_BUTTON}>
      <ArrowLeftToLine className="size-3.5" aria-hidden />
    </button>
  );
}

/** Quote this message in the session's own input */
export function ReplyButton({ text, onReply }: { text: string; onReply: (text: string) => void }) {
  const t = useT();
  return (
    <button type="button" aria-label={t("message.reply")} title={t("message.reply")} onClick={() => onReply(quotable(text))} className={ICON_BUTTON}>
      <Reply className="size-3.5" aria-hidden />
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
  const profiles = useProfilesOf(profile);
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
      <PopoverContent align="start" inset="compact" className={cn(POPOVER_FIT, "w-72 gap-2")}>
        <p className="px-2 pt-1 text-xs text-muted-foreground">{t("message.forkHint")}</p>
        <PopoverList role="group" aria-label={t("message.forkProfiles")} className="flex max-h-48 flex-col gap-0.5">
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
                className="flex h-7 w-full shrink-0 items-center gap-2 rounded-md px-2 text-left hover:bg-accent disabled:pointer-events-none disabled:opacity-40"
              >
                <span className="flex size-3.5 shrink-0 items-center justify-center">{picked && <Check className="size-3.5" aria-hidden />}</span>
                <ProfileOption profile={p} className="grow" />
                {p.name === profile && <span className="shrink-0 text-xs text-muted-foreground">{t("message.forkCurrent")}</span>}
              </button>
            );
          })}
        </PopoverList>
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
          className="shrink-0 resize-none rounded-md border border-input bg-transparent px-2 py-1.5 leading-relaxed outline-none placeholder:text-muted-foreground focus:border-ring"
        />
        <button
          type="button"
          disabled={!ready}
          onClick={start}
          className="flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md bg-primary px-2 text-xs text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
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
  onReply,
  rewind,
}: {
  text: string;
  busy: boolean;
  onEdit: () => void;
  onResend: () => void;
  onReply?: (text: string) => void;
  rewind?: RewindOptions;
}) {
  const t = useT();
  return (
    <ActionRow align="end">
      <CopyButton text={text} />
      {onReply && <ReplyButton text={text} onReply={onReply} />}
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

export { ActionRow, CopyButton, Working, workingLabel } from "./messageParts";
