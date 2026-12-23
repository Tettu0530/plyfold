// pane/MessageActions.tsx (message actions, edit box, generating indicator)
import type { message as source } from "../ja/message";

export const message: Record<keyof typeof source, string> = {
  copy: "Copiar",
  copied: "Copiado",
  editAndSend: "Editar y enviar",
  editAndSendHint: "Editar y enviar (inicia un turno nuevo)",
  resend: "Reenviar",
  resendHint: "Reenviar (inicia un turno nuevo)",
  editLabel: "Editar mensaje",
  sendsAsNewTurn: "Se envía como un turno nuevo",
  cancel: "Cancelar",
  send: "Enviar",
  running: "Ejecutando",
  thinking: "Pensando",
  writing: "Escribiendo",
  planning: "Planificando",
  waitingSubagents: "Esperando a los subagentes",
  rewind: "Rebobinar hasta aquí",
  rewindHint: "Una nueva sesión continúa justo antes de este mensaje. La sesión original queda como está.",
  rewindConversation: "Solo la conversación",
  rewindFiles: "Conversación y archivos",
  rewindFilesHint: "También devuelve los archivos del worktree a como estaban antes de este mensaje",
  rewindNeedsWorktree: "Solo se pueden rebobinar los archivos en una sesión con worktree",
  rewindBusy: "Rebobina cuando termine el turno",
};
