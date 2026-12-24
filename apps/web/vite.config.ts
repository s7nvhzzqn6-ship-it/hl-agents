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
        find: "@hl/contracts",
        replacement: fileURLToPath(new URL("../../packages/contracts/src", import.meta.url)),
      },
    ],
  },
  server: {
    port: 5173,
    proxy: {
      // 终端 WebSocket 走同源 /api/shell/ws，需开启 ws 升级转发到内嵌 host
      "/api": { target, changeOrigin: true, ws: true },
      "/auth": { target, changeOrigin: true },
      // Gateway 同源代理由 host 提供；开发态页面在 Vite，必须一并转发 /gateway-api
      "/gateway-api": { target, changeOrigin: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // 把 Markdown、OpenUI 渲染链路与二维码库拆出去，避免主 chunk 过大
        manualChunks: (id) => {
          // Vite 动态加载预加载助手：单独成块，避免落在按需加载的 OpenUI chunk 里被主包静态引用
          if (id.includes("vite/preload-helper")) return "runtime";
          if (!id.includes("node_modules")) return undefined;
          // React 运行时必须独立成块：否则按需加载的 OpenUI chunk 会吸走 React，
          // 主包反过来静态依赖 OpenUI chunk，懒加载失效、首屏又变回加载整包。
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return "react";
          if (id.includes("qrcode")) return "qrcode";
          if (/@openuidev|\/zod@|\/zod\//.test(id)) return "openui";
          // 代码高亮单独成块：首屏没有围栏代码块时不下载，也不拖慢主 Markdown 解析
          if (/rehype-highlight|lowlight|highlight\.js/.test(id)) return "highlight";
          if (/react-markdown|remark-|rehype-|micromark|mdast|hast|unified/.test(id)) {
            return "markdown";
          }
          return undefined;
        },
      },
    },
  },
});
