// User-facing text from state/store.ts, state/transcript.ts, lib/lineDiff.ts
import type { store as source } from "../ja/store";

export const store: Record<keyof typeof source, string> = {
  fallbackTitle: "세션",
  notifyPermission: "권한 확인 대기 중",
  notifyError: "오류로 인해 중단되었습니다: {error}",
  notifyTurnEnded: "턴 종료",
  notifyWorkflowDone: "워크플로「{title}」 완료",
  notifyWorkflowFailed: "워크플로「{title}」 실패",
  notifyDelegateDone: "위임한 세션의 턴이 끝났습니다",
  notifyLimited: "사용량 한도로 멈췄습니다",
  notifyStalled: "정체됨",
  notifyMany: "알림 {count}개",
  notifyLine: "{title}: {body}",
  notifyMore: "외 {count}개",
  newSessionTitle: "새 세션",
  skippedLines: "… {count}줄",
  newChatTitle: "새 대화",
  startModelFailed: "{model}로 전환하지 못했습니다. 대기열의 메시지를 보내기 전에 모델을 확인하세요.",
  modelSwitchFailed: "{model}(으)로 전환하지 못했습니다: {error}",
  startModeFailed: "{mode} 모드로 전환하지 못했습니다. 대기열의 메시지를 보내기 전에 권한 모드를 확인하세요.",
  compareStartFailed: "병렬 세션 중 하나를 시작할 수 없습니다: {error}",
  rerunUnavailable: "이 세션에는 worktree나 첫 번째 지시사항이 없으므로, 다시 실행할 수 없습니다.",
  rerunFailed: "다시 실행하지 못했습니다: {error}",
  rewindFailed: "되감지 못했습니다: {error}",
  forkFailed: "분기하지 못했습니다: {error}",
  folderNotTrusted: "저장소를 신뢰하지 않아 폴더를 바꾸지 않았습니다",
};
