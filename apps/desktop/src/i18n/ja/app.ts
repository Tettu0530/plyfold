// App.tsx (window title, shortcuts, etc.)
export const app = {
  browserOnly: "ブラウザでは表示のみです。エンジンに接続するには Tauri で起動してください。",
  showSidebar: "サイドバーを開く",
  hideSidebar: "サイドバーを閉じる",
  views: "開いているビュー",
  closeView: "{title} を閉じる",
  renameView: "ビューの名前を変える",
  closeOtherViews: "他のビューを閉じる",
  newView: "新しいビュー",
  allViews: "すべてのビュー",
  emptyView: "空のビュー",
  viewName: "ビューの名前",
  quitTitle: "作業中のセッションがあります",
  quitDetail: "{count} 件のセッションが作業中です。終了すると、エージェントは途中で止まります。",
  quitMore: "ほか {count} 件",
  quitCancel: "キャンセル",
  quitConfirm: "終了",
} satisfies Record<string, string>;
