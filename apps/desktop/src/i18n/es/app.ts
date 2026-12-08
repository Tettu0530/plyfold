// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "Artefactos",
  browserOnly: "El navegador es de solo lectura. Inicia con Tauri para conectarte al motor.",
  showSidebar: "Mostrar barra lateral",
  hideSidebar: "Ocultar barra lateral",
};
