// Notifications.tsx (bell notification panel)
import type { notifications as source } from "../ja/notifications";

export const notifications: Record<keyof typeof source, string> = {
  awaitingPermission: "En attente d'autorisation",
  awaitingAnswer: "En attente de réponse",
  stalled: "Sans réponse",
  stoppedWithError: "Arrêté avec une erreur",
  turnEndedWithError: "Tour terminé avec une erreur",
  turnEnded: "Tour terminé",
  markRead: "Marquer comme lu",
  markAllRead: "Tout marquer comme lu",
  backgroundCompleted: "Tâche en arrière-plan terminée",
  backgroundFailed: "Échec de la tâche en arrière-plan",
  backgroundStopped: "Tâche en arrière-plan arrêtée",
  monitorCompleted: "Moniteur terminé",
  monitorFailed: "Échec du moniteur",
  monitorStopped: "Moniteur arrêté",
  urgentLabel: "{count, plural, one {# session nécessite votre attention} other {# sessions nécessitent votre attention}}",
  newLabel: "{count, plural, one {# nouvelle notification} other {# nouvelles notifications}}",
  title: "Notifications",
  empty: "Aucune notification",
};
