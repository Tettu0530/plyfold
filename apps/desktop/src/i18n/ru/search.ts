// SearchCard.tsx (⌘K search)
import type { search as source } from "../ja/search";

export const search: Record<keyof typeof source, string> = {
  newSession: "Новый сеанс",
  switchMode: "Сменить режим",
  stopTurn: "Остановить текущий ход",
  settings: "Настройки",
  profiles: "Профили",
  recent: "Недавние сеансы",
  messages: "Сообщения",
  searching: "Поиск",
  commands: "Поручения",
  close: "Закрыть поиск",
  label: "Поиск",
  placeholder: "Поиск сеансов, сравнений, файлов, сообщений и команд",
  noResults: "Нет результатов",
  navigate: "Навигатор",
  open: "Открыть",
  comparisons: "Сравнения",
  files: "Недавние файлы",
  comparisonCount: "Сеансов: {count}",
};
