#!/usr/bin/env node
// 真实执行手冒烟：用宿主配置里的 DeepSeek key 跑一次 code_task。
// 用法: node scripts/code-agent-live.mjs [provider]
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  CodeAgentSessionStore,
  createCodeAgentTools,
  resetCodeAgentLocks,
} from "@hl/code-agents";

const exec = promisify(execFile);
const provider = process.argv[2] ?? "pi";
const model = process.argv[3];
const permission = process.argv[4] ?? "workspace-write";

async function readHostKey() {
  try {
    const raw = await readFile(path.join(os.homedir(), ".hl", "config.yaml"), "utf8");
    return /^\s*api_key:\s*(\S+)\s*$/m.exec(raw)?.[1];
  } catch {
    return undefined;
  }
}

const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-live-ws-"));
await exec("git", ["init", "-q"], { cwd: workspace });
await writeFile(path.join(workspace, "README.md"), "# live sandbox\n", "utf8");
await exec("git", ["add", "-A"], { cwd: workspace });
await exec("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "init"], {
  cwd: workspace,
});

const storeRoot = await mkdtemp(path.join(os.tmpdir(), "hl-live-store-"));
const key = await readHostKey();
const extraEnv = { PI_CODING_AGENT_DIR: path.join(os.homedir(), ".hl", "code-agents", "pi-config") };
if (key) extraEnv.DEEPSEEK_API_KEY = key;

resetCodeAgentLocks();
const tools = createCodeAgentTools({
  botId: "live",
  workspace,
  settings: { provider, permission, ...(model ? { model } : {}) },
  store: new CodeAgentSessionStore(storeRoot),
  extraEnv,
});

const codeTask = tools.find((tool) => tool.name === "code_task");
if (!codeTask) throw new Error("code_task not registered for provider " + provider);

console.log(`[live] provider=${provider} model=${model ?? "(adapter default)"} workspace=${workspace}`);
console.log(`[live] key=${key ? "found" : "missing"}`);

const started = Date.now();
const result = await codeTask.run(
  {
    goal: "在仓库里新建 greet.js，导出一个返回 'hello' 的函数。",
    acceptance: "greet.js 存在，内容有 export 且包含 hello。",
    constraints: "只改这个文件，不要动 README.md。",
  },
  {
    turnId: "live-turn",
    runId: "live-run",
    workspace,
    signal: new AbortController().signal,
    log: () => undefined,
    budget: { maxSteps: 10, maxToolCalls: 20 },
    callId: "live-call",
  },
);

console.log(`[live] ok=${result.ok} elapsed=${Date.now() - started}ms`);
console.log("[live] content:\n" + result.content);
console.log("[live] meta:", JSON.stringify(result.meta, null, 2));

const status = await exec("git", ["-C", workspace, "status", "--porcelain"]);
console.log("[live] git status:\n" + (status.stdout || "(clean)"));

resetCodeAgentLocks();
// 子进程退出与目录句柄释放有时间差，清理失败不算测试失败
await new Promise((resolve) => setTimeout(resolve, 500));
for (const dir of [workspace, storeRoot]) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rm(dir, { recursive: true, force: true });
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}
