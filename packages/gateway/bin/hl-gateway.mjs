#!/usr/bin/env node
/**
 * 启动 Gateway 独立服务：
 *   node --import ./scripts/workspace-ts-loader.mjs packages/gateway/bin/hl-gateway.mjs
 * 配置由 kernel/loadGatewayConfig 统一解析：
 *   HL_GATEWAY_DATA（默认 ~/.hl/gateway）、HL_GATEWAY_PORT（默认 2077）、HL_GATEWAY_HOST（默认 127.0.0.1）、
 *   HL_GATEWAY_PUBLIC_URL、HL_GATEWAY_ADMIN_USER / HL_GATEWAY_ADMIN_PASSWORD 等（见 kernel/config.ts）
 */
import pkg from "../package.json" with { type: "json" };
import { startGateway } from "../src/index.ts";
import { GatewayConfigError, createLogger, loadGatewayConfig } from "../src/kernel/index.ts";

let config;
try {
  config = loadGatewayConfig(process.env, { version: pkg.version });
} catch (error) {
  if (error instanceof GatewayConfigError) {
    console.error(`HL Gateway configuration error: ${error.message}`);
    process.exit(1);
  }
  throw error;
}

const logger = createLogger({
  sink: (entry) => console.log(JSON.stringify(entry)),
  level: config.logging.level,
});

const { server, auth, limits, p2p, transport } = config;
const gateway = await startGateway({
  config,
  dataDir: config.dataDir,
  port: server.port,
  host: server.host,
  version: config.version,
  // 结构化 JSON 日志输出到 stdout（systemd/journald 收集）：访问日志、心跳超时、持久化失败等
  logger,
  ...(server.publicUrl ? { publicUrl: server.publicUrl } : {}),
  ...(server.entry.publicUrl ? { entryPublicUrl: server.entry.publicUrl } : {}),
  ...(server.entry.enabled && server.entry.port !== undefined
    ? { entryPort: server.entry.port, entryHost: server.entry.host }
    : {}),
  ...(auth.adminUsername && auth.adminPassword
    ? { admin: { username: auth.adminUsername, password: auth.adminPassword } }
    : {}),
  transportV2: transport.v2,
  p2pEnabled: p2p.enabled,
  stunUrls: p2p.stunUrls,
  turnUrls: p2p.turnUrls,
  ...(p2p.turnSecret !== undefined ? { turnSecret: p2p.turnSecret } : {}),
  trafficLimitBytes: limits.dailyTrafficLimitMb * 1024 * 1024,
  userTrafficLimitBytes: limits.userDailyTrafficLimitMb * 1024 * 1024,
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
