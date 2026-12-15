// icons.tsx (session states, mode names, agent names)
import type { status as source } from "../ja/status";

export const status: Record<keyof typeof source, string> = {
  starting: "Iniciando",
  reopening: "Reabrindo",
  working: "Trabalhando",
  waitingSubagents: "Aguardando subagentes",
  answering: "Respondendo",
  awaitingPermission: "Aguardando permissão",
  awaitingAnswer: "Aguardando resposta",
  stalled: "Sem resposta",
  error: "Erro",
  idle: "Ocioso",
  closed: "Parado",
  modeDefault: "Padrão",
  modeAcceptEdits: "Aceitar edições",
  modePlan: "Plano",
  modeAuto: "Automático",
  modeBypassPermissions: "Ignorar permissões",
  modeReadOnly: "Somente leitura",
  modeWorkspaceWrite: "Escrita no workspace",
  modeAgent: "Automático",
  modeAgentFullAccess: "Acesso total",
  modeBuild: "Build",
  agentMock: "Agente simulado",
};
