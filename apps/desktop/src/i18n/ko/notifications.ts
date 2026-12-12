// Notifications.tsx (bell notification panel)
import type { notifications as source } from "../ja/notifications";

export const notifications: Record<keyof typeof source, string> = {
  awaitingPermission: "권한 확인 대기 중",
  stalled: "응답 없음",
  stoppedWithError: "오류로 인해 중단됨",
  turnEndedWithError: "세션이 오류로 끝났습니다",
  turnEnded: "턴 종료",
  markRead: "읽음으로 표시",
  markAllRead: "모두 읽음으로 표시",
  backgroundCompleted: "배경 작업이 완료되었습니다",
  backgroundFailed: "백그라운드 작업 실패",
  backgroundStopped: "백그라운드 작업 중지됨",
  monitorCompleted: "모니터링 완료",
  monitorFailed: "모니터링 실패",
  monitorStopped: "모니터링 중지됨",
  urgentLabel: "확인이 필요한 세션 {count}개",
  newLabel: "새 알림 {count}개",
  title: "알림",
  empty: "알림 없음",
  awaitingAnswer: "질문에 대한 답변 대기 중",
};
