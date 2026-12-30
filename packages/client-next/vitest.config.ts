import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: "@hl/contracts", replacement: fileURLToPath(new URL("../contracts/src/index.ts", import.meta.url)) },
      { find: "@hl/client", replacement: fileURLToPath(new URL("../client/src", import.meta.url)) },
      { find: "@hl/client-next", replacement: fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
    ],
  },
  test: {
    name: "client-next",
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    css: false,
    maxWorkers: process.env.HL_UNIT_WORKERS
      ? Math.max(1, Number(process.env.HL_UNIT_WORKERS) || 1)
      : 8,
    sequence: { groupOrder: 0 },
  },
});
