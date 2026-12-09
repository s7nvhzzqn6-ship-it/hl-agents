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
      // workspace 包一律指向源码：node_modules 里是 pnpm 安装时的陈旧副本，
      // 新增导出后 Vite 预构建缓存也不会失效，按需加载会 import 到不存在的导出并整页白屏。
      {
        find: "@hl/client",
        replacement: fileURLToPath(new URL("../../packages/client/src", import.meta.url)),
      },
      {
        find: "@hl/protocol",
        replacement: fileURLToPath(new URL("../../packages/protocol/src", import.meta.url)),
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
