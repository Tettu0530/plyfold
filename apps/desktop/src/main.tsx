import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import { initLang } from "./i18n";
import { isMac } from "./lib/platform";
import "./index.css";
import { startUpdateChecks } from "./state/update";

// macOS draws thin overlay scrollbars itself; elsewhere (Windows' classic bars, WebKitGTK) the app draws its own
if (!isMac) document.documentElement.classList.add("own-scrollbars");

startUpdateChecks();

const root = createRoot(document.getElementById("root")!);
void initLang()
  .catch(() => {})
  .finally(() => {
    root.render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
  });
