// User-facing text from state/store.ts, state/transcript.ts, lib/lineDiff.ts
import type { store as source } from "../ja/store";

export const store: Record<keyof typeof source, string> = {
  fallbackTitle: "Сеанс",
  notifyPermission: "Ожидает разрешения",
  notifyError: "Остановка с ошибкой: {error}",
  notifyTurnEnded: "Ход завершён",
  newSessionTitle: "Новый сеанс",
  skippedLines: "… {count, plural, one {# строка} few {# строки} many {# строк} other {# строки}}",
  newChatTitle: "Новый разговор",
  startModelFailed: "Не удалось переключиться на {model}. Проверьте модель перед отправкой запроса из очереди.",
  startModeFailed: "Не удалось переключиться в режим {mode}. Проверьте режим разрешений перед отправкой запроса из очереди.",
  compareStartFailed: "Не удалось запустить один из параллельных сеансов: {error}",
  rerunUnavailable: "Этот сеанс не имеет worktree или первого инструктации, поэтому его нельзя запустить снова.",
  rerunFailed: "Не удалось повторить запуск: {error}",
};
