// QuotaSection.tsx (remaining limit windows)
import type { quota as source } from "../ja/quota";

export const quota: Record<keyof typeof source, string> = {
  title: "Utilisation",
  refresh: "Actualiser",
  updatedAt: "Mis à jour : {time}",
  usedShort: "Utilisé",
  manage: "Gérer les profils",
  noData: "Non disponible",
  untilReset: "Réinit. dans",
  usageBased: "Facturé à l’usage",
  moreLimits: "Autres limites : {count}",
  loading: "Chargement",
  fiveHours: "5 heures",
  week: "Hebdomadaire",
  weekShort: "sem",
  month: "Mensuel",
  used: "{percent} % utilisé",
  resetsIn: "Réinitialisation dans {time}",
  timeElapsed: "{percent} % du temps écoulé",
  signed_out: "Non connecté",
  unsupported: "Les limites d'utilisation ne sont pas disponibles pour ce profil.",
  pluginFailed: "Le plugin n'a pas pu lire les limites d'utilisation : {error}",
  unavailable: "Impossible de lire les limites d'utilisation. Vérifiez l'installation du CLI et la connexion.",
};
