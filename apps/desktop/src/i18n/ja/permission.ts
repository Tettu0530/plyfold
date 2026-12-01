// pane/PermissionCard.tsx (permission prompts)
export const permission = {
  question: "エージェントからの質問",
  questionSend: "回答を送信",
  questionSkip: "スキップ",
  questionYes: "はい",
  questionNo: "いいえ",
  questionUnsupported: "この入力形式には対応していません",
  questionInvalid: "必須項目を入力し、回答の形式を確認してください",
  label: "権限確認",
  defaultTitle: "ツールの実行を許可しますか",
  details: "操作の詳細",
  allowOnce: "今回のみ許可",
  allowAlways: "常に許可",
  denyAndEndTurn: "拒否してターンを終了",
  deny: "拒否",
  stop: "停止",
} satisfies Record<string, string>;
