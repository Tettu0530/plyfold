// Applying one ACP update to a conversation, live or while rebuilding it from the log

import type { AcpUpdate } from "@/lib/types";
import { previewsOfPrompt } from "@/lib/attachments";
import { isBackgroundTaskOutcome, type SubagentCallItem, type ToolCall, type Transcript, type TranscriptItem } from "./types";
import {
  canonicalSubagentId,
  findSubagentIndex,
  isSubagentHandbackTool,
  mergeSubagentCall,
  mergeSubagentHandback,
  mergeSubagentSpawned,
  mergeSubagentStateUpdate,
  subagentToolKey,
} from "./subagents";
import { addPromptBlocks, attachTurnChanges, beginTurn, finishTurn, parseTurnChanges } from "./turns";
import { appendItem, appendText, replaceItem, sessionMessageText, str, text } from "./items";
import { recordBackgroundResult, updateBackgroundTask } from "./backgroundTasks";
import { isQuestionToolUpdate, mergeQuestionTool } from "./questions";
import { mergeTool } from "./tools";

export function rebuildHistoryTools(items: TranscriptItem[], historyTools: Map<string, number>) {
  historyTools.clear();
  items.forEach((item, index) => {
    if (item.kind === "tool") historyTools.set(item.id, index);
    else if (item.kind === "subagent_handback") historyTools.set(item.id, index);
    else if (item.kind === "question" && item.toolCallId) historyTools.set(item.toolCallId, index);
    else if (item.kind === "subagent") historyTools.set(subagentToolKey(item.subagentId), index);
  });
}

/**
 * now is the event time (ms). When rebuilding from the log, pass the logged time.
 * `mutateItems`: when true, `t.items` is already a fresh array owned by the current batch and may be updated in place.
 */
export function applyUpdate(t: Transcript, update: AcpUpdate, now: number | null = Date.now(), mutateItems = false): Transcript {
  return reduceUpdate(t, update, now, undefined, mutateItems);
}

export function reduceUpdate(t: Transcript, update: AcpUpdate, now: number | null, historyTools?: Map<string, number>, mutateItems = false): Transcript {
  const replay = historyTools !== undefined;
  const inPlace = replay || mutateItems;
  const kind = update.sessionUpdate;
  switch (kind) {
    case "plyfold_mailbox_turn":
      return typeof update.text === "string" ? beginTurn(t, update.text, Array.isArray(update.prompt) ? previewsOfPrompt(update.prompt) : [], now) : t;
    case "plyfold_prompt_injected": {
      const next = addPromptBlocks(t, update.prompt, now, inPlace);
      const last = next.items[next.items.length - 1];
      if (last?.kind === "user") next.items[next.items.length - 1] = { ...last, joined: true };
      return next;
    }
    case "plyfold_turn_changes": {
      const changes = parseTurnChanges(update);
      return changes ? attachTurnChanges(t, changes, inPlace) : t;
    }
    case "user_message_chunk":
      // Skip your own messages echoed back during a turn; they were added when sent
      if (t.inTurn) return t;
      return { ...t, items: appendText(t.items, "user", text(update), inPlace) };
    case "agent_message_chunk":
      return { ...t, items: appendText(t.items, "agent", text(update), inPlace) };
    case "agent_thought_chunk":
      return { ...t, items: appendText(t.items, "thought", text(update), inPlace) };
    case "subagent_update": {
      const rawId = str(update.sessionId);
      if (!rawId) return t;
      const subagentId = canonicalSubagentId(rawId);
      const at = findSubagentIndex(t.items, subagentId, historyTools);
      if (at < 0) {
        const item = mergeSubagentCall(null, update, now);
        historyTools?.set(subagentToolKey(subagentId), t.items.length);
        return { ...t, items: appendItem(t.items, item, inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      const prev = t.items[at] as SubagentCallItem;
      return { ...t, items: replaceItem(t.items, at, mergeSubagentCall(prev, update, now), inPlace), toolsVersion: t.toolsVersion + 1 };
    }
    case "subagent_spawned": {
      const rawId = str(update.subagentSessionId);
      if (!rawId) return t;
      const subagentId = canonicalSubagentId(rawId);
      const at = findSubagentIndex(t.items, subagentId, historyTools);
      if (at < 0) {
        const item = mergeSubagentSpawned(null, update, now);
        historyTools?.set(subagentToolKey(subagentId), t.items.length);
        return { ...t, items: appendItem(t.items, item, inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      const prev = t.items[at] as SubagentCallItem;
      return { ...t, items: replaceItem(t.items, at, mergeSubagentSpawned(prev, update, now), inPlace), toolsVersion: t.toolsVersion + 1 };
    }
    case "subagent_state_update": {
      const rawId = str(update.subagentSessionId);
      if (!rawId) return t;
      const subagentId = canonicalSubagentId(rawId);
      const at = findSubagentIndex(t.items, subagentId, historyTools);
      const prev = at >= 0 ? (t.items[at] as SubagentCallItem) : null;
      const next = mergeSubagentStateUpdate(prev, subagentId, update, now);
      if (!next) return t;
      if (at < 0) {
        historyTools?.set(subagentToolKey(subagentId), t.items.length);
        return { ...t, items: appendItem(t.items, next, inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      return { ...t, items: replaceItem(t.items, at, next, inPlace), toolsVersion: t.toolsVersion + 1 };
    }
    case "session_message":
    case "session_message_chunk": {
      const content = sessionMessageText(update);
      if (!content) return t;
      const isChunk = kind === "session_message_chunk";
      const rawRecipient = str(update.recipientSessionId);
      if (rawRecipient) {
        const recipient = canonicalSubagentId(rawRecipient);
        const at = findSubagentIndex(t.items, recipient, historyTools);
        if (at >= 0) {
          const prev = t.items[at] as SubagentCallItem;
          const prompt = isChunk && prev.prompt ? prev.prompt + content : content;
          return { ...t, items: replaceItem(t.items, at, { ...prev, prompt }, inPlace), toolsVersion: t.toolsVersion + 1 };
        }
      }
      const rawSender = str(update.senderSessionId);
      if (rawSender) {
        const sender = canonicalSubagentId(rawSender);
        const at = findSubagentIndex(t.items, sender, historyTools);
        if (at >= 0) {
          const prev = t.items[at] as SubagentCallItem;
          const reply = isChunk && prev.reply ? prev.reply + content : content;
          return { ...t, items: replaceItem(t.items, at, { ...prev, reply, handedBack: true }, inPlace), toolsVersion: t.toolsVersion + 1 };
        }
      }
      return t;
    }
    case "async_task_spawned":
    case "async_task_progress":
    case "async_task_state_update": {
      const taskId = str(update.asyncTaskId);
      if (kind === "async_task_spawned" && update.taskType === "turn" && taskId) {
        // A turn without a prompt: on like a prompted one (a prompted turn already is)
        return t.inTurn ? t : { ...t, inTurn: true, autonomousTurn: taskId };
      }
      if (kind === "async_task_state_update" && taskId && taskId === t.autonomousTurn && isBackgroundTaskOutcome(update.state)) {
        const rest = { ...t, autonomousTurn: undefined };
        // Live, the engine reports the turn's end (turn_ended); a log has no such event, so its end is here
        if (!replay) return rest;
        const error = update.state === "failed" ? (str(update.summary) ?? "failed") : null;
        return finishTurn(rest, null, update.state === "stopped" ? "cancelled" : "end_turn", error, now, true);
      }
      const backgroundTasks = updateBackgroundTask(t.backgroundTasks, update);
      if (backgroundTasks === t.backgroundTasks) return t;
      const task = kind === "async_task_state_update" ? backgroundTasks.find((task) => task.id === update.asyncTaskId) : undefined;
      return {
        ...t,
        backgroundTasks,
        items: task ? recordBackgroundResult(t.items, task, inPlace) : t.items,
        toolsVersion: t.toolsVersion + 1,
      };
    }
    case "tool_call":
    case "tool_call_update": {
      const id = String(update.toolCallId ?? "");
      // The same tool_call id can arrive twice (e.g. history replayed on reload); merge in that case.
      // Search from the end during live updates since active tool calls are almost always near the tail.
      let at = -1;
      if (historyTools) {
        at = historyTools.get(id) ?? -1;
      } else {
        for (let i = t.items.length - 1; i >= 0; i--) {
          const it = t.items[i];
          if ((it.kind === "tool" && it.id === id) || (it.kind === "question" && it.toolCallId === id) || (it.kind === "subagent_handback" && it.id === id)) {
            at = i;
            break;
          }
        }
      }
      if (at < 0) {
        if (kind === "tool_call_update" && !id) return t;
        const item = isQuestionToolUpdate(update, null)
          ? mergeQuestionTool(null, null, update)
          : isSubagentHandbackTool(update, null)
            ? mergeSubagentHandback(null, null, update, now)
            : mergeTool(null, update, now);
        historyTools?.set(id, t.items.length);
        return { ...t, items: appendItem(t.items, item, inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      const existing = t.items[at];
      if (existing.kind === "question") {
        return { ...t, items: replaceItem(t.items, at, mergeQuestionTool(existing, null, update), inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      if (existing.kind === "subagent_handback") {
        return { ...t, items: replaceItem(t.items, at, mergeSubagentHandback(existing, null, update, now), inPlace), toolsVersion: t.toolsVersion + 1 };
      }
      const prevTool = existing as ToolCall;
      const updated = isQuestionToolUpdate(update, prevTool)
        ? mergeQuestionTool(null, prevTool, update)
        : isSubagentHandbackTool(update, prevTool)
          ? mergeSubagentHandback(null, prevTool, update, now)
          : mergeTool(prevTool, update, now);
      return { ...t, items: replaceItem(t.items, at, updated, inPlace), toolsVersion: t.toolsVersion + 1 };
    }
    case "plan": {
      const entries = (Array.isArray(update.entries) ? update.entries : []).map((e) => ({
        content: String((e as { content?: unknown }).content ?? ""),
        status: String((e as { status?: unknown }).status ?? "pending"),
      }));
      // Keep a single plan and replace it on update
      const rest: TranscriptItem[] = t.items.filter((it) => it.kind !== "plan");
      if (historyTools && rest.length !== t.items.length) {
        rebuildHistoryTools(rest, historyTools);
      }
      rest.push({ kind: "plan", entries });
      return { ...t, items: rest, toolsVersion: t.toolsVersion + 1 };
    }
    default:
      return t;
  }
}
