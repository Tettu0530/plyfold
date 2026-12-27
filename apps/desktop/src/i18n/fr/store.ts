// User-facing text from state/store.ts, state/transcript.ts, lib/lineDiff.ts
import type { store as source } from "../ja/store";

export const store: Record<keyof typeof source, string> = {
  fallbackTitle: "Session",
  notifyPermission: "En attente d'autorisation",
  notifyError: "Arrêté avec une erreur : {error}",
  notifyTurnEnded: "Tour terminé",
  notifyWorkflowDone: "Workflow « {title} » terminé",
  notifyWorkflowFailed: "Le workflow « {title} » a échoué",
  notifyDelegateDone: "La session déléguée a terminé son tour",
  notifyLimited: "Arrêtée à une limite d’utilisation",
  notifyStalled: "Bloquée",
  notifyMany: "{count} notifications",
  notifyLine: "{title} : {body}",
  notifyMore: "et {count} de plus",
  newSessionTitle: "Nouvelle session",
  skippedLines: "… {count, plural, one {# ligne} other {# lignes}}",
  newChatTitle: "Nouvelle conversation",
  startModelFailed: "Impossible de passer à {model}. Vérifiez le modèle avant d'envoyer le prompt en file d'attente.",
  modelSwitchFailed: "Impossible de passer à {model} : {error}",
  startModeFailed: "Impossible de passer à {mode}. Vérifiez le mode d'autorisation avant d'envoyer le prompt en file d'attente.",
  compareStartFailed: "Une des sessions lancées côte à côte n'a pas pu démarrer : {error}",
  rerunUnavailable: "Cette session n'a ni worktree ni instruction initiale, elle ne peut donc pas être relancée.",
  rerunFailed: "Impossible de relancer l'exécution : {error}",
  rewindFailed: "Impossible de rembobiner : {error}",
  forkFailed: "Impossible de bifurquer : {error}",
  folderNotTrusted: "Le dossier n'a pas été changé, car son dépôt n'est pas approuvé",
};
