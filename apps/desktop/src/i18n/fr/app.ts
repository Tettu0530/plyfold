// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "Artefacts",
  browserOnly: "Le navigateur est en lecture seule. Lancez l'application avec Tauri pour vous connecter au moteur.",
  showSidebar: "Afficher la barre latérale",
  hideSidebar: "Masquer la barre latérale",
};
