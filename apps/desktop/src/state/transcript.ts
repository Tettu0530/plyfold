// Builds a session's conversation from engine events (or the saved log). Pure functions only

export {
  type DiffPreview,
  type QuestionStatus,
  type QuestionEntry,
  type QuestionCallItem,
  type SubagentCallItem,
  type SubagentHandbackStatus,
  type SubagentHandbackItem,
  type SubagentAwaitedTask,
  type SubagentEventItem,
  type HistorySubagent,
  type TranscriptItem,
  type ShellRun,
  type ToolCall,
  type PendingPermission,
  type BackgroundTaskOutcome,
  type BackgroundTaskResult,
  type BackgroundTask,
  isBackgroundTaskOutcome,
  type Transcript,
  emptyTranscript,
  type TurnChanges,
  INTERRUPTED,
} from "./transcript/types";
export { sessionMessageText, waitingOnSubagents, lastConversationItemIndex } from "./transcript/items";
export { keptDiff, capOutput } from "./transcript/tools";
export { recordFormRequested, recordFormResolved, cancelPendingQuestions, reconcilePendingForms } from "./transcript/questions";
export {
  canonicalSubagentId,
  syncParentSubagentCard,
  applySubagentPromptMessage,
  applySubagentHandbackMessage,
  applySubagentWaitingEvent,
  interruptSubagentCalls,
  applySubagentSpawnedToChild,
} from "./transcript/subagents";
export { promptItem, beginTurn, endTurn, addNotice, addShell, updateShell } from "./transcript/turns";
export { applyUpdate } from "./transcript/update";
export { historyReader, fromHistoryWithSubagents, fromHistory } from "./transcript/history";
