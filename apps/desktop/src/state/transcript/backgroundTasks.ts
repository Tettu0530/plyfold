// Background tasks and their results

import type { AcpUpdate } from "@/lib/types";
import { type BackgroundTask, type BackgroundTaskResult, isBackgroundTaskOutcome, type TranscriptItem } from "./types";
import { appendItem, replaceItem, str } from "./items";

export function updateBackgroundTask(tasks: BackgroundTask[], update: AcpUpdate): BackgroundTask[] {
  const id = str(update.asyncTaskId);
  if (!id) return tasks;
  const index = tasks.findIndex((task) => task.id === id);
  const previous = tasks[index];
  const kind = update.sessionUpdate;
  if (!previous) {
    if (kind !== "async_task_spawned" || update.taskType === "turn") return tasks;
    return [
      ...tasks,
      {
        id,
        type: str(update.taskType) ?? "task",
        toolCallId: str(update.toolCallId),
        name: str(update.name) ?? "",
        description: str(update.description) ?? "",
        summary: "",
        state: "running",
      },
    ];
  }
  if (kind === "async_task_spawned") return tasks;
  let state = previous.state;
  if (kind === "async_task_state_update") {
    const reported = update.state;
    if (reported !== "running" && reported !== "paused" && !isBackgroundTaskOutcome(reported)) return tasks;
    // A late terminal report can refine a provisional stop. Older progress cannot reopen a finished task.
    if (isBackgroundTaskOutcome(state) && reported !== state && !(state === "stopped" && isBackgroundTaskOutcome(reported))) return tasks;
    state = reported;
  }
  const next = tasks.slice();
  next[index] = {
    ...previous,
    toolCallId: str(update.toolCallId) ?? previous.toolCallId,
    description: str(update.description) ?? previous.description,
    summary: str(update.summary) ?? previous.summary,
    state,
  };
  return next;
}

export function recordBackgroundResult(items: TranscriptItem[], task: BackgroundTask, replay: boolean): TranscriptItem[] {
  if (!isBackgroundTaskOutcome(task.state)) return items;
  const description = task.description || task.name || task.id;
  const result: BackgroundTaskResult = {
    kind: "background_result",
    taskId: task.id,
    taskType: task.type,
    state: task.state,
    description,
    summary: task.summary === description ? "" : task.summary,
  };
  const index = items.findIndex((item) => item.kind === "background_result" && item.taskId === task.id);
  if (index < 0) return appendItem(items, result, replay);
  const previous = items[index] as BackgroundTaskResult;
  if (previous.state === result.state && previous.description === result.description && previous.summary === result.summary) return items;
  return replaceItem(items, index, result, replay);
}
