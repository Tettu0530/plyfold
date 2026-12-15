// icons.tsx (session states, mode names, agent names)
import type { status as source } from "../ja/status";

export const status: Record<keyof typeof source, string> = {
  starting: "Démarrage",
  reopening: "Réouverture",
  working: "En cours",
  waitingSubagents: "Attend les sous-agents",
  answering: "Réponse en cours",
  awaitingPermission: "En attente d'autorisation",
  awaitingAnswer: "En attente de réponse",
  stalled: "Sans réponse",
  error: "Erreur",
  idle: "Inactif",
  closed: "Arrêté",
  modeDefault: "Par défaut",
  modeAcceptEdits: "Accepter les modifications",
  modePlan: "Plan",
  modeAuto: "Auto",
  modeBypassPermissions: "Ignorer les autorisations",
  modeReadOnly: "Lecture seule",
  modeWorkspaceWrite: "Écriture dans l'espace de travail",
  modeAgent: "Auto",
  modeAgentFullAccess: "Accès complet",
  modeBuild: "Build",
  agentMock: "Agent simulé",
};
