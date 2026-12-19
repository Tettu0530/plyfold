// Usage limit menu and inline balances
import type { quota as source } from "../ja/quota";

export const quota: Record<keyof typeof source, string> = {
  title: "Использование",
  defaultProfile: "Стандартный профиль",
  refresh: "Обновить",
  updatedAt: "Обновлено: {time}",
  remaining: "Осталось {percent}%",
  loading: "Загрузка",
  fiveHours: "5 часов",
  week: "Еженедельно",
  weekShort: "нед",
  month: "Ежемесячно",
  used: "Использовано {percent}%",
  resetsIn: "Сброс через {time}",
  timeElapsed: "Прошло {percent}% времени",
  signed_out: "Не зарегистрирован",
  unsupported: "Для этого профиля данные о лимитах недоступны.",
  unavailable: "Не удалось прочитать о лимитах использования. Проверьте установку CLI и процедуру входа.",
};
