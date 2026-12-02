import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const target = process.env.HL_WEB_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target, changeOrigin: true },
      "/auth": { target, changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // 把 Markdown 渲染链路与二维码库拆出去，避免主 chunk 过大
        manualChunks: (id) => {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("qrcode")) return "qrcode";
          if (/react-markdown|remark-|rehype-|micromark|mdast|hast|unified|highlight\.js/.test(id)) {
            return "markdown";
          }
          return undefined;
        },
      },
    },
  },
});
