#!/usr/bin/env node
// 验证 session/load 能否在"新进程"里续接已有会话。
// 用法: node scripts/acp-resume.mjs <codebuddy|pi> [sessionId]
// 不传 sessionId 时先建一个会话并 prompt 一句话，再用它的 id 重开。
import { spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { mkdtemp, writeFile } from "node:fs/promises";

const TARGETS = {
  codebuddy: { cmd: "codebuddy", args: ["--acp"], model: "hy4flash" },
  pi: { cmd: "pi-acp", args: [] },
};

const name = process.argv[2] ?? "codebuddy";
const target = TARGETS[name];
if (!target) throw new Error("unknown target: " + name);

const binDir = path.join(os.homedir(), ".hl", "code-agents", "node_modules", ".bin");
const exe = path.join(binDir, process.platform === "win32" ? `${target.cmd}.cmd` : target.cmd);
const cwd = await mkdtemp(path.join(os.tmpdir(), "hl-acp-resume-"));
await writeFile(path.join(cwd, "README.md"), "# Resume probe\n", "utf8");

function connect() {
  const child = spawn(exe, target.args, {
    cwd,
    stdio: ["pipe", "pipe", "pipe"],
    shell: process.platform === "win32",
    env: {
      ...process.env,
      DISABLE_AUTOUPDATER: "1",
      PI_CODING_AGENT_DIR: path.join(os.homedir(), ".hl", "code-agents", "pi-config"),
    },
  });
  let nextId = 1;
  let buffer = "";
  const pending = new Map();
  const chunks = [];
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
        // 权限请求：选第一个允许项；fs 请求：回空结果
        if (msg.method === "session/request_permission") {
          const option = (msg.params?.options ?? []).find((o) => o.kind === "allow_once") ?? msg.params?.options?.[0];
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "selected", optionId: option?.optionId } } }) + "\n");
        } else {
          child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\n");
        }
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
      if (msg.method === "session/update") {
        const u = msg.params?.update;
        if (u?.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string") {
          chunks.push(u.content.text);
        }
      }
    }
  });
  return {
    child,
    chunks,
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject, method });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    close() {
      try { child.stdin.end(); } catch {}
      setTimeout(() => child.kill(), 300);
    },
  };
}

async function prompt(conn, text) {
  conn.chunks.length = 0;
  const result = await conn.request("session/prompt", {
    sessionId: conn.sessionId,
    prompt: [{ type: "text", text }],
  });
  return { stopReason: result?.stopReason, text: conn.chunks.join("").trim() };
}

try {
  let sessionId = process.argv[3];
  if (!sessionId) {
    const first = connect();
    await first.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
    });
    const created = await first.request("session/new", { cwd, mcpServers: [] });
    first.sessionId = created.sessionId;
    const caps = await first.request("session/load", { sessionId: created.sessionId, cwd, mcpServers: [] }).then(
      () => "load-ok",
      (e) => "load-failed: " + e.message,
    );
    console.log("[first] sessionId:", created.sessionId);
    console.log("[first] session/load 在同一进程:", caps);
    if (target.model) {
      await first.request("session/set_config_option", {
        sessionId: created.sessionId, configId: "model", value: target.model,
      });
    }
    const answer = await prompt(first, "Remember this code word: BANANA7. Reply with just OK.");
    console.log("[first] prompt:", JSON.stringify(answer));
    sessionId = created.sessionId;
    first.close();
    await new Promise((r) => setTimeout(r, 600));
  }

  const second = connect();
  const init = await second.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
  });
  console.log("[second] loadSession:", init?.agentCapabilities?.loadSession);
  let loaded;
  try {
    loaded = await second.request("session/load", { sessionId, cwd, mcpServers: [] });
    console.log("[second] session/load OK:", JSON.stringify(loaded?.sessionId ?? sessionId));
  } catch (error) {
    console.log("[second] session/load FAILED:", error.message);
    process.exitCode = 1;
    second.close();
    process.exit(process.exitCode);
  }
  second.sessionId = loaded?.sessionId ?? sessionId;
  // load 之后要重新应用模型，否则落回 provider 默认模型（可能已限额）
  if (target.model) {
    await second.request("session/set_config_option", {
      sessionId: second.sessionId, configId: "model", value: target.model,
    });
  }
  const answer = await prompt(second, "What code word did I ask you to remember? Reply with only the word.");
  console.log("[second] prompt:", JSON.stringify(answer));
  console.log("[second] 记忆延续:", /BANANA7/i.test(answer.text ?? "") ? "YES" : "NO");
  second.close();
} catch (error) {
  console.error("FAILED:", error.message);
  process.exitCode = 1;
}
setTimeout(() => process.exit(process.exitCode ?? 0), 1000);
