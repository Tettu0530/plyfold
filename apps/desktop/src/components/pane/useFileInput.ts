// A text box that takes files without the composer's frame: pasted, dropped, picked with the attach key, or named with @
import { useEffect, useMemo } from "react";

import type { Attached } from "@/lib/attachments";
import { removeMention } from "@/lib/mention";
import { useAttachments } from "./Attachments";
import { useMention } from "./Mention";

export function useFileInput({
  scope,
  root,
  text,
  setText,
  textRef,
  initialItems,
}: {
  /** The pane the attach key belongs to */
  scope?: string;
  /** Where @ looks for files */
  root: string | null;
  text: string;
  setText: (text: string) => void;
  textRef: React.RefObject<HTMLTextAreaElement | null>;
  initialItems?: Attached[];
}) {
  const att = useAttachments({ scope, initialItems, onMentionRemoved: (path) => setText(removeMention(text, path)) });
  const picked = useMemo(() => att.items.flatMap((a) => (a.mention ? [a.mention] : [])), [att.items]);
  const mention = useMention({ root, text, setText, textRef, onPick: (h) => att.addMention(h.abs, h.path), picked });
  // A chip added with @ goes when its "@path" is deleted
  useEffect(() => {
    att.syncMentions(text);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [text]);
  return { att, mention };
}
