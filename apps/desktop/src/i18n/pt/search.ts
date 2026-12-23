// SearchCard.tsx (⌘K search)
import type { search as source } from "../ja/search";

export const search: Record<keyof typeof source, string> = {
  newSession: "Nova sessão",
  switchMode: "Trocar modo",
  stopTurn: "Parar o turno atual",
  settings: "Configurações",
  profiles: "Perfis",
  recent: "Sessões recentes",
  messages: "Mensagens",
  searching: "Pesquisando",
  commands: "Comandos",
  close: "Fechar pesquisa",
  label: "Pesquisar",
  placeholder: "Pesquisar sessões, comparações, arquivos, mensagens e comandos",
  noResults: "Nenhum resultado",
  navigate: "Navegar",
  open: "Abrir",
  comparisons: "Comparações",
  files: "Arquivos recentes",
  comparisonCount: "{count} sessões",
};
