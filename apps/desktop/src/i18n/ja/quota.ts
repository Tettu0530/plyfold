// QuotaSection.tsx (remaining limit windows)
export const quota = {
  title: "利用状況",
  defaultProfile: "既定のプロファイル",
  refresh: "再取得",
  updatedAt: "最終更新：{time}",
  remaining: "残り {percent}%",
  loading: "取得中",
  fiveHours: "5時間",
  week: "週",
  weekShort: "週",
  month: "月",
  used: "{percent}% 使用",
  resetsIn: "あと {time} でリセット",
  timeElapsed: "時間の経過 {percent}%",
  signed_out: "ログインしていません",
  unsupported: "このプロファイルでは利用上限を表示できません。",
  unavailable: "利用上限を取得できませんでした。CLI のインストールとログイン状態を確認してください。",
} satisfies Record<string, string>;
