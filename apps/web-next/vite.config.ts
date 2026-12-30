import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const target = process.env.HL_WEB_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: fileURLToPath(new URL("../web/public", import.meta.url)),
  plugins: [react(), tailwindcss()],
  resolve: {
    dedupe: ["react", "react-dom"],
    alias: [
      {
        find: "@hl/client-next",
        replacement: fileURLToPath(new URL("../../packages/client-next/src", import.meta.url)),
      },
      {
        find: "@hl/client",
        replacement: fileURLToPath(new URL("../../packages/client/src", import.meta.url)),
      },
      {
        find: "@hl/contracts",
        replacement: fileURLToPath(new URL("../../packages/contracts/src", import.meta.url)),
      },
      {
        find: "@hl/transport",
        replacement: fileURLToPath(new URL("../../packages/transport/src", import.meta.url)),
      },
    ],
  },
  server: {
    port: 5174,
    proxy: {
      "/api": { target, changeOrigin: true, ws: true },
      "/auth": { target, changeOrigin: true },
      "/gateway-api": { target, changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks: (id) => {
          if (!id.includes("node_modules")) return undefined;
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return "react";
          // 编辑器核心独立分包；语言包（@codemirror/lang-*）与对应 @lezer 语法保持动态按需加载。
          if (
            /\/node_modules\/(?:codemirror|@codemirror\/(?!lang-)|@lezer\/(?:common|highlight|lr)|crelt|style-mod|w3c-keyname)\//.test(
              id,
            )
          ) {
            return "code-editor";
          }
          if (/@radix-ui|sonner|cmdk/.test(id)) return "ui-vendor";
          if (/react-markdown|remark-|rehype-|unified|micromark|mdast|hast|highlight\.js|lowlight/.test(id)) {
            return "markdown";
          }
          if (/lucide-react/.test(id)) return "icons";
          return undefined;
        },
      },
    },
  },
});
