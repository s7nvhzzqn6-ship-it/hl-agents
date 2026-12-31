// configurable protocol fixture for plugin supervisor tests
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const dataDir = process.env.HL_PLUGIN_DATA_DIR ?? ".";

function envFlag(name, fallback = "0") {
  const value = process.env[name];
  return value === undefined ? fallback : value;
}

if (envFlag("FIXTURE_CRASH_ON_START") === "1") {
  process.stderr.write("crash on start\n");
  process.exit(1);
}

try {
  fs.mkdirSync(dataDir, { recursive: true });
} catch {
  // ignore
}

const crashStarts = Number(envFlag("FIXTURE_CRASH_STARTS", "0")) || 0;
if (crashStarts > 0) {
  const counterFile = path.join(dataDir, "starts.count");
  let count = 0;
  try {
    count = Number(fs.readFileSync(counterFile, "utf8")) || 0;
  } catch {
    count = 0;
  }
  count += 1;
  try {
    fs.writeFileSync(counterFile, String(count));
  } catch {
    // ignore
  }
  if (count <= crashStarts) {
    process.stderr.write(`crash on start ${count}/${crashStarts}\n`);
    process.exit(1);
  }
} else {
  try {
    fs.writeFileSync(path.join(dataDir, "starts.count"), "1");
  } catch {
    // ignore
  }
}

try {
  fs.writeFileSync(path.join(dataDir, "plugin.pid"), String(process.pid));
} catch {
  // ignore
}

const allToolNames = [
  "echo",
  "slow",
  "hang",
  "crash",
  "spam-events",
  "big-event",
  "emit",
  "stderr",
  "noisy",
  "garbage",
  "rpc-error",
  "bad-result",
];
const allUiNames = ["echoUi", "failUi"];

function parseList(value) {
  if (!value) return null;
  const items = value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? items : null;
}

const onlyTools = parseList(process.env.FIXTURE_ONLY_TOOLS);
const onlyUi = parseList(process.env.FIXTURE_ONLY_UI);
const reportedTools = onlyTools ? allToolNames.filter((name) => onlyTools.includes(name)) : [...allToolNames];
const reportedUi = onlyUi ? allUiNames.filter((name) => onlyUi.includes(name)) : [...allUiNames];

if (envFlag("FIXTURE_NOISY_STDOUT") === "1") {
  process.stdout.write("this is not json noise\n");
}
if (envFlag("FIXTURE_STDERR_ON_START") === "1") {
  process.stderr.write("startup stderr line\n");
}

function send(message) {
  try {
    process.stdout.write(JSON.stringify(message) + "\n");
  } catch {
    // ignore
  }
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function respondError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: "2.0", id, error });
}

function emit(type, payload) {
  send({ jsonrpc: "2.0", method: "event", params: { type, payload } });
}

const silentPing = envFlag("FIXTURE_SILENT_PING") === "1";
let shuttingDown = false;

function handleMessage(message) {
  if (!message || typeof message !== "object" || message.id === undefined) return;
  const { id, method, params } = message;

  if (method === "ping") {
    if (!silentPing) respond(id, { ok: true, ts: Date.now() });
    return;
  }

  if (method === "shutdown") {
    respond(id, { ok: true });
    process.stderr.write("shutdown\n");
    shutdown();
    return;
  }

  if (method === "initialize") {
    if (envFlag("FIXTURE_INIT_HANG") === "1") return;
    if (envFlag("FIXTURE_BAD_INIT_RPC") === "1") {
      respondError(id, -32603, "initialize exploded");
      return;
    }
    const protocolVersion = Number(envFlag("FIXTURE_PROTOCOL_VERSION", "1")) || 1;
    const extraTools = parseList(process.env.FIXTURE_EXTRA_TOOLS) ?? [];
    const extraUi = parseList(process.env.FIXTURE_EXTRA_UI) ?? [];
    respond(id, {
      protocolVersion,
      tools: [...reportedTools, ...extraTools],
      uiApi: [...reportedUi, ...extraUi],
    });
    return;
  }

  if (method === "tools/call") {
    const name = params && typeof params.name === "string" ? params.name : "";
    const args = params && params.args && typeof params.args === "object" ? params.args : {};
    if (!reportedTools.includes(name)) {
      respondError(id, -32601, `unknown tool: ${name}`);
      return;
    }
    switch (name) {
      case "echo": {
        const text = args.text === undefined ? "" : String(args.text);
        respond(id, { ok: true, content: `echo:${text}`, meta: { pluginId: process.env.HL_PLUGIN_ID ?? "", dataDir: process.env.HL_PLUGIN_DATA_DIR ?? "" } });
        return;
      }
      case "slow": {
        const ms = typeof args.ms === "number" && args.ms >= 0 ? args.ms : 100;
        setTimeout(() => {
          if (shuttingDown) return;
          respond(id, { ok: true, content: `slept:${ms}` });
        }, ms);
        return;
      }
      case "hang": {
        // 同步死循环，阻塞事件循环（心跳 ping 无法得到响应）
        for (;;) {
          // spin
        }
      }
      case "crash": {
        process.exit(1);
        return;
      }
      case "spam-events": {
        const count = typeof args.count === "number" && args.count > 0 ? Math.floor(args.count) : 10;
        const type = typeof args.type === "string" ? args.type : "spam";
        for (let i = 0; i < count; i += 1) {
          emit(type, { i });
        }
        respond(id, { ok: true, content: `spammed:${count}` });
        return;
      }
      case "big-event": {
        const size = typeof args.size === "number" && args.size > 0 ? Math.floor(args.size) : 10000;
        const type = typeof args.type === "string" ? args.type : "big";
        emit(type, { blob: "x".repeat(size) });
        respond(id, { ok: true, content: `big:${size}` });
        return;
      }
      case "emit": {
        const type = typeof args.type === "string" ? args.type : "event";
        emit(type, args.payload);
        respond(id, { ok: true, content: "emitted" });
        return;
      }
      case "stderr": {
        const text = args.text === undefined ? "stderr line" : String(args.text);
        process.stderr.write(text + "\n");
        respond(id, { ok: true, content: "stderr-written" });
        return;
      }
      case "noisy": {
        const text = args.text === undefined ? "not json" : String(args.text);
        process.stdout.write(text + "\n");
        respond(id, { ok: true, content: "noisy-written" });
        return;
      }
      case "garbage": {
        process.stdout.write('{"invalid":"protocol"}\n');
        return;
      }
      case "rpc-error": {
        const message = args.message === undefined ? "tool exploded" : String(args.message);
        respondError(id, -32603, message);
        return;
      }
      case "bad-result": {
        respond(id, { bad: true });
        return;
      }
      default: {
        respondError(id, -32601, `unknown tool: ${name}`);
        return;
      }
    }
  }

  if (method === "ui/call") {
    const uiMethod = params && typeof params.method === "string" ? params.method : "";
    const uiParams = params ? params.params : undefined;
    if (!reportedUi.includes(uiMethod)) {
      respondError(id, -32601, `unknown ui method: ${uiMethod}`);
      return;
    }
    if (uiMethod === "echoUi") {
      respond(id, uiParams === undefined ? null : uiParams);
      return;
    }
    if (uiMethod === "failUi") {
      const code =
        uiParams && typeof uiParams === "object" && typeof uiParams.code === "string"
          ? uiParams.code
          : undefined;
      respondError(id, -32603, "ui failed", code ? { code } : undefined);
      return;
    }
    respondError(id, -32601, `unknown ui method: ${uiMethod}`);
    return;
  }

  respondError(id, -32601, `unknown method: ${String(method)}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    return;
  }
  handleMessage(message);
});

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  setTimeout(() => process.exit(0), 5);
}

rl.on("close", shutdown);
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
