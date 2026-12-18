// pane/PermissionCard.tsx (permission prompts)
import type { permission as source } from "../ja/permission";

export const permission: Record<keyof typeof source, string> = {
  question: "에이전트의 질문",
  questionSend: "답변 전송",
  questionSkip: "건너뛰기",
  questionYes: "예",
  questionNo: "아니요",
  questionUnsupported: "이 필드 유형은 사용할 수 없습니다",
  questionInvalid: "필수 항목을 입력하고 답변 형식을 확인하세요",
  label: "권한 요청",
  defaultTitle: "이 도구의 실행을 허용할까요?",
  details: "작업 세부 정보",
  allow: "허용",
  rememberAlways: "앞으로 항상 허용",
  allowOnce: "이번만 허용",
  allowAlways: "항상 허용",
  denyAndEndTurn: "거부하고 턴 종료",
  deny: "거부",
  stop: "중지",
};
