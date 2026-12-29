// QuotaSection.tsx (remaining limit windows)
import type { quota as source } from "../ja/quota";

export const quota: Record<keyof typeof source, string> = {
  title: "Uso",
  refresh: "Atualizar",
  updatedAt: "Atualizado: {time}",
  usedShort: "Usado",
  manage: "Gerenciar perfis",
  noData: "Não disponível",
  untilReset: "Reinicia em",
  usageBased: "Cobrança por uso",
  moreLimits: "Outros limites: {count}",
  loading: "Carregando",
  fiveHours: "5 horas",
  week: "Semanal",
  weekShort: "sem",
  month: "Mensal",
  used: "{percent}% usado",
  resetsIn: "Redefine em {time}",
  timeElapsed: "{percent}% do tempo já passou",
  signed_out: "Não conectado",
  unsupported: "Os limites de uso não estão disponíveis para este perfil.",
  pluginFailed: "O plugin não conseguiu ler os limites de uso: {error}",
  unavailable: "Não foi possível ler os limites de uso. Verifique a instalação da CLI e o login.",
};
