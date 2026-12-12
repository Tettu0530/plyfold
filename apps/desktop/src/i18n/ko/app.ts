// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "아티팩트",
  browserOnly: "브라우저는 보기 전용입니다. Tauri를 사용하여 엔진에 연결하세요.",
  showSidebar: "사이드바 표시",
  hideSidebar: "사이드바 숨기기",
};
