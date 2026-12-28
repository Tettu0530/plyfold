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
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "src"),
      // The Markdown editor's drag handle supports collaborative documents we never use: keep Yjs out of the bundle
      "@tiptap/y-tiptap": path.resolve(import.meta.dirname, "src/lib/stubs/yTiptap.ts"),
      "@tiptap/extension-collaboration": path.resolve(import.meta.dirname, "src/lib/stubs/yTiptap.ts"),
    },
  },
  clearScreen: false,
  server: { port: 1420, strictPort: true, watch: { ignored: ["**/src-tauri/**"] } },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: {
    target: "safari17",
    outDir: "dist",
    rolldownOptions: {
      // remote.html is the page phones open (Plyfold Remote)
      input: { main: path.resolve(import.meta.dirname, "index.html"), remote: path.resolve(import.meta.dirname, "remote.html") },
      output: {
        codeSplitting: {
          groups: [
            { name: "vendor-react", test: /node_modules[\\/](react|react-dom|scheduler|zustand)[\\/]/ },
            // hast-util-to-html is only used by shiki (syntax highlighting), which loads on demand: keep it out of here.
            // KaTeX and math plugins are desktop-only: keep them out of vendor-markdown so remote.html never loads them.
            {
              name: "vendor-markdown",
              test: /node_modules[\\/](react-markdown|remark-(?!math)|rehype-(?!katex)|unified|mdast-(?!util-math)|hast-(?!util-to-html)|micromark(?!-extension-math)|vfile|unist-|property-information|comma-separated-tokens|space-separated-tokens|decode-named-character-reference|character-entities)/,
              minShareCount: 2,
            },
            { name: "vendor-math", test: /node_modules[\\/](katex|remark-math|rehype-katex|mdast-util-math|micromark-extension-math)[\\/]/ },
            { name: "vendor-radix", test: /node_modules[\\/](@radix-ui|radix-ui)[\\/]/, minShareCount: 2 },
            { name: "vendor-icons", test: /node_modules[\\/]lucide-react[\\/]/, minShareCount: 2 },
          ],
        },
      },
    },
  },
  test: { environment: "node" },
});
