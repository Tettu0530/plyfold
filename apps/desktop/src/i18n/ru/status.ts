// icons.tsx (session states, mode names, agent names)
import type { status as source } from "../ja/status";

export const status: Record<keyof typeof source, string> = {
  starting: "Запуск",
  reopening: "Повторное открытие",
  working: "В работе",
  waitingSubagents: "Ждёт субагентов",
  answering: "Отвечает",
  awaitingPermission: "Ожидает разрешения",
  stalled: "Не отвечает",
  error: "Ошибка",
  idle: "В ожидании",
  closed: "Остановлено",
  modeDefault: "По умолчанию",
  modeAcceptEdits: "Разрешить правки",
  modePlan: "План",
  modeAuto: "Авто",
  modeBypassPermissions: "Пропускать запросы разрешений",
  modeReadOnly: "Только чтение",
  modeWorkspaceWrite: "Запись в рабочей области",
  modeAgent: "Авто",
  modeAgentFullAccess: "Полный доступ",
  modeBuild: "Сборка",
  agentMock: "Тестовый агент",
  awaitingAnswer: "Ожидается ответ",
};
