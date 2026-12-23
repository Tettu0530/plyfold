// SessionMenu.tsx (row context menu)
import type { sessionMenu as source } from "../ja/sessionMenu";

export const sessionMenu: Record<keyof typeof source, string> = {
  rename: "Renombrar",
  stop: "Detener",
  fork: "Bifurcar…",
  forkTitle: "Bifurcar “{title}”",
  forkNew: "Bifurcar en un nuevo worktree",
  forkSame: "Bifurcar en este espacio de trabajo",
  forkNeedsConversation: "Aún no hay conversación para bifurcar",
  forkBusy: "Hay un turno en curso",
  forkStopFirst: "Detén primero el agente",
  delete: "Mover a la papelera",
  deleteWithWorktree: "Eliminar también el worktree y la rama",
  deleteRecordOnly: "Eliminar solo la sesión (conservar el worktree)",
  deleteRecord: "Eliminar sesión",
  cancel: "Cancelar",
  handOver: "Traspasar…",
  handOverTitle:
    "Traspasa “{title}” a otro agente. El agente actual escribe una nota de traspaso y se detiene, y una nueva sesión continúa en el mismo espacio de trabajo.",
  rerun: "Ejecutar de nuevo…",
  rerunTitle: "Ejecuta la misma instrucción de “{title}” con otro perfil en un nuevo worktree y compáralas lado a lado.",
  rerunModelTitle: "Elige un modelo para “{profile}”",
  rerunDefaultModel: "Modelo predeterminado",
  pin: "Fijar arriba",
  unpin: "Desfijar",
  handOverConfirm: "¿Traspasar “{title}” a “{target}”? El agente actual escribe una nota de traspaso y se detiene.",
  rerunConfirm: "¿Ejecutar la misma instrucción de “{title}” con “{target}” en un nuevo worktree?",
  handOverRun: "Traspasar",
  rerunRun: "Ejecutar de nuevo",
  cleanUpWorktrees: "Limpiar worktrees",
  rerunSetup: "Volver a ejecutar la preparación",
};
