#!/usr/bin/env node
// 只做到 session/new，打印 configOptions / modes，不发起 prompt（不消耗额度）
// 用法: node scripts/acp-info.mjs <codebuddy|pi>
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";

const TARGETS = {
  codebuddy: { cmd: "codebuddy", args: ["--acp"] },
  pi: { cmd: "pi-acp", args: [] },
};

const name = process.argv[2] ?? "codebuddy";
const target = TARGETS[name];
if (!target) {
  console.error("unknown target:", name);
  process.exit(2);
}

const binDir = path.join(os.homedir(), ".hl", "code-agents", "node_modules", ".bin");
const exe = path.join(binDir, process.platform === "win32" ? `${target.cmd}.cmd` : target.cmd);
const cwd = process.cwd();

const child = spawn(exe, target.args, {
  cwd,
  stdio: ["pipe", "pipe", "pipe"],
  shell: process.platform === "win32",
  env: { ...process.env, DISABLE_AUTOUPDATER: "1" },
});

let nextId = 1;
const pending = new Map();
let buffer = "";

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
      continue;
    }
    if (msg.id !== undefined && msg.method) {
      // 只回最小答复，避免 agent 卡在权限/文件回调上
      send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } });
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
  }
});

try {
  const init = await request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
  });
  console.log("agentInfo:", JSON.stringify(init?.agentInfo ?? {}));
  console.log("authMethods:", JSON.stringify(init?.authMethods ?? []));

  const session = await request("session/new", { cwd, mcpServers: [] });
  console.log("\n== session ==");
  console.log("sessionId:", session?.sessionId);
  console.log("modes:", JSON.stringify(session?.modes ?? null, null, 2));
  console.log("\n== configOptions ==");
  for (const option of session?.configOptions ?? []) {
    const id = option.id ?? option.configId;
    const values = (option.options ?? []).map((o) => o.value ?? o.id).filter(Boolean);
    console.log(`- ${id} (current=${option.currentValue ?? option.value ?? "?"})`);
    for (const value of values) console.log(`    ${value}`);
  }
} catch (error) {
  console.error("FAILED:", error.message);
  process.exitCode = 1;
} finally {
  try {
    child.stdin.end();
  } catch {}
  setTimeout(() => {
    child.kill();
    process.exit(process.exitCode ?? 0);
  }, 800);
}
