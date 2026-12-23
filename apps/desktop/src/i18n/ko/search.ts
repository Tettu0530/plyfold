// SearchCard.tsx (⌘K search)
import type { search as source } from "../ja/search";

export const search: Record<keyof typeof source, string> = {
  newSession: "새 세션",
  switchMode: "모드 전환",
  stopTurn: "현재의 턴을 중단합니다",
  settings: "설정",
  profiles: "프로필",
  recent: "최근 세션들",
  messages: "메시지들",
  searching: "검색 중입니다",
  commands: "명령어",
  close: "검색 종료",
  label: "검색",
  placeholder: "세션, 비교, 파일, 메시지, 명령어 검색",
  noResults: "결과 없음",
  navigate: "이동하기",
  open: "열기",
  comparisons: "비교",
  files: "최근 파일",
  comparisonCount: "세션 {count}개",
};
