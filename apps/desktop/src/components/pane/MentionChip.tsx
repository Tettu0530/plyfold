// "@Codex" in a message as a small block: tinted, outlined, the "@" drawn as what it names (a logo, a file). The "@"
// keeps its place in the text, so the layer behind the input stays lined up with what is typed, and copying still gives
// "@Codex". No store here: the phone's page draws it too
import { BookOpen, FileText } from "lucide-react";
import { Fragment } from "react";

import { cn } from "@/lib/utils";
import { MENTION, type MentionKind } from "./chip";

type Icon = (className: string) => React.ReactNode;

/** The text of a mention with its "@" drawn as `icon`, for a place that has the block itself. `typed`: see MentionChip */
export function MentionLabel({ icon, text, typed = false }: { icon?: Icon; text: string; typed?: boolean }) {
  if (!icon) return <>{text}</>;
  return (
    <>
      <span className={cn("relative", !typed && "mr-1")}>
        <span className="text-transparent">{text.slice(0, 1)}</span>
        <span aria-hidden className="pointer-events-none absolute inset-y-0 left-0 flex items-center">
          {icon(typed ? "size-[11px]" : "size-3")}
        </span>
      </span>
      {text.slice(1)}
    </>
  );
}

/** `icon`: none for something that is gone. `typed`: over the input, where the width of the text must not change */
export function MentionChip({ kind, icon, text, typed = false }: { kind: MentionKind; icon?: Icon; text: string; typed?: boolean }) {
  return (
    // Over the input the margin and the padding cancel out
    <span data-mention className={cn(MENTION[kind], typed ? "-mx-[3px] px-[3px]" : "box-decoration-clone px-1.5")}>
      <MentionLabel icon={icon} text={text} typed={typed} />
    </span>
  );
}

/** A file named with @, or a skill (its SKILL.md is what goes along) */
export function FileChip({ text, skill, typed }: { text: string; skill: boolean; typed?: boolean }) {
  const Kind = skill ? BookOpen : FileText;
  return <MentionChip kind={skill ? "skill" : "file"} icon={(size) => <Kind className={size} />} text={text} typed={typed} />;
}

export interface Mark {
  start: number;
  end: number;
  node: React.ReactNode;
}

/** A text with some of its parts drawn in another way. Where two overlap, the first one counts */
export function MarkedParts({ text, marks }: { text: string; marks: readonly Mark[] }) {
  const parts: React.ReactNode[] = [];
  let at = 0;
  for (const mark of [...marks].sort((a, b) => a.start - b.start)) {
    if (mark.start < at) continue;
    parts.push(text.slice(at, mark.start), <Fragment key={mark.start}>{mark.node}</Fragment>);
    at = mark.end;
  }
  return (
    <>
      {parts}
      {text.slice(at)}
    </>
  );
}
