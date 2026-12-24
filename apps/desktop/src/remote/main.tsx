// The page a paired phone opens (Plyfold Remote). It runs in the phone's browser, so nothing here may use Tauri or the
// app's store
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { initLang } from "@/i18n";
import "@/index.css";
import "./remote.css";
import { RemoteApp } from "./RemoteApp";

// No pinch zoom. iOS ignores user-scalable=no, but not this. One finger, which scrolls, sends no gesture events
for (const type of ["gesturestart", "gesturechange"]) document.addEventListener(type, (e) => e.preventDefault(), { passive: false });

const root = createRoot(document.getElementById("root")!);
void initLang()
  .catch(() => {})
  .finally(() =>
    root.render(
      <StrictMode>
        <RemoteApp />
      </StrictMode>,
    ),
  );
