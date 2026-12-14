// pane/MessageActions.tsx (message actions, edit box, generating indicator)
import type { message as source } from "../ja/message";

export const message: Record<keyof typeof source, string> = {
  copy: "Копировать",
  copied: "Скопировано",
  editAndSend: "Редактировать и отправить",
  editAndSendHint: "Изменить и отправить (начинается новый сеанс)",
  resend: "Отправить снова",
  resendHint: "Отправить снова (новый ход)",
  editLabel: "Изменить сообщение",
  sendsAsNewTurn: "Отправлять как новый сеанс",
  cancel: "Отмена",
  send: "Отправить",
  running: "Выполняется",
  thinking: "Размышляет",
  writing: "Пишет",
  planning: "Планирует",
  waitingSubagents: "Ожидание субагентов",
};
