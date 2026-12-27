// pane/Attachments.tsx (attachments, the + menu)
import type { attach as source } from "../ja/attach";

export const attach: Record<keyof typeof source, string> = {
  removeItem: "Quitar {name}",
  add: "Adjuntar",
  // {keys} is replaced by a key combination (the Keys component)
  pasteHint: "{keys} pega una imagen. Los archivos soltados en el panel también se adjuntan.",
  pickTitle: "Adjuntar archivos o imágenes",
  attachFiles: "Adjuntar archivos o imágenes",
  preview: "Ver {name}",
  closePreview: "Cerrar",
  previousImage: "Imagen anterior",
  nextImage: "Imagen siguiente",
  otherComputer: "{name} está en otro equipo y no se puede adjuntar. Solo se pueden enviar imágenes.",
  fileElsewhere: "Este archivo está en otro equipo y no se puede abrir aquí",
};
