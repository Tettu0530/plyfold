// QuotaSection.tsx (remaining limit windows)
import type { quota as source } from "../ja/quota";

export const quota: Record<keyof typeof source, string> = {
  title: "Uso",
  defaultProfile: "Perfil padrão",
  refresh: "Atualizar",
  updatedAt: "Atualizado: {time}",
  remaining: "{percent}% restante",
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
  unavailable: "Não foi possível ler os limites de uso. Verifique a instalação da CLI e o login.",
};
