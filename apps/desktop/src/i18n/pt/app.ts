// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "Artefatos",
  browserOnly: "O navegador é somente leitura. Inicie com Tauri para conectar ao motor.",
  showSidebar: "Mostrar barra lateral",
  hideSidebar: "Ocultar barra lateral",
};
