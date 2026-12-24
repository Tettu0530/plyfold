// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "Artefactos",
  browserOnly: "El navegador es de solo lectura. Inicia con Tauri para conectarte al motor.",
  showSidebar: "Mostrar barra lateral",
  hideSidebar: "Ocultar barra lateral",
  views: "Vistas abiertas",
  closeView: "Cerrar {title}",
  renameView: "Renombrar vista",
  closeOtherViews: "Cerrar las demás vistas",
  keepView: "Mantener abierta",
  allViews: "Todas las vistas",
  emptyView: "Vista vacía",
  viewName: "Nombre de la vista",
  quitTitle: "Hay sesiones trabajando",
  quitDetail: "{count} sesiones están trabajando. Al salir, sus agentes se detienen a mitad del turno.",
  quitMore: "y {count} más",
  quitCancel: "Cancelar",
  quitConfirm: "Salir",
};
