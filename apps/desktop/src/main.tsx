import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import App from "./App";
import { isMac } from "./lib/platform";
import "./index.css";
import { startUpdateChecks } from "./state/update";

// macOS draws thin overlay scrollbars itself; elsewhere (Windows' classic bars, WebKitGTK) the app draws its own
if (!isMac) document.documentElement.classList.add("own-scrollbars");

startUpdateChecks();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
