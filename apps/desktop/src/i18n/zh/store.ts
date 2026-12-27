// User-facing text from state/store.ts, state/transcript.ts, lib/lineDiff.ts
import type { store as source } from "../ja/store";

export const store: Record<keyof typeof source, string> = {
  fallbackTitle: "会话",
  notifyPermission: "等待授权",
  notifyError: "因错误而停止：{error}",
  notifyTurnEnded: "轮次已结束",
  notifyWorkflowDone: "工作流「{title}」已完成",
  notifyWorkflowFailed: "工作流「{title}」失败",
  notifyDelegateDone: "委托的会话已完成轮次",
  notifyLimited: "因用量上限停止",
  notifyStalled: "已停滞",
  notifyMany: "{count} 条通知",
  notifyLine: "{title}：{body}",
  notifyMore: "另有 {count} 条",
  newSessionTitle: "新建会话",
  skippedLines: "… {count} 行",
  newChatTitle: "新对话",
  startModelFailed: "无法切换至 {model}。请确认模型后再发送队列中的提示。",
  modelSwitchFailed: "无法切换到 {model}：{error}",
  startModeFailed: "无法切换至 {mode}。请确认权限模式后再发送队列中的提示。",
  compareStartFailed: "并排启动的会话中有一个无法启动：{error}",
  rerunUnavailable: "此会话没有 worktree 或首条指令，无法重新运行",
  rerunFailed: "无法重新开始运行：{error}",
  rewindFailed: "无法回退：{error}",
  forkFailed: "无法分叉：{error}",
  folderNotTrusted: "仓库未受信任，因此未更改文件夹",
};
