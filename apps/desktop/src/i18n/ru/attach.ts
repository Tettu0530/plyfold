// pane/Attachments.tsx (attachments, the + menu)
import type { attach as source } from "../ja/attach";

export const attach: Record<keyof typeof source, string> = {
  removeItem: "Удалить {name}",
  add: "Прикрепить",
  pasteHint: "{keys} – прикрепляет изображение. Файлы, помещаемые на панель, также прикрепляются.",
  pickTitle: "Прикрепить файлы или изображения",
  attachFiles: "Прикрепить файлы или изображения",
  preview: "Просмотреть {name}",
  closePreview: "Закрыть",
  previousImage: "Предыдущая изображение",
  nextImage: "Следующая изображение",
  otherComputer: "{name} находится на другом компьютере, поэтому прикрепить его нельзя. Можно отправлять только изображения.",
  fileElsewhere: "Этот файл находится на другом компьютере, открыть его здесь нельзя",
};
