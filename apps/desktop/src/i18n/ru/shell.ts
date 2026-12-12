import type { shell as source } from "../ja/shell";

export const shell: Record<keyof typeof source, string> = {
  stop: "Остановить команду",
  stopped: "Стоп",
  exit: "Код выхода {code}",
  sendOn: "Отправить агенту",
  truncated: "Длинный вывод показан частично",
};
