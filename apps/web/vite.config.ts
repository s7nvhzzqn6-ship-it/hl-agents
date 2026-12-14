import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const target = process.env.HL_WEB_URL ?? "http://127.0.0.1:8787";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), tailwindcss()],
  resolve: {
    // packages/client 自带一份 node_modules 时会出现两份 React：
    // 打包后 hooks dispatcher 对不上，整页白屏，同时白白多算一份运行时。
    dedupe: ["react", "react-dom"],
    alias: [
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
      // 终端 WebSocket 走同源 /api/shell/ws，需开启 ws 升级转发到内嵌 host
      "/api": { target, changeOrigin: true, ws: true },
      "/auth": { target, changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // 把 Markdown、OpenUI 渲染链路与二维码库拆出去，避免主 chunk 过大
        manualChunks: (id) => {
          if (!id.includes("node_modules")) return undefined;
          if (id.includes("qrcode")) return "qrcode";
          if (/@openuidev|\/zod@|\/zod\//.test(id)) return "openui";
          if (/react-markdown|remark-|rehype-|micromark|mdast|hast|unified|highlight\.js/.test(id)) {
            return "markdown";
          }
          return undefined;
        },
      },
    },
  },
});
