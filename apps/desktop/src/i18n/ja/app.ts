// App.tsx (window title, shortcuts, etc.)
export const app = {
  browserOnly: "ブラウザでは表示のみです。エンジンに接続するには Tauri で起動してください。",
  showSidebar: "サイドバーを開く",
  hideSidebar: "サイドバーを閉じる",
  views: "開いている画面",
  closeView: "{title} を閉じる",
  renameView: "画面の名前を変える",
  closeOtherViews: "他の画面を閉じる",
  keepView: "開いたままにする",
  allViews: "すべての画面",
  emptyView: "空の画面",
  viewName: "画面の名前",
  quitTitle: "作業中のセッションがあります",
  quitDetail: "{count} 件のセッションが作業中です。終了すると、エージェントは途中で止まります。",
  quitMore: "ほか {count} 件",
  quitCancel: "キャンセル",
  quitConfirm: "終了",
} satisfies Record<string, string>;
