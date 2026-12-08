// Notifications.tsx (bell notification panel)
import type { notifications as source } from "../ja/notifications";

export const notifications: Record<keyof typeof source, string> = {
  awaitingPermission: "等待授权",
  awaitingAnswer: "等待回答",
  stalled: "无响应",
  stoppedWithError: "因错误而停止",
  turnEndedWithError: "轮次因错误而结束",
  turnEnded: "轮次已结束",
  markRead: "标为已读",
  markAllRead: "全部标为已读",
  backgroundCompleted: "后台任务已完成",
  backgroundFailed: "后台任务失败",
  backgroundStopped: "后台任务已停止",
  monitorCompleted: "监控已完成",
  monitorFailed: "监控失败",
  monitorStopped: "监控已停止",
  urgentLabel: "{count} 个会话需要处理",
  newLabel: "{count} 条新通知",
  title: "通知",
  empty: "没有通知",
};
