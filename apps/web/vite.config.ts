import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const target = process.env.HL_WEB_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: [
      // @hl/client 在 node_modules 里是 pnpm 安装时的陈旧副本，
      // 开发时统一指向 workspace 源码，避免热更新读到旧代码。
      {
        find: "@hl/client",
        replacement: fileURLToPath(new URL("../../packages/client/src", import.meta.url)),
      },
    ],
  },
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
