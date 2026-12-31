import { fileURLToPath } from "node:url";
import path from "node:path";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

const target = process.env.HL_WEB_URL ?? "http://127.0.0.1:8787";
const webRoot = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [react(), tailwindcss()],
  resolve: {
    // packages/client 自带一份 node_modules 时会出现两份 React：
    // 打包后 hooks dispatcher 对不上，整页白屏，同时白白多算一份运行时。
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
      input: {
        main: path.resolve(webRoot, "index.html"),
        avatar: path.resolve(webRoot, "avatar.html"),
      },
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
          if (
            /\/node_modules\/(?:three|@react-three|three-stdlib|troika-|maath|its-fine|suspend-react|camera-controls|react-use-measure|meshline|@use-gesture|@mediapipe|glsl-noise|bidi-js|webgl-sdf-generator|potpack|@monogrid)\//.test(
              id,
            )
          ) {
            return "three";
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
