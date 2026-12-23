// SessionMenu.tsx (row context menu)
import type { sessionMenu as source } from "../ja/sessionMenu";

export const sessionMenu: Record<keyof typeof source, string> = {
  rename: "Renomear",
  stop: "Parar",
  fork: "Bifurcar…",
  forkTitle: "Bifurcar “{title}”",
  forkNew: "Bifurcar em um novo worktree",
  forkSame: "Bifurcar neste workspace",
  forkNeedsConversation: "Ainda não há conversa para bifurcar",
  forkBusy: "Um turno está em andamento",
  forkStopFirst: "Pare o agente primeiro",
  delete: "Mover para a lixeira",
  deleteWithWorktree: "Excluir worktree e branch também",
  deleteRecordOnly: "Excluir apenas a sessão (manter worktree)",
  deleteRecord: "Excluir sessão",
  cancel: "Cancelar",
  handOver: "Transferir…",
  handOverTitle:
    "Transferir “{title}” para outro agente. O agente atual escreve uma nota de transferência e para, e uma nova sessão continua no mesmo workspace.",
  rerun: "Executar novamente…",
  rerunTitle: "Executar a mesma instrução de “{title}” com outro perfil em um novo worktree e compará-los lado a lado.",
  rerunModelTitle: "Escolha um modelo para “{profile}”",
  rerunDefaultModel: "Modelo padrão",
  pin: "Fixar no topo",
  unpin: "Desafixar",
  handOverConfirm: "Transferir “{title}” para “{target}”? O agente atual escreve uma nota de transferência e para.",
  rerunConfirm: "Executar a mesma instrução de “{title}” com “{target}” em um novo worktree?",
  handOverRun: "Transferir",
  rerunRun: "Executar novamente",
  cleanUpWorktrees: "Limpar worktrees",
  rerunSetup: "Executar preparação de novo",
};
