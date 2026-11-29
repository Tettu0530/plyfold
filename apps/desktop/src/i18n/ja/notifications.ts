// Notifications.tsx (bell notification panel)
export const notifications = {
  awaitingPermission: "権限確認待ち",
  stalled: "無応答",
  stoppedWithError: "エラーで止まりました",
  turnEndedWithError: "ターンがエラーで終わりました",
  turnEnded: "ターンが終わりました",
  backgroundCompleted: "バックグラウンド処理が完了しました",
  backgroundFailed: "バックグラウンド処理が失敗しました",
  backgroundStopped: "バックグラウンド処理が停止しました",
  monitorCompleted: "監視が完了しました",
  monitorFailed: "監視が失敗しました",
  monitorStopped: "監視が停止しました",
  urgentLabel: "対応が必要なセッション {count} 件",
  newLabel: "新しい通知 {count} 件",
  title: "通知",
  empty: "通知はありません。",
} satisfies Record<string, string>;
