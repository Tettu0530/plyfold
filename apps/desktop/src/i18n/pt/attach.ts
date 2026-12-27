// pane/Attachments.tsx (attachments, the + menu)
import type { attach as source } from "../ja/attach";

export const attach: Record<keyof typeof source, string> = {
  removeItem: "Remover {name}",
  add: "Anexar",
  // {keys} is replaced by a key combination (the Keys component)
  pasteHint: "{keys} cola uma imagem. Arquivos soltos no painel também são anexados.",
  pickTitle: "Anexar arquivos ou imagens",
  attachFiles: "Anexar arquivos ou imagens",
  preview: "Ver {name}",
  closePreview: "Fechar",
  previousImage: "Imagem anterior",
  nextImage: "Próxima imagem",
  otherComputer: "{name} está em outro computador e não pode ser anexado. Só é possível enviar imagens.",
  fileElsewhere: "Este arquivo está em outro computador e não pode ser aberto aqui",
};
