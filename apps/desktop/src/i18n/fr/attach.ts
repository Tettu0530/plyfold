// pane/Attachments.tsx (attachments, the + menu)
import type { attach as source } from "../ja/attach";

export const attach: Record<keyof typeof source, string> = {
  removeItem: "Retirer {name}",
  add: "Joindre",
  // {keys} is replaced by a key combination (the Keys component)
  pasteHint: "{keys} colle une image. Les fichiers déposés dans le volet sont aussi joints.",
  pickTitle: "Joindre des fichiers ou des images",
  attachFiles: "Joindre des fichiers ou des images",
  preview: "Afficher {name}",
  closePreview: "Fermer",
  previousImage: "Image précédente",
  nextImage: "Image suivante",
  otherComputer: "{name} se trouve sur un autre ordinateur et ne peut pas être joint. Seules les images peuvent être envoyées.",
  fileElsewhere: "Ce fichier se trouve sur un autre ordinateur et ne peut pas être ouvert ici",
};
