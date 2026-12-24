// App.tsx (window title, shortcuts, etc.)
import type { app as source } from "../ja/app";

export const app: Record<keyof typeof source, string> = {
  artifacts: "Artefatos",
  browserOnly: "O navegador é somente leitura. Inicie com Tauri para conectar ao motor.",
  showSidebar: "Mostrar barra lateral",
  hideSidebar: "Ocultar barra lateral",
  views: "Visualizações abertas",
  closeView: "Fechar {title}",
  quitTitle: "Há sessões trabalhando",
  quitDetail: "{count} sessões estão trabalhando. Ao sair, os agentes param no meio do turno.",
  quitMore: "e mais {count}",
  quitCancel: "Cancelar",
  quitConfirm: "Sair",
};
