#!/usr/bin/env node
/**
 * 外置插件示例后端：不依赖 @hl/plugin-sdk，直接实现 stdio NDJSON JSON-RPC 协议。
 * 宿主会以 plugin.json 所在目录为 cwd 启动本进程，并注入 HL_PLUGIN_ID / HL_PLUGIN_DATA_DIR。
 */
import readline from "node:readline";

let pluginId = process.env.HL_PLUGIN_ID ?? "hello-iframe";
let dataDir = process.env.HL_PLUGIN_DATA_DIR ?? "";
let count = 0;

const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const log = (...args) => process.stderr.write(`[hello-iframe] ${args.join(" ")}\n`);
const emit = (type, payload) => send({ jsonrpc: "2.0", method: "event", params: { type, payload } });

function handle(request) {
  const { id, method, params = {} } = request;
  if (method === "ping") {
    reply(id, { ok: true, ts: Date.now() });
    return;
  }
  if (method === "initialize") {
    pluginId = typeof params.pluginId === "string" ? params.pluginId : pluginId;
    dataDir = typeof params.dataDir === "string" ? params.dataDir : dataDir;
    log(`initialized plugin=${pluginId} dataDir=${dataDir}`);
    reply(id, { protocolVersion: 1, tools: ["hello_world"], uiApi: ["getGreeting", "bump"] });
    return;
  }
  if (method === "tools/call") {
    if (params.name !== "hello_world") {
      fail(id, -32601, `unknown tool: ${String(params.name)}`);
      return;
    }
    const name = typeof params.args?.name === "string" && params.args.name.trim() ? params.args.name.trim() : "世界";
    reply(id, { ok: true, content: `你好，${name}！这是来自外置插件 hello-iframe 的问候。`, meta: { count } });
    return;
  }
  if (method === "ui/call") {
    if (params.method === "getGreeting") {
      reply(id, { message: `你好，来自外置插件！已点击 ${count} 次`, count });
      return;
    }
    if (params.method === "bump") {
      count += 1;
      emit("greeting.changed", { count });
      reply(id, { count });
      return;
    }
    fail(id, -32601, `unknown ui method: ${String(params.method)}`);
    return;
  }
  fail(id, -32601, `unknown method: ${String(method)}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    log("ignored non-JSON line");
    return;
  }
  if (!message || typeof message.method !== "string" || !("id" in message)) return;
  try {
    handle(message);
  } catch (error) {
    fail(message.id, -32603, error instanceof Error ? error.message : String(error));
  }
});
rl.on("close", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
