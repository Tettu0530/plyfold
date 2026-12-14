// pane/MessageActions.tsx (message actions, edit box, generating indicator)
import type { message as source } from "../ja/message";

export const message: Record<keyof typeof source, string> = {
  copy: "Copiar",
  copied: "Copiado",
  editAndSend: "Editar e enviar",
  editAndSendHint: "Editar e enviar (inicia um novo turno)",
  resend: "Enviar novamente",
  resendHint: "Enviar novamente (inicia um novo turno)",
  editLabel: "Editar mensagem",
  sendsAsNewTurn: "Envia como um novo turno",
  cancel: "Cancelar",
  send: "Enviar",
  running: "Executando",
  thinking: "Pensando",
  writing: "Escrevendo",
  planning: "Planejando",
  waitingSubagents: "Aguardando os subagentes",
};
