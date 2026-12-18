// pane/PermissionCard.tsx (permission prompts)
import type { permission as source } from "../ja/permission";

export const permission: Record<keyof typeof source, string> = {
  question: "Pergunta do agente",
  questionSend: "Enviar respostas",
  questionSkip: "Pular",
  questionYes: "Sim",
  questionNo: "Não",
  questionUnsupported: "Este tipo de campo não está disponível",
  questionInvalid: "Preencha os campos obrigatórios e verifique o formato das respostas",
  label: "Solicitação de permissão",
  defaultTitle: "Permitir a execução desta ferramenta?",
  details: "Detalhes da operação",
  allow: "Permitir",
  rememberAlways: "Sempre permitir",
  allowOnce: "Permitir uma vez",
  allowAlways: "Sempre permitir",
  denyAndEndTurn: "Negar e encerrar turno",
  deny: "Negar",
  stop: "Parar",
};
