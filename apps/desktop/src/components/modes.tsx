// How permission modes look and are called. Free of the app's store, so the phone's page (src/remote) uses it too
import { FilePen, Hand, ListChecks, PencilLine, Repeat, ShieldOff, type LucideIcon } from "lucide-react";

import { t, type MessageKey } from "@/i18n";
import { cn } from "@/lib/utils";

const MODE_ICONS: Record<string, LucideIcon> = {
  default: Hand,
  acceptEdits: FilePen,
  plan: ListChecks,
  auto: Repeat,
  bypassPermissions: ShieldOff,
  "workspace-write": PencilLine,
  "agent-full-access": ShieldOff,
  // Antigravity
  autoEdit: FilePen,
  auto_edit: FilePen,
  yolo: ShieldOff,
};

export function ModeIcon({ mode, className }: { mode: string | null; className?: string }) {
  const Icon = (mode && MODE_ICONS[mode]) || PencilLine;
  return <Icon aria-hidden className={cn("size-3 shrink-0", className)} />;
}

/** Display names for modes (agent-reported id -> dictionary key). Unknown modes show the raw id */
const MODE_LABELS: Record<string, MessageKey> = {
  // Claude Code
  default: "status.modeDefault",
  acceptEdits: "status.modeAcceptEdits",
  plan: "status.modePlan",
  auto: "status.modeAuto",
  bypassPermissions: "status.modeBypassPermissions",
  // Codex
  "read-only": "status.modeReadOnly",
  "workspace-write": "status.modeWorkspaceWrite",
  agent: "status.modeAgent",
  "agent-full-access": "status.modeAgentFullAccess",
  // OpenCode
  build: "status.modeBuild",
  // Antigravity: the same two as Claude Code's accept edits and bypass permissions
  autoEdit: "status.modeAcceptEdits",
  auto_edit: "status.modeAcceptEdits",
  accept_edits: "status.modeAcceptEdits",
  yolo: "status.modeBypassPermissions",
};

/** A mode id nobody named in the dictionary, made readable: `some_mode` and `someMode` read "Some mode" */
const readable = (id: string) => {
  const words = id
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export const modeLabel = (mode: string | null) => (mode ? (MODE_LABELS[mode] ? t(MODE_LABELS[mode]) : readable(mode)) : "");

export const isDangerMode = (mode: string | null) => mode === "bypassPermissions" || mode === "agent-full-access" || mode === "yolo";
