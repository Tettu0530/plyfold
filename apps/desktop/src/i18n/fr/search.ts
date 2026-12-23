// SearchCard.tsx (⌘K search)
import type { search as source } from "../ja/search";

export const search: Record<keyof typeof source, string> = {
  newSession: "Nouvelle session",
  switchMode: "Changer de mode",
  stopTurn: "Arrêter le tour en cours",
  settings: "Paramètres",
  profiles: "Profils",
  recent: "Sessions récentes",
  messages: "Messages",
  searching: "Recherche",
  commands: "Commandes",
  close: "Fermer la recherche",
  label: "Rechercher",
  placeholder: "Rechercher des sessions, des comparaisons, des fichiers, des messages et des commandes",
  noResults: "Aucun résultat",
  navigate: "Naviguer",
  open: "Ouvrir",
  comparisons: "Comparaisons",
  files: "Fichiers récents",
  comparisonCount: "{count} sessions",
};
