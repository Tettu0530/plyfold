// icons.tsx (session states, mode names, agent names)
import type { status as source } from "../ja/status";

export const status: Record<keyof typeof source, string> = {
  starting: "시작 중",
  reopening: "다시 여는 중",
  working: "작업 중",
  waitingSubagents: "서브에이전트 대기 중",
  answering: "응답 중",
  awaitingPermission: "권한 확인 대기 중",
  stalled: "응답 없음",
  error: "오류",
  idle: "대기 중",
  closed: "중지됨",
  modeDefault: "기본값",
  modeAcceptEdits: "편집 허용",
  modePlan: "계획",
  modeAuto: "자동",
  modeBypassPermissions: "권한 확인 건너뛰기",
  modeReadOnly: "읽기 전용",
  modeWorkspaceWrite: "작업 공간 쓰기",
  modeAgent: "자동",
  modeAgentFullAccess: "전체 접근",
  modeBuild: "빌드",
  agentMock: "모의 에이전트",
  awaitingAnswer: "답변 대기 중",
};
