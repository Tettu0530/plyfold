// SearchCard.tsx (⌘K search)
import type { search as source } from "../ja/search";

export const search: Record<keyof typeof source, string> = {
  newSession: "Nueva sesión",
  switchMode: "Cambiar modo",
  stopTurn: "Detener el turno actual",
  settings: "Ajustes",
  profiles: "Perfiles",
  recent: "Sesiones recientes",
  messages: "Mensajes",
  searching: "Buscando",
  commands: "Comandos",
  close: "Cerrar búsqueda",
  label: "Buscar",
  placeholder: "Buscar sesiones, comparaciones, archivos, mensajes y comandos",
  noResults: "Sin resultados",
  navigate: "Navegar",
  open: "Abrir",
  comparisons: "Comparaciones",
  files: "Archivos recientes",
  comparisonCount: "{count} sesiones",
};
