import path from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";

// All desktop WebViews (safari17 / WebView2 / WebKitGTK) support .woff2 natively; drop legacy .woff/.ttf KaTeX fallbacks
function katexWoff2Only(): Plugin {
  return {
    name: "katex-woff2-only",
    enforce: "pre",
    transform(code, id) {
      if (!id.includes("katex") || !id.endsWith(".css")) return null;
      return {
        code: code.replace(/,\s*url\(["']?[^)"']+\.(?:woff|ttf)(?:[?#][^)"']*)?["']?\)\s*format\(["'][^)"']+["']\)/gi, ""),
        map: null,
      };
    },
  };
}

// Tauri expects the dev server on a fixed port
export default defineConfig({
  plugins: [katexWoff2Only(), react(), tailwindcss()],
  resolve: { alias: { "@": path.resolve(import.meta.dirname, "src") } },
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "safari17", outDir: "dist" },
  test: { environment: "node" },
});
