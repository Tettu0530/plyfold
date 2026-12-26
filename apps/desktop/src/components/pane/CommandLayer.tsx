import { type MentionToken, recipientProfile } from "@/lib/sessionAddress";
import { useEffect, useRef } from "react";
import { cn } from "@/lib/utils";
import { COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP, SESSION_MENTION } from "./chip";
import { ProfileMention } from "./ProfileMention";

/**
 * Drawn behind the composer's textarea while its text starts with a whole slash command: the same text, laid out the
 * same way, with the command in blue and the command's input hint after "/name ". The textarea's own text is
 * transparent then, so typing, the caret, selection and IME input are untouched
 */
export function CommandLayer({
  text,
  head,
  ghost,
  textRef,
  recipients,
}: {
  text: string;
  /** How many leading characters are drawn in the command colour */
  head: number;
  ghost: string | null;
  textRef: React.RefObject<HTMLTextAreaElement | null>;
  /** Who the text names with @, each drawn as a mention */
  recipients: MentionToken[] | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Follow the textarea's scroll when it is taller than its box
  useEffect(() => {
    if (ref.current && textRef.current) ref.current.scrollTop = textRef.current.scrollTop;
  }, [text, textRef]);
  return (
    // A little wider than the text, so a logo at the start of a line is not cut off
    <div
      ref={ref}
      aria-hidden
      className={cn("pointer-events-none absolute -inset-x-1 inset-y-0 overflow-hidden", COMPOSER_TEXT_METRICS, COMPOSER_TEXT_WRAP, "px-1")}
    >
      {recipients ? (
        <>
          {recipients.map((r, i) => (
            <span key={r.start}>
              {text.slice(i === 0 ? 0 : recipients[i - 1].end, r.start)}
              {recipientProfile(r) !== null ? (
                <ProfileMention typed name={recipientProfile(r)!} text={text.slice(r.start, r.end)} />
              ) : (
                <span data-session-mention className={SESSION_MENTION}>
                  {text.slice(r.start, r.end)}
                </span>
              )}
            </span>
          ))}
          {text.slice(recipients[recipients.length - 1].end)}
        </>
      ) : (
        <>
          <span className="text-command">{text.slice(0, head)}</span>
          {text.slice(head)}
        </>
      )}
      {ghost && <span className="text-muted-foreground">{ghost}</span>}
    </div>
  );
}
