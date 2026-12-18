// pane/PermissionCard.tsx (permission prompts)
import type { permission as source } from "../ja/permission";

export const permission: Record<keyof typeof source, string> = {
  question: "Вопрос агента",
  questionSend: "Отправить ответы",
  questionSkip: "Пропустить",
  questionYes: "Да",
  questionNo: "Нет",
  questionUnsupported: "Этот тип поля не доступен",
  questionInvalid: "Заполните обязательные поля и проверьте формат ответов",
  label: "Запрос разрешения",
  defaultTitle: "Разрешить запуск инструмента?",
  details: "Описание операций",
  allow: "Разрешить",
  rememberAlways: "Всегда разрешать",
  allowOnce: "Разрешить один раз",
  allowAlways: "Разрешать всегда",
  denyAndEndTurn: "Отклонить и завершить ход",
  deny: "Отклонить",
  stop: "Остановить",
};
