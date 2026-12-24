// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "Артефакты",
  browserOnly: "Браузер является лишь для просмотры. Запуск с использованием Tauri необходим для подключения к движку.",
  showSidebar: "Показать боковую панель",
  hideSidebar: "Скрыть боковую панель",
  views: "Открытые экраны",
  closeView: "Закрыть {title}",
  quitTitle: "Сессии ещё работают",
  quitDetail: "Работающих сессий: {count}. При выходе их агенты остановятся посреди хода.",
  quitMore: "и ещё {count}",
  quitCancel: "Отмена",
  quitConfirm: "Выйти",
};
