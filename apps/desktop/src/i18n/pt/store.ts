// User-facing text from state/store.ts, state/transcript.ts, lib/lineDiff.ts
import type { store as source } from "../ja/store";

export const store: Record<keyof typeof source, string> = {
  fallbackTitle: "Sessão",
  notifyPermission: "Aguardando permissão",
  notifyError: "Parado com erro: {error}",
  notifyTurnEnded: "Turno encerrado",
  notifyWorkflowDone: "Fluxo de trabalho “{title}” concluído",
  notifyWorkflowFailed: "O fluxo de trabalho “{title}” falhou",
  notifyDelegateDone: "A sessão delegada terminou o turno",
  notifyLimited: "Parou num limite de uso",
  notifyStalled: "Parada",
  notifyMany: "{count} notificações",
  notifyLine: "{title}: {body}",
  notifyMore: "e mais {count}",
  newSessionTitle: "Nova sessão",
  skippedLines: "… {count, plural, =0 {# linhas} one {# linha} other {# linhas}}",
  newChatTitle: "Nova conversa",
  startModelFailed: "Não foi possível trocar para {model}. Verifique o modelo antes de enviar o prompt na fila.",
  modelSwitchFailed: "Não foi possível mudar para {model}: {error}",
  startModeFailed: "Não foi possível trocar para {mode}. Verifique o modo de permissão antes de enviar o prompt na fila.",
  compareStartFailed: "Uma das sessões iniciadas lado a lado não pôde iniciar: {error}",
  rerunUnavailable: "Esta sessão não tem worktree nem instrução inicial, portanto não pode ser executada novamente.",
  rerunFailed: "Não foi possível iniciar a execução novamente: {error}",
  rewindFailed: "Não foi possível voltar: {error}",
  forkFailed: "Não foi possível bifurcar: {error}",
  folderNotTrusted: "A pasta não foi alterada porque o repositório não é confiável",
};
