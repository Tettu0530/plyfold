// Sidebar.tsx
import type { sidebar as source } from "../ja/sidebar";

export const sidebar: Record<keyof typeof source, string> = {
  label: "Сеансы",
  newSession: "Новый сеанс",
  search: "Поиск",
  empty: "Нет сеансов",
  renameLabel: "Название сеанса",
  unread: "Есть непрочитанные уведомления",
  profiles: "Профили",
  settings: "Настройки",
  rowTitle: "{title} ({profile}, {age})",
  resize: "Ширина боковой панели",
  resizeHint: "Можно перетащить элемент для изменения размера. Для восстановления значений необходимо двойной клик на соответств",
  conversations: "Разговоры",
  updateAvailable: "Скачать {version}",
  trash: "Корзина",
  restore: "Восстановить “{title}”",
  deleteForGood: "Удалить “{title}” для удобства",
  emptyTrash: "Очистить корзину",
  emptyTrashConfirm: "Удалить все сеансы из корзины ({count}) навсегда? Это действие нельзя отменить",
  emptyTrashKeepWorktrees: "Удалить сессии и сохранить worktrees",
  emptyTrashWithWorktrees: "Удалить работающие деревья и ветви",
  trashNote: "Записи удаляются после 30 дней. Worktrees сохраняются",
  groupName: "Название группы",
  renameGroup: "Переименуйте “{name}”",
  queue: "Очередь",
  queueHint: "Начинается с верхней части, при этом количество работающих сессий меньше, чем {count}.",
  startNow: "Начать работу по теме “{title}” сейчас",
  cancelTask: "Удалить “{title}” из очереди",
  taskFailed: "Не удалось запустить: {error}",
  pinned: "Закреплённые",
  unmergedKept:
    "В {against} нет {count, plural, one {# коммита} few {# коммитов} many {# коммитов} other {# коммита}} из {branch}, поэтому ветка будет сохранена",
  unmergedKeptMany:
    "{count, plural, one {# ветка содержит} few {# ветки содержат} many {# веток содержат} other {# ветки содержат}} неслитые коммиты и будут сохранены.",
  keptBranch:
    "Ветка {branch} сохранена: в {against} нет {count, plural, one {# её коммита} few {# её коммитов} many {# её коммитов} other {# её коммита}}. Если она больше не нужна, удалите её командой git branch -D {branch}",
  hideSuspended: "Скрыть приостановленные сеансы",
  suspendedHidden: "Скрыто приостановленных сеансов: {count}",
};
