// Notifications.tsx (bell notification panel)
import type { notifications as source } from "../ja/notifications";

export const notifications: Record<keyof typeof source, string> = {
  awaitingPermission: "Waiting for permission",
  awaitingAnswer: "Waiting for answer",
  stalled: "Stalled",
  stoppedWithError: "Stopped with an error",
  turnEndedWithError: "Turn ended with an error",
  turnEnded: "Turn ended",
  markRead: "Mark as read",
  markAllRead: "Mark all as read",
  backgroundCompleted: "Background task completed",
  backgroundFailed: "Background task failed",
  backgroundStopped: "Background task stopped",
  monitorCompleted: "Monitor completed",
  monitorFailed: "Monitor failed",
  monitorStopped: "Monitor stopped",
  urgentLabel: "{count, plural, one {# session needs attention} other {# sessions need attention}}",
  newLabel: "{count, plural, one {# new notification} other {# new notifications}}",
  title: "Notifications",
  empty: "No notifications",
};
