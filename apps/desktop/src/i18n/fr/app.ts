// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "Artefacts",
  browserOnly: "Le navigateur est en lecture seule. Lancez l'application avec Tauri pour vous connecter au moteur.",
  showSidebar: "Afficher la barre latérale",
  hideSidebar: "Masquer la barre latérale",
  views: "Vues ouvertes",
  closeView: "Fermer {title}",
  renameView: "Renommer la vue",
  closeOtherViews: "Fermer les autres vues",
  keepView: "Garder ouverte",
  allViews: "Toutes les vues",
  emptyView: "Vue vide",
  viewName: "Nom de la vue",
  quitTitle: "Des sessions travaillent encore",
  quitDetail: "{count} sessions travaillent. Quitter arrête leurs agents en plein tour.",
  quitMore: "et {count} de plus",
  quitCancel: "Annuler",
  quitConfirm: "Quitter",
};
