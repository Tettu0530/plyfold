// The page a paired phone opens (Plyfold Remote). It runs in the phone's browser, so nothing here may use Tauri or the
// app's store
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { initLang } from "@/i18n";
import "@/index.css";
import "./remote.css";
import { watchInstall } from "./install";
import { savedLang, startTheme, startType } from "./look";
import { RemoteApp } from "./RemoteApp";

startTheme();
startType();
watchInstall();

// No pinch zoom. iOS ignores user-scalable=no, but not this. One finger, which scrolls, sends no gesture events
for (const type of ["gesturestart", "gesturechange"]) document.addEventListener(type, (e) => e.preventDefault(), { passive: false });

// iOS lays its keyboard over the page and pushes the page up. Shrink the page to what is left instead, so its title and
// the message box are both in view
const viewport = window.visualViewport;
const fit = () => {
  if (!viewport) return;
  const style = document.documentElement.style;
  if (window.innerHeight - viewport.height > 120) {
    style.setProperty("--screen", `${viewport.height}px`);
    style.setProperty("--keyboard", `${window.innerHeight - viewport.height}px`);
    style.setProperty("--home", "0px");
    window.scrollTo(0, 0);
  } else {
    for (const name of ["--screen", "--keyboard", "--home"]) style.removeProperty(name);
  }
};
viewport?.addEventListener("resize", fit);

const root = createRoot(document.getElementById("root")!);
void initLang(savedLang())
  .catch(() => {})
  .finally(() =>
    root.render(
      <StrictMode>
        <RemoteApp />
      </StrictMode>,
    ),
  );
