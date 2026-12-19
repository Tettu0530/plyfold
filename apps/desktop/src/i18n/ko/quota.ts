// Usage limit menu and inline balances
import type { quota as source } from "../ja/quota";

export const quota: Record<keyof typeof source, string> = {
  title: "사용 현황",
  defaultProfile: "기본 프로필",
  refresh: "새로고침",
  updatedAt: "마지막 업데이트: {time}",
  remaining: "{percent}% 남음",
  loading: "불러오는 중",
  fiveHours: "5시간",
  week: "주간별",
  weekShort: "주",
  month: "월간",
  used: "{percent}% 사용됨",
  resetsIn: "{time} 후 초기화",
  timeElapsed: "시간 경과 {percent}%",
  signed_out: "로그인하지 않았습니다",
  unsupported: "이 프로필의 사용 한도 정보를 표시할 수 없습니다.",
  unavailable: "사용 제한 정보를 읽을 수 없습니다. CLI 설치 상태와 로그인 상태를 확인해 주세요.",
};
