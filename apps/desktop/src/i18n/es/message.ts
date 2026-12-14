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
};
