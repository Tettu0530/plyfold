// pane/MessageActions.tsx (message actions, edit box, generating indicator)
import type { message as source } from "../ja/message";

export const message: Record<keyof typeof source, string> = {
  copy: "복사",
  copied: "복사됨",
  editAndSend: "편집 및 전송",
  editAndSendHint: "편집 및 전송 (새로운 턴 시작)",
  resend: "다시 보내기",
  resendHint: "다시 보내기 (새 턴 시작)",
  editLabel: "메시지 편집",
  sendsAsNewTurn: "새로운 턴으로 전송합니다",
  cancel: "취소",
  send: "보내기",
  running: "실행 중",
  thinking: "생각 중",
  writing: "작성 중",
  planning: "계획 중",
  waitingSubagents: "서브에이전트를 기다리는 중",
};
