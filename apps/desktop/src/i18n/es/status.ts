// icons.tsx (session states, mode names, agent names)
import type { status as source } from "../ja/status";

export const status: Record<keyof typeof source, string> = {
  starting: "Iniciando",
  reopening: "Reabriendo",
  working: "Trabajando",
  waitingSubagents: "Esperando a subagentes",
  answering: "Respondiendo",
  awaitingPermission: "Esperando permiso",
  awaitingAnswer: "Esperando respuesta",
  stalled: "Sin respuesta",
  error: "Error",
  idle: "Inactivo",
  closed: "Detenido",
  modeDefault: "Predeterminado",
  modeAcceptEdits: "Aceptar ediciones",
  modePlan: "Plan",
  modeAuto: "Automático",
  modeBypassPermissions: "Omitir permisos",
  modeReadOnly: "Solo lectura",
  modeWorkspaceWrite: "Escritura en espacio de trabajo",
  modeAgent: "Automático",
  modeAgentFullAccess: "Acceso completo",
  modeBuild: "Construir",
  agentMock: "Agente de prueba",
};
