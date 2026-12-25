#!/usr/bin/env node
/**
 * 启动 Gateway 独立服务：
 *   node --import ./scripts/workspace-ts-loader.mjs packages/gateway/bin/hl-gateway.mjs
 * 环境变量：HL_GATEWAY_DATA（默认 ~/.hl/gateway）、HL_GATEWAY_PORT（默认 2077）、HL_GATEWAY_HOST（默认 127.0.0.1）、
 * HL_GATEWAY_PUBLIC_URL、HL_GATEWAY_ADMIN_USER / HL_GATEWAY_ADMIN_PASSWORD
 */
import os from "node:os";
import path from "node:path";
import pkg from "../package.json" with { type: "json" };
import { startGateway } from "../src/index.ts";

const dataDir = process.env.HL_GATEWAY_DATA?.trim() || path.join(os.homedir(), ".hl", "gateway");
const port = Number(process.env.HL_GATEWAY_PORT || 2077);
const host = process.env.HL_GATEWAY_HOST || "127.0.0.1";
const publicUrl = process.env.HL_GATEWAY_PUBLIC_URL;
const entryPort = process.env.HL_GATEWAY_ENTRY_PORT?.trim() ? Number(process.env.HL_GATEWAY_ENTRY_PORT) : undefined;
const entryHost = process.env.HL_GATEWAY_ENTRY_HOST?.trim() || "127.0.0.1";
const entryPublicUrl = process.env.HL_GATEWAY_ENTRY_PUBLIC_URL;
const gateway = await startGateway({
  dataDir,
  port,
  host,
  version: pkg.version,
  // 结构化 JSON 日志输出到 stdout（systemd/journald 收集）：访问日志、心跳超时、持久化失败等
  logger: (event) => console.log(JSON.stringify(event)),
  ...(publicUrl ? { publicUrl } : {}),
  ...(entryPublicUrl ? { entryPublicUrl } : {}),
  ...(entryPort !== undefined ? { entryPort, entryHost } : {}),
});
console.log(`HL Gateway listening: ${gateway.url}`);
if (gateway.entryUrl) console.log(`HL Gateway user entry listening: ${gateway.entryUrl}`);
if (gateway.bootstrapToken) {
  console.log(`Gateway bootstrap token: ${gateway.bootstrapToken}`);
  console.log(`POST ${gateway.url}/api/bootstrap { "token": "...", "username": "admin", "password": "..." }`);
}
const stop = async () => {
  await gateway.close();
  process.exit(0);
};
process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());
