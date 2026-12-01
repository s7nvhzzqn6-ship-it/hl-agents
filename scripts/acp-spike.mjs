#!/usr/bin/env node
// ACP 可行性探针（P0 临时脚本，验证完可删）
// 用法: node scripts/acp-spike.mjs <codebuddy|pi> [cwd] [prompt]
//
// 目的不是做一个好用的客户端，而是把六件事看清楚：
//   1. 是否走 client 的 fs/* 回调     2. Windows .cmd 能否拉起
//   3. cwd 是否落在 workspace          4. request_permission 的形态
//   5. 有没有只读模式 / model configId 6. --version 输出格式
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const TARGETS = {
  codebuddy: { cmd: "codebuddy", args: ["--acp"] },
  pi: { cmd: "pi-acp", args: [] },
};

const name = process.argv[2] ?? "codebuddy";
const cwd = path.resolve(process.argv[3] ?? process.cwd());
const prompt =
  process.argv[4] ??
  "List the files in the current directory, then show the first line of README.md. Do not modify anything.";

const target = TARGETS[name];
if (!target) {
  console.error(`unknown target: ${name} (expected ${Object.keys(TARGETS).join("|")})`);
  process.exit(2);
}

const binDir = path.join(os.homedir(), ".hl", "code-agents", "node_modules", ".bin");
const exe = path.join(binDir, process.platform === "win32" ? `${target.cmd}.cmd` : target.cmd);

const stats = {
  fsRead: 0,
  fsWrite: 0,
  terminal: 0,
  permission: 0,
  updates: 0,
  unknownAgentCalls: new Set(),
};
const startedAt = Date.now();

const log = (...args) => console.log("[spike]", ...args);

log(`target=${name} exe=${exe}`);
log(`cwd=${cwd}`);

const child = spawn(exe, target.args, {
  cwd,
  stdio: ["pipe", "pipe", "pipe"],
  shell: process.platform === "win32",
  env: { ...process.env, DISABLE_AUTOUPDATER: "1" },
});

let stderrTail = "";
child.stderr.on("data", (buf) => {
  stderrTail = (stderrTail + buf.toString()).slice(-4000);
});
child.on("error", (err) => {
  console.error("[spike] spawn failed:", err.message);
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (stderrTail.trim()) console.error("[spike] stderr tail:\n" + stderrTail.trim());
  console.error(`[spike] child exited code=${code} signal=${signal}`);
});

let nextId = 1;
const pending = new Map();

function send(msg) {
  child.stdin.write(JSON.stringify(msg) + "\n");
}

function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    send({ jsonrpc: "2.0", id, method, params });
  });
}

function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function respondError(id, message) {
  send({ jsonrpc: "2.0", id, error: { code: -32601, message } });
}

async function handleAgentRequest(msg) {
  const { id, method, params } = msg;
  switch (method) {
    case "session/update": {
      stats.updates += 1;
      const kind = params?.update?.sessionUpdate ?? "?";
      if (stats.updates <= 40) log(`update#${stats.updates} ${kind}`);
      return null;
    }
    case "session/request_permission": {
      stats.permission += 1;
      const options = params?.options ?? [];
      log("permission request:", JSON.stringify(params?.toolCall ?? {}).slice(0, 300));
      const allow =
        options.find((o) => o.kind === "allow_always") ??
        options.find((o) => o.kind === "allow_once") ??
        options[0];
      return { outcome: { outcome: "selected", optionId: allow?.optionId } };
    }
    case "fs/read_text_file": {
      stats.fsRead += 1;
      const abs = path.resolve(params.path);
      log("fs/read_text_file:", abs);
      try {
        let content = await readFile(abs, "utf8");
        if (typeof params.line === "number") {
          const lines = content.split("\n").slice(params.line - 1);
          content = lines.join("\n");
        }
        if (typeof params.limit === "number") {
          content = content.split("\n").slice(0, params.limit).join("\n");
        }
        return { content };
      } catch (err) {
        respondError(id, `read failed: ${err.message}`);
        return undefined;
      }
    }
    case "fs/write_text_file": {
      stats.fsWrite += 1;
      log("fs/write_text_file (refused by spike):", params.path);
      respondError(id, "write disabled in spike");
      return undefined;
    }
    default: {
      if (method?.startsWith("terminal/")) {
        stats.terminal += 1;
        log("terminal callback:", method);
        respondError(id, "terminal disabled in spike");
        return undefined;
      }
      stats.unknownAgentCalls.add(method);
      log("unknown agent call:", method);
      respondError(id, `unsupported: ${method}`);
      return undefined;
    }
  }
}

let buffer = "";
child.stdout.on("data", (chunk) => {
  buffer += chunk.toString();
  let idx;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const raw = buffer.slice(0, idx).replace(/\r$/, "").trim();
    buffer = buffer.slice(idx + 1);
    if (!raw) continue;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      log("non-JSON line:", raw.slice(0, 200));
      continue;
    }
    if (msg.id !== undefined && msg.method) {
      void handleAgentRequest(msg).then((result) => {
        if (result !== undefined) respond(msg.id, result);
      });
      continue;
    }
    if (msg.id !== undefined) {
      const entry = pending.get(msg.id);
      if (!entry) continue;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(`${entry.method}: ${msg.error.message}`));
      else entry.resolve(msg.result);
      continue;
    }
    if (msg.method) {
      void handleAgentRequest(msg);
    }
  }
});

const timeoutMs = 120_000;
const timer = setTimeout(() => {
  console.error("[spike] TIMEOUT");
  child.kill("SIGKILL");
  process.exit(3);
}, timeoutMs);

try {
  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: false,
    },
  });
  log("initialize ok:", JSON.stringify(init).slice(0, 1200));

  const session = await request("session/new", { cwd, mcpServers: [] });
  log("session/new ok:", JSON.stringify(session).slice(0, 1500));

  const sessionId = session?.sessionId;
  if (!sessionId) throw new Error("no sessionId returned");

  const model = process.env.SPIKE_MODEL;
  if (model && (session?.configOptions ?? []).some((o) => (o.id ?? o.configId) === "model")) {
    await request("session/set_config_option", { sessionId, configId: "model", value: model });
    log("model set:", model);
  }

  const mode = process.env.SPIKE_MODE;
  if (mode) {
    try {
      const r = await request("session/set_mode", { sessionId, modeId: mode });
      log("set_mode ok:", JSON.stringify(r ?? {}));
    } catch (error) {
      log("set_mode failed:", error.message);
    }
    try {
      const r = await request("session/set_config_option", {
        sessionId,
        configId: "mode",
        value: mode,
      });
      log("set_config_option(mode) ok:", JSON.stringify(r ?? {}));
    } catch (error) {
      log("set_config_option(mode) failed:", error.message);
    }
  }

  const started = Date.now();
  const result = await request("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text: prompt }],
  });
  const durationMs = Date.now() - started;

  log("prompt done:", JSON.stringify(result).slice(0, 800));
  console.log("\n===== SUMMARY =====");
  console.log(
    JSON.stringify(
      {
        target: name,
        durationMs,
        stopReason: result?.stopReason,
        fsRead: stats.fsRead,
        fsWrite: stats.fsWrite,
        terminal: stats.terminal,
        permission: stats.permission,
        updates: stats.updates,
        unknownAgentCalls: [...stats.unknownAgentCalls],
        routesFs: stats.fsRead + stats.fsWrite > 0,
        totalMs: Date.now() - startedAt,
      },
      null,
      2,
    ),
  );
} catch (err) {
  console.error("[spike] FAILED:", err.message);
  if (stderrTail.trim()) console.error("[spike] stderr:\n" + stderrTail.trim());
  process.exitCode = 1;
} finally {
  clearTimeout(timer);
  try {
    child.stdin.end();
  } catch {}
  setTimeout(() => {
    child.kill();
    process.exit(process.exitCode ?? 0);
  }, 1500);
}
