// QuotaSection.tsx (remaining limit windows)
import type { quota as source } from "../ja/quota";

export const quota: Record<keyof typeof source, string> = {
  title: "Uso",
  defaultProfile: "Perfil predeterminado",
  refresh: "Actualizar",
  updatedAt: "Actualizado: {time}",
  remaining: "{percent}% restante",
  loading: "Cargando",
  fiveHours: "5 horas",
  week: "Semanal",
  weekShort: "sem",
  month: "Mensual",
  used: "{percent}% usado",
  resetsIn: "Se restablece en {time}",
  timeElapsed: "Ha pasado el {percent}% del tiempo",
  signed_out: "Sesión no iniciada",
  unsupported: "Los límites de uso no están disponibles para este perfil.",
  unavailable: "No se pudieron leer los límites de uso. Comprueba la instalación del CLI y el inicio de sesión.",
};
