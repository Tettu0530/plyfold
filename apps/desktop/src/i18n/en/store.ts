// User-facing text from state/store.ts, state/transcript.ts, lib/lineDiff.ts
import type { store as source } from "../ja/store";

export const store: Record<keyof typeof source, string> = {
  fallbackTitle: "Session",
  notifyPermission: "Waiting for permission",
  notifyError: "Stopped with an error: {error}",
  notifyTurnEnded: "Turn ended",
  notifyWorkflowDone: "Workflow “{title}” finished",
  notifyWorkflowFailed: "Workflow “{title}” failed",
  notifyDelegateDone: "Delegated session finished its turn",
  notifyLimited: "Stopped at a usage limit",
  notifyStalled: "Stalled",
  notifyMany: "{count} notifications",
  notifyLine: "{title}: {body}",
  notifyMore: "and {count} more",
  newSessionTitle: "New session",
  skippedLines: "… {count, plural, one {# line} other {# lines}}",
  newChatTitle: "New conversation",
  startModelFailed: "Could not switch to {model}. Check the model before sending the queued prompt.",
  modelSwitchFailed: "Could not switch to {model}: {error}",
  startModeFailed: "Could not switch to {mode}. Check the permission mode before sending the queued prompt.",
  compareStartFailed: "One of the sessions started side by side could not start: {error}",
  rerunUnavailable: "This session has no worktree or first instruction, so it cannot be run again",
  rerunFailed: "Could not start the run again: {error}",
  rewindFailed: "Could not rewind: {error}",
  forkFailed: "Could not fork: {error}",
  folderNotTrusted: "The folder was not changed, because its repository is not trusted",
};
