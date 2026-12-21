/**
 * API 契约快照：记录/对比 host 的 HTTP 契约，用于大重构前后行为不变校验。
 *
 * 用法：
 *   node --import ./scripts/workspace-ts-loader.mjs scripts/snapshot-api.mjs
 *   node --import ./scripts/workspace-ts-loader.mjs scripts/snapshot-api.mjs --compare <snapshot.json>
 *
 * 记录内容（不含任何真实数据）：
 *   - routes：从 server.ts 静态提取的 /api/* 字面量路由 + segments[1] 动态分派组
 *   - endpoints：一组稳定 GET 端点的响应结构签名（字段名 + 类型，值一律脱敏）
 *
 * 快照在临时 HL_HOME + FakeProvider 下启动，不读写用户数据、不调用真实模型。
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../tests/fixtures/fake-provider.ts";

const OUT = path.resolve("tests/replay/api-contract-before.json");
const SERVER_SRC = path.resolve("packages/host/src/server.ts");

const compareArg = process.argv.indexOf("--compare");
const comparePath = compareArg >= 0 ? process.argv[compareArg + 1] : undefined;
if (compareArg >= 0 && !comparePath) {
  console.error("--compare 需要一个快照文件路径");
  process.exit(2);
}

/** 静态提取路由面：字面量路由 + segments[1] 动态组 */
async function extractRoutes() {
  const src = await readFile(SERVER_SRC, "utf8");
  const literals = [...new Set(src.match(/\/api\/[a-zA-Z0-9_\/:.-]+/g) ?? [])]
    .filter((r) => !r.endsWith("/"))
    .sort();
  const groups = [...new Set(
    (src.match(/segments\[1\] === "[a-z-]+"/g) ?? []).map((m) => m.match(/"([a-z-]+)"/)[1]),
  )].sort();
  return { literals, groups };
}

/** 响应结构签名：只保留字段名与类型，不保留任何值 */
function shape(value, depth = 0) {
  if (depth > 6) return "deep";
  if (value === null) return "null";
  if (Array.isArray(value)) return value.length ? ["array", shape(value[0], depth + 1)] : "array[]";
  switch (typeof value) {
    case "object": {
      const out = {};
      for (const key of Object.keys(value).sort()) out[key] = shape(value[key], depth + 1);
      return out;
    }
    case "string": return "string";
    case "number": return "number";
    case "boolean": return "boolean";
    default: return typeof value;
  }
}

/** 稳定的只读 GET 端点：不触发副作用、不依赖真实模型/外部服务 */
const PROBE_ENDPOINTS = [
  "/api/health",
  "/api/meta",
  "/api/host",
  "/api/bots",
  "/api/bots/archived",
  "/api/settings",
  "/api/inbox",
  "/api/usage",
  "/api/diagnostics",
  "/api/fact-proposals",
  "/api/remote-connections",
  "/api/scheduled-tasks",
  "/api/workflows",
  "/api/workflow-runs",
  "/api/skills",
  "/api/mcp",
  "/api/connectors",
  "/api/plugins",
  "/api/vault",
  "/api/wechat/status",
  "/api/lan",
  "/api/home",
];

const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-api-snapshot-"));
let server;
try {
  const routes = await extractRoutes();
  const provider = new FakeProvider([]);
  server = await startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace,
      maxSteps: 1,
      maxToolCalls: 1,
      configPath: null,
    },
    provider,
    allowBash: false,
    dataDir: path.join(workspace, "web"),
    botsDir: path.join(workspace, "bots-registry"),
    skillsDir: path.join(workspace, "skills"),
    skillLocalDirs: [],
    port: 0,
  });

  const base = server.url.replace(/\/$/, "");
  const token = new URL(server.bootstrapUrl).searchParams.get("token");
  const authRes = await fetch(`${base}/auth?token=${encodeURIComponent(token)}`, { redirect: "manual" });
  const setCookie = authRes.headers.get("set-cookie");
  if (!setCookie) throw new Error("快照脚本未能获取会话 cookie");
  const cookie = setCookie.split(";")[0];

  const endpoints = {};
  for (const endpoint of PROBE_ENDPOINTS) {
    try {
      const res = await fetch(`${base}${endpoint}`, { headers: { cookie } });
      const text = await res.text();
      let payload;
      try { payload = JSON.parse(text); } catch { payload = text.slice(0, 200); }
      endpoints[endpoint] = { status: res.status, shape: shape(payload) };
    } catch (error) {
      endpoints[endpoint] = { status: -1, shape: "error: " + error.message };
    }
  }

  const snapshot = {
    version: 1,
    generatedAt: new Date().toISOString(),
    routes,
    endpoints,
  };

  if (comparePath) {
    const before = JSON.parse(await readFile(path.resolve(comparePath), "utf8"));
    const diffs = [];
    if (JSON.stringify(before.routes) !== JSON.stringify(snapshot.routes)) {
      diffs.push("routes: 路由面发生变化");
    }
    for (const endpoint of PROBE_ENDPOINTS) {
      const a = before.endpoints?.[endpoint];
      const b = snapshot.endpoints[endpoint];
      if (!a) { diffs.push(`${endpoint}: 基线缺失`); continue; }
      if (a.status !== b.status) diffs.push(`${endpoint}: 状态码 ${a.status} → ${b.status}`);
      if (JSON.stringify(a.shape) !== JSON.stringify(b.shape)) {
        diffs.push(`${endpoint}: 响应结构变化\n  before: ${JSON.stringify(a.shape)}\n  after:  ${JSON.stringify(b.shape)}`);
      }
    }
    if (diffs.length) {
      console.error("API 契约对比发现差异：\n" + diffs.join("\n"));
      process.exitCode = 1;
    } else {
      console.log(`API 契约对比通过：${routes.literals.length} 条字面量路由、${routes.groups.length} 个动态组、${PROBE_ENDPOINTS.length} 个端点结构一致。`);
    }
  } else {
    await writeFile(OUT, JSON.stringify(snapshot, null, 2) + "\n");
    console.log(`已写入 API 契约快照：${OUT}（${routes.literals.length} 条字面量路由、${routes.groups.length} 个动态组、${PROBE_ENDPOINTS.length} 个端点）`);
  }
} finally {
  await server?.close();
  await rm(workspace, { recursive: true, force: true });
}