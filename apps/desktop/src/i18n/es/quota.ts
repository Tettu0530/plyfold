// QuotaSection.tsx (remaining limit windows)
import type { quota as source } from "../ja/quota";

export const quota: Record<keyof typeof source, string> = {
  title: "Uso",
  refresh: "Actualizar",
  updatedAt: "Actualizado: {time}",
  usedShort: "Usado",
  manage: "Gestionar perfiles",
  noData: "No disponible",
  untilReset: "Se reinicia en",
  usageBased: "Pago por uso",
  moreLimits: "Otros límites: {count}",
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
  pluginFailed: "El plugin no pudo leer los límites de uso: {error}",
  unavailable: "No se pudieron leer los límites de uso. Comprueba la instalación del CLI y el inicio de sesión.",
};
