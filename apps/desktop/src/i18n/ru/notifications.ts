// Notifications.tsx (bell notification panel)
import type { notifications as source } from "../ja/notifications";

export const notifications: Record<keyof typeof source, string> = {
  awaitingPermission: "Ожидает разрешения",
  stalled: "Не отвечает",
  stoppedWithError: "Столкнулся с ошибкой при выполнении операции",
  turnEndedWithError: "Ход завершился ошибкой",
  turnEnded: "Ход завершён",
  markRead: "Отметить как прочитанное",
  markAllRead: "Отметить всё как прочитанное",
  backgroundCompleted: "Фоновая задача завершена",
  backgroundFailed: "Фоновая задача завершилась ошибкой",
  backgroundStopped: "Фоновая задача остановлена",
  monitorCompleted: "Мониторинг завершён",
  monitorFailed: "Ошибка мониторинга",
  monitorStopped: "Мониторинг остановлен",
  urgentLabel: "Требуют внимания: {count, plural, one {# сеанс} few {# сеанса} many {# сеансов} other {# сеанса}}",
  newLabel: "{count, plural, one {# новое уведомление} few {# новых уведомления} many {# новых уведомлений} other {# нового уведомления}}",
  title: "Уведомления",
  empty: "Нет уведомлений",
  awaitingAnswer: "Ожидается ответ на вопрос",
};
