// User-facing text from state/store.ts, state/transcript.ts, lib/lineDiff.ts
import type { store as source } from "../ja/store";

export const store: Record<keyof typeof source, string> = {
  fallbackTitle: "Sesión",
  notifyPermission: "Esperando permiso",
  notifyError: "Detenido con error: {error}",
  notifyTurnEnded: "Turno finalizado",
  notifyWorkflowDone: "Flujo de trabajo «{title}» terminado",
  notifyWorkflowFailed: "El flujo de trabajo «{title}» falló",
  notifyDelegateDone: "La sesión delegada terminó su turno",
  notifyLimited: "Detenida por un límite de uso",
  notifyStalled: "Estancada",
  notifyMany: "{count} notificaciones",
  notifyLine: "{title}: {body}",
  notifyMore: "y {count} más",
  newSessionTitle: "Nueva sesión",
  skippedLines: "… {count, plural, one {# línea} other {# líneas}}",
  newChatTitle: "Nueva conversación",
  startModelFailed: "No se pudo cambiar a {model}. Revisa el modelo antes de enviar el prompt en cola.",
  modelSwitchFailed: "No se pudo cambiar a {model}: {error}",
  startModeFailed: "No se pudo cambiar a {mode}. Revisa el modo de permisos antes de enviar el prompt en cola.",
  compareStartFailed: "No se pudo iniciar una de las sesiones iniciadas en paralelo: {error}",
  rerunUnavailable: "Esta sesión no tiene worktree ni primera instrucción, así que no puede ejecutarse de nuevo.",
  rerunFailed: "No se pudo iniciar la ejecución de nuevo: {error}",
  rewindFailed: "No se pudo rebobinar: {error}",
  forkFailed: "No se pudo bifurcar: {error}",
  folderNotTrusted: "No se cambió la carpeta porque su repositorio no es de confianza",
};
