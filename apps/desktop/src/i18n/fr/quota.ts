// QuotaSection.tsx (remaining limit windows)
import type { quota as source } from "../ja/quota";

export const quota: Record<keyof typeof source, string> = {
  title: "Limite restante",
  defaultProfile: "Profil par défaut",
  refresh: "Actualiser",
  remaining: "{percent} % restant",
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
  unavailable: "Impossible de lire les limites d'utilisation. Vérifiez l'installation du CLI et la connexion.",
};
