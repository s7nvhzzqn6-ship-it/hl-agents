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
  },
});
