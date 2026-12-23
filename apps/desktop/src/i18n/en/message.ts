// pane/MessageActions.tsx (message actions, edit box, generating indicator)
import type { message as source } from "../ja/message";

export const message: Record<keyof typeof source, string> = {
  copy: "Copy",
  copied: "Copied",
  editAndSend: "Edit and send",
  editAndSendHint: "Edit and send (starts a new turn)",
  resend: "Send again",
  resendHint: "Send again (starts a new turn)",
  editLabel: "Edit message",
  sendsAsNewTurn: "Sends as a new turn",
  cancel: "Cancel",
  send: "Send",
  running: "Running",
  thinking: "Thinking",
  writing: "Writing",
  planning: "Planning",
  waitingSubagents: "Waiting for subagents",
  rewind: "Rewind to here",
  rewindHint: "A new session continues from just before this message. The original session stays as it is.",
  rewindConversation: "Conversation only",
  rewindFiles: "Conversation and files",
  rewindFilesHint: "Resets the worktree's files to how they were before this message too",
  rewindNeedsWorktree: "Files can only be rewound in a worktree session",
  rewindBusy: "Rewind once the turn ends",
};
