// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "成果物",
  browserOnly: "浏览器中仅可查看（通过 Tauri 启动后会连接到引擎）",
  showSidebar: "显示侧边栏",
  hideSidebar: "隐藏侧边栏",
  views: "打开的视图",
  closeView: "关闭 {title}",
  renameView: "重命名视图",
  closeOtherViews: "关闭其他视图",
  keepView: "保持打开",
  allViews: "所有视图",
  emptyView: "空视图",
  viewName: "视图名称",
  quitTitle: "仍有会话在运行",
  quitDetail: "有 {count} 个会话正在运行。退出后，代理会在中途停止。",
  quitMore: "另有 {count} 个",
  quitCancel: "取消",
  quitConfirm: "退出",
};
