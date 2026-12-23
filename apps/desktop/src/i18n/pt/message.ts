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
  rewind: "Voltar até aqui",
  rewindHint: "Uma nova sessão continua a partir de logo antes desta mensagem. A sessão original fica como está.",
  rewindConversation: "Só a conversa",
  rewindFiles: "Conversa e arquivos",
  rewindFilesHint: "Também volta os arquivos do worktree ao estado anterior a esta mensagem",
  rewindNeedsWorktree: "Só é possível voltar os arquivos numa sessão com worktree",
  rewindBusy: "Volte quando o turno terminar",
};
