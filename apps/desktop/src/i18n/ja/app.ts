// App.tsx (window title, shortcuts, etc.)
export const app = {
  browserOnly: "ブラウザーでは表示のみ可能です。エンジンに接続するには、Tauri で起動してください。",
  showSidebar: "サイドバーを表示",
  hideSidebar: "サイドバーを非表示",
  views: "開いているビュー",
  closeView: "{title} を閉じる",
  renameView: "ビューの名前を変更",
  closeOtherViews: "他のビューを閉じる",
  newView: "新しいビュー",
  allViews: "すべてのビュー",
  emptyView: "空のビュー",
  viewName: "ビューの名前",
  quitTitle: "実行中のセッションがあります",
  quitDetail: "{count} 件のセッションが実行中です。終了すると、エージェントの処理は中断されます。",
  quitMore: "ほか {count} 件",
  quitCancel: "キャンセル",
  quitConfirm: "終了",
} satisfies Record<string, string>;
