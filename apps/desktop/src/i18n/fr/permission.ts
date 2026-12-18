// pane/PermissionCard.tsx (permission prompts)
import type { permission as source } from "../ja/permission";

export const permission: Record<keyof typeof source, string> = {
  question: "Question de l'agent",
  questionSend: "Envoyer les réponses",
  questionSkip: "Ignorer",
  questionYes: "Oui",
  questionNo: "Non",
  questionUnsupported: "Ce type de champ n'est pas disponible",
  questionInvalid: "Remplissez les champs obligatoires et vérifiez le format des réponses.",
  label: "Demande d'autorisation",
  defaultTitle: "Autoriser l'exécution de cet outil ?",
  details: "Détails de l'opération",
  allow: "Autoriser",
  rememberAlways: "Toujours autoriser",
  allowOnce: "Autoriser une fois",
  allowAlways: "Toujours autoriser",
  denyAndEndTurn: "Refuser et terminer le tour",
  deny: "Refuser",
  stop: "Arrêter",
};
