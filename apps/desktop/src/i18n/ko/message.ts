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
  rewind: "여기로 되감기",
  rewindHint: "이 메시지 직전부터 새 세션에서 이어갑니다. 원래 세션은 그대로 남습니다.",
  rewindConversation: "대화만",
  rewindFiles: "대화와 파일",
  rewindFilesHint: "worktree의 파일도 이 메시지 이전 상태로 되돌립니다",
  rewindNeedsWorktree: "worktree 세션에서만 파일을 되돌릴 수 있습니다",
  rewindBusy: "턴이 끝난 뒤 되감을 수 있습니다",
};
