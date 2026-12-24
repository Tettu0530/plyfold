// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "아티팩트",
  browserOnly: "브라우저는 보기 전용입니다. Tauri를 사용하여 엔진에 연결하세요.",
  showSidebar: "사이드바 표시",
  hideSidebar: "사이드바 숨기기",
  views: "열린 화면",
  closeView: "{title} 닫기",
  renameView: "화면 이름 변경",
  closeOtherViews: "다른 화면 닫기",
  keepView: "열어 두기",
  allViews: "모든 화면",
  emptyView: "빈 화면",
  viewName: "화면 이름",
  quitTitle: "작업 중인 세션이 있습니다",
  quitDetail: "세션 {count}개가 작업 중입니다. 종료하면 에이전트가 도중에 멈춥니다.",
  quitMore: "외 {count}개",
  quitCancel: "취소",
  quitConfirm: "종료",
};
