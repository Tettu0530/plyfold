// "@" in a message: who and what can be named, the list to pick from, and how a named one looks
import { MessageSquare } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { AgentLogo } from "@/components/agentLogo";
import { FileKindIcon } from "@/components/pane/fileIcon";
import { FileChip, type Mark, MarkedParts, MentionChip } from "@/components/pane/MentionChip";
import { useT } from "@/i18n";
import type { AttachmentPreview } from "@/lib/attachments";
import { hasMention, queryPath, sentMentions } from "@/lib/mention";
import {
  profileAddresses,
  profileInstruction,
  profileRecipientId,
  recipientMentions,
  recipientProfile,
  sessionAddress,
  type SessionRecipient,
} from "@/lib/sessionAddress";
import { useComputer } from "./computers";
import type { RemoteSession } from "./feed";
import { choices, findFiles, type Choices, type Recipients } from "./send";
import { profileName } from "./status";
import { Heading, SheetRow } from "./ui";

export type Profile = Choices["profiles"][number];

const asked = new Map<string, Promise<Profile[]>>();

/** The computer's profiles, read once */
export function useProfiles(): Profile[] {
  const computer = useComputer();
  const [profiles, setProfiles] = useState<Profile[]>([]);
  useEffect(() => {
    let gone = false;
    const answer = asked.get(computer) ?? choices(computer).then((c) => c.profiles);
    asked.set(computer, answer);
    answer.then(
      (p) => !gone && setProfiles(p),
      // Asked again next time
      () => asked.delete(computer),
    );
    return () => {
      gone = true;
    };
  }, [computer]);
  return profiles;
}

/** What a draft names. Kept beside its text */
export interface Named {
  recipients: SessionRecipient[];
  files: string[];
}

export const NOTHING: Named = { recipients: [], files: [] };

/** Those the text still names */
export const stillNamed = (text: string, named: Named): Named => ({
  recipients: named.recipients.filter((r) => recipientMentions(text, [r])),
  files: named.files.filter((f) => hasMention(text, f)),
});

/** What is sent for a text: the addresses leading it are taken off, and say who it goes to */
export function addressed(text: string, named: Named): { text: string; files: string[]; to: Recipients | null } {
  const { recipients, files } = stillNamed(text, named);
  if (recipients.length === 0) return { text, files, to: null };
  const body = text.slice(recipientMentions(text, recipients)?.leadEnd ?? 0).trim();
  const profiles = recipients.flatMap((r) => {
    const name = recipientProfile(r);
    return name === null ? [] : [{ name, address: r.address }];
  });
  if (profiles.length === 0) return { text: body, files, to: { kind: "session", session: recipients[0].id } };
  return { text: body && profileInstruction(text, recipients, body), files, to: { kind: "profiles", profiles } };
}

export type Pick = { kind: "recipient"; recipient: SessionRecipient } | { kind: "file"; path: string };

const SHOWN = 5;
const WAIT_MS = 150;

/** What fits the "@query" being typed, above the message box */
export function MentionList({
  query,
  session,
  sessions,
  profiles,
  named,
  onPick,
}: {
  query: string;
  session: RemoteSession;
  sessions: RemoteSession[];
  profiles: Profile[];
  named: Named;
  onPick: (pick: Pick) => void;
}) {
  const t = useT();
  const q = queryPath(query).toLowerCase();
  const [files, setFiles] = useState<string[] | null>(null);
  const computer = useComputer();
  const latest = useRef(0);
  useEffect(() => {
    if (!session.folder) return;
    const mine = ++latest.current;
    const timer = setTimeout(() => {
      findFiles(computer, session.id, queryPath(query))
        .catch(() => [])
        .then((found) => latest.current === mine && setFiles(found));
    }, WAIT_MS);
    return () => clearTimeout(timer);
  }, [computer, query, session.id, session.folder]);

  // One message goes to one session, or to any number of profiles
  const toSession = named.recipients.some((r) => recipientProfile(r) === null);
  const toProfiles = named.recipients.length > 0 && !toSession;
  const fits = (...texts: string[]) => texts.some((x) => x.toLowerCase().includes(q));
  const byProfile = toSession
    ? []
    : profileAddresses(profiles, (p) => profileName({ ...p, profile: p.name })).filter(
        ({ profile, address }) => fits(address, profile.name) && !named.recipients.some((r) => r.address === address),
      );
  const bySession =
    toSession || toProfiles
      ? []
      : sessions
          .filter((s) => s.id !== session.id && fits(s.title, sessionAddress(s)))
          .sort((a, b) => b.updated_at - a.updated_at)
          .slice(0, SHOWN);
  const found = files ?? [];
  const nothing = byProfile.length + bySession.length + found.length === 0;
  return (
    <div className="mx-3 mb-1 max-h-64 shrink overflow-y-auto overscroll-contain rounded-lg border bg-popover p-1 text-popover-foreground shadow-md">
      {byProfile.length > 0 && <Heading>{t("composer.mentionProfiles")}</Heading>}
      {byProfile.map(({ profile, address }) => (
        <SheetRow
          key={profile.name}
          icon={<AgentLogo agent={profile.agent} />}
          label={profileName({ ...profile, profile: profile.name })}
          onClick={() => onPick({ kind: "recipient", recipient: { id: profileRecipientId(profile.name), address } })}
        />
      ))}
      {bySession.length > 0 && <Heading>{t("composer.mentionSessions")}</Heading>}
      {bySession.map((s) => (
        <SheetRow
          key={s.id}
          icon={<AgentLogo agent={s.agent} />}
          label={s.title}
          onClick={() => onPick({ kind: "recipient", recipient: { id: s.id, address: sessionAddress(s) } })}
        />
      ))}
      {found.length > 0 && <Heading>{t("composer.mentionLabel")}</Heading>}
      {found.map((path) => (
        <SheetRow
          key={path}
          icon={<FileKindIcon path={path} className="size-3.5 shrink-0" />}
          label={<span className="font-mono text-xs">{path}</span>}
          onClick={() => onPick({ kind: "file", path })}
        />
      ))}
      {nothing && (
        <p className="px-2 py-2.5 text-xs text-muted-foreground">{t(session.folder && files === null ? "composer.mentionLoading" : "composer.mentionEmpty")}</p>
      )}
    </div>
  );
}

/** Who a message being written goes to, and the files it names */
export function Mentioned({ named, profiles, sessions }: { named: Named; profiles: Profile[]; sessions: RemoteSession[] }) {
  if (named.recipients.length + named.files.length === 0) return null;
  const chip = "flex max-w-full min-w-0 items-center gap-1.5 rounded-md bg-muted px-1.5 py-0.5";
  return (
    <ul className="flex flex-wrap gap-1 px-1.5 pt-1 pb-0.5 text-xs">
      {named.recipients.map((r) => {
        const profile = recipientProfile(r);
        const agent = profile === null ? sessions.find((s) => s.id === r.id)?.agent : profiles.find((p) => p.name === profile)?.agent;
        return (
          <li key={r.id} className={chip}>
            {agent && <AgentLogo agent={agent} className="size-3" />}
            <span className="truncate">{r.address}</span>
          </li>
        );
      })}
      {named.files.map((path) => (
        <li key={path} className={chip}>
          <FileKindIcon path={path} className="size-3 shrink-0" />
          <span className="truncate font-mono">{path.slice(path.lastIndexOf("/") + 1)}</span>
        </li>
      ))}
    </ul>
  );
}

export const SessionChip = ({ text }: { text: string }) => <MentionChip kind="agent" icon={(size) => <MessageSquare className={size} />} text={text} />;

/** A sent message with its command and what it names with @ marked */
export function MarkedText({
  text,
  recipients,
  attachments,
  commands,
  profiles,
}: {
  text: string;
  recipients: readonly SessionRecipient[];
  attachments: readonly AttachmentPreview[];
  commands: { name: string }[];
  profiles: Profile[];
}) {
  const marks: Mark[] = [];
  const command = /^\/(\S+)(?=\s|$)/.exec(text);
  if (command && commands.some((c) => c.name === command[1])) {
    marks.push({ start: 0, end: command[0].length, node: <span className="text-command">{command[0]}</span> });
  }
  for (const m of recipientMentions(text, recipients)?.tokens ?? []) {
    const shown = text.slice(m.start, m.end);
    const name = recipientProfile(m);
    const agent = profiles.find((p) => p.name === name)?.agent;
    marks.push({
      ...m,
      node:
        name === null ? (
          <SessionChip text={shown} />
        ) : (
          <MentionChip kind="agent" icon={agent ? (size) => <AgentLogo agent={agent} className={size} /> : undefined} text={shown} />
        ),
    });
  }
  for (const f of sentMentions(text, attachments)) marks.push({ ...f, node: <FileChip skill={f.skill} text={text.slice(f.start, f.end)} /> });
  return <MarkedParts text={text} marks={marks} />;
}
