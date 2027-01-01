import type { FileMention } from "@/lib/mention";
import { type MentionToken, recipientProfile } from "@/lib/sessionAddress";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP } from "./chip";
import { FileChip, type Mark, MarkedParts } from "./MentionChip";
import { ProfileMention, SessionChip } from "./ProfileMention";

const NONE: never[] = [];

/**
 * Drawn behind the composer's textarea while its text starts with a whole slash command or names something with @: the
 * same text, laid out the same way, with the command in blue, the command's input hint after "/name ", and each mention
 * as a block. The textarea's own text is transparent then, so typing, the caret, selection and IME input are untouched
 */
export function CommandLayer({
  text,
  head = 0,
  ghost = null,
  textRef,
  recipients,
  files = NONE,
}: {
  text: string;
  /** How many leading characters are drawn in the command colour */
  head?: number;
  ghost?: string | null;
  textRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Who the text names with @ */
  recipients?: readonly MentionToken[] | null;
  /** The files and skills it names with @ */
  files?: readonly FileMention[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Follow the textarea's scroll when it is taller than its box
  useEffect(() => {
    if (ref.current && textRef.current) ref.current.scrollTop = textRef.current.scrollTop;
  }, [text, textRef]);
  const marks: Mark[] = [];
  if (head > 0) marks.push({ start: 0, end: head, node: <span className="text-command">{text.slice(0, head)}</span> });
  for (const r of recipients ?? NONE) {
    const shown = text.slice(r.start, r.end);
    const profile = recipientProfile(r);
    marks.push({ ...r, node: profile !== null ? <ProfileMention typed name={profile} text={shown} /> : <SessionChip typed id={r.id} text={shown} /> });
  }
  for (const f of files) marks.push({ ...f, node: <FileChip typed skill={f.skill} text={text.slice(f.start, f.end)} /> });
  return (
    // A little wider than the text, so a block at the start of a line is not cut off
    <div
      ref={ref}
      aria-hidden
      className={cn("pointer-events-none absolute -inset-x-1 inset-y-0 overflow-hidden", COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP, "px-1")}
    >
      <MarkedParts text={text} marks={marks} />
      {ghost && <span className="text-muted-foreground">{ghost}</span>}
    </div>
  );
}
