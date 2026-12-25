/**
 * 把远端 Agent Worker 打成单文件并生成 TS 常量，供宿主内联下发。
 * 桌面端把 host 打成单文件，运行时拿不到外部 dist，因此 worker 代码必须内联进源码。
 */
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HOST_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(HOST_DIR, "dist");
const OUT_FILE = path.join(OUT_DIR, "remote-agent-worker.mjs");
const TS_FILE = path.join(HOST_DIR, "src", "remote-agent-worker-bundle.ts");
const NODE_AGENT_TS_FILE = path.join(HOST_DIR, "src", "remote-node-agent-bundle.ts");

export async function buildRemoteAgentWorker() {
  const result = await build({
    absWorkingDir: path.resolve(HOST_DIR, "..", ".."),
    entryPoints: [path.join(HOST_DIR, "src", "remote-agent-worker.ts")],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    write: false,
    logLevel: "silent",
    sourcemap: false,
    loader: { ".py": "text", ".ps1": "text", ".cs": "text", ".swift": "text" },
  });
  await mkdir(OUT_DIR, { recursive: true });
  const code = result.outputFiles?.[0]?.text ?? "";
  await writeFile(OUT_FILE, code, { mode: 0o600 });
  const ts = [
    "/**",
    " * 由 scripts/build-remote-worker.mjs 生成：远端 Agent worker 打包产物（单文件 ESM）。",
    " * 内联为字符串常量，避免宿主运行时依赖外部 dist 文件。请勿手工编辑。",
    " */",
    "export const REMOTE_AGENT_WORKER_CODE = " + JSON.stringify(code) + ";",
    "",
  ].join("\n");
  await writeFile(TS_FILE, ts, { mode: 0o600 });

  // 节点 agent（单节点托管多 Bot 子进程）
  const agentResult = await build({
    absWorkingDir: path.resolve(HOST_DIR, "..", ".."),
    entryPoints: [path.join(HOST_DIR, "src", "remote-node-agent.ts")],
    bundle: true, platform: "node", target: "node22", format: "esm", write: false, logLevel: "silent", sourcemap: false, loader: { ".py": "text", ".ps1": "text", ".cs": "text", ".swift": "text" },
  });
  const agentCode = agentResult.outputFiles?.[0]?.text ?? "";
  await writeFile(NODE_AGENT_TS_FILE, [
    "/** 由 scripts/build-remote-worker.mjs 生成：节点 agent 单文件 bundle。请勿手工编辑。 */",
    "export const REMOTE_NODE_AGENT_CODE = " + JSON.stringify(agentCode) + ";",
    "",
  ].join("\n"), { mode: 0o600 });
  return OUT_FILE;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = await buildRemoteAgentWorker();
  console.log("remote agent worker built:", file);
}
