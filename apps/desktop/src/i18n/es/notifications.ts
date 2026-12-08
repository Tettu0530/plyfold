// Notifications.tsx (bell notification panel)
import type { notifications as source } from "../ja/notifications";

export const notifications: Record<keyof typeof source, string> = {
  awaitingPermission: "Esperando permiso",
  awaitingAnswer: "Esperando respuesta",
  stalled: "Sin respuesta",
  stoppedWithError: "Detenido con error",
  turnEndedWithError: "Turno finalizado con error",
  turnEnded: "Turno finalizado",
  markRead: "Marcar como leída",
  markAllRead: "Marcar todas como leídas",
  backgroundCompleted: "Tarea en segundo plano completada",
  backgroundFailed: "Error en tarea en segundo plano",
  backgroundStopped: "Tarea en segundo plano detenida",
  monitorCompleted: "Monitor completado",
  monitorFailed: "Error en el monitor",
  monitorStopped: "Monitor detenido",
  urgentLabel: "{count, plural, one {# sesión necesita atención} other {# sesiones necesitan atención}}",
  newLabel: "{count, plural, one {# notificación nueva} other {# notificaciones nuevas}}",
  title: "Notificaciones",
  empty: "Sin notificaciones",
};
