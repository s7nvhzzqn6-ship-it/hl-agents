/**
 * 统一测试入口：包装 Vitest CLI，补齐 suite 别名、报告目录、shard/changed 与耗时摘要。
 *
 * 常用：
 *   pnpm test                 # 默认快速门禁：unit + contract + client-next
 *   pnpm test:all             # 全部 project（unit/contract/e2e/next/client-next）
 *   pnpm test:e2e             # 只跑 e2e
 *   pnpm test:ui              # next + client-next
 *   pnpm test:changed         # 只跑受 git 改动影响的测试
 *   pnpm test --shard=1/4     # 分片
 */
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const vitestBin = path.join(root, "node_modules", "vitest", "vitest.mjs");

const FAST_PROJECTS = ["unit", "contract", "client-next"];
const ALL_PROJECTS = ["unit", "contract", "e2e", "next", "client-next"];
const SUITE_PROJECTS = {
  fast: FAST_PROJECTS,
  all: ALL_PROJECTS,
  unit: ["unit"],
  contract: ["contract"],
  e2e: ["e2e"],
  next: ["next"],
  "client-next": ["client-next"],
  ui: ["next", "client-next"],
};

const argv = process.argv.slice(2);
let projects = [];
let suite = "fast";
let watch = false;
let serial = false;
let changed = false;
let changedRef = "";
const passthrough = [];

function addProjects(value) {
  for (const item of String(value).split(",")) {
    const name = item.trim();
    if (!name) continue;
    if (name === "all") projects.push(...ALL_PROJECTS);
    else if (SUITE_PROJECTS[name]) projects.push(...SUITE_PROJECTS[name]);
    else projects.push(name);
  }
}

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === "--serial") {
    serial = true;
  } else if (arg === "--watch") {
    watch = true;
  } else if (arg === "--changed") {
    changed = true;
  } else if (arg.startsWith("--changed=")) {
    changed = true;
    changedRef = arg.slice("--changed=".length);
  } else if (arg.startsWith("--project=")) {
    addProjects(arg.slice("--project=".length));
  } else if (arg === "--project" || arg === "--projects") {
    addProjects(argv[index + 1] ?? "");
    index += 1;
  } else if (arg.startsWith("--projects=")) {
    addProjects(arg.slice("--projects=".length));
  } else if (arg.startsWith("--suite=")) {
    suite = arg.slice("--suite=".length);
  } else {
    passthrough.push(arg);
  }
}

if (projects.length === 0) {
  projects = SUITE_PROJECTS[suite] ?? FAST_PROJECTS;
}
const uniqueProjects = [...new Set(projects)];

const runId = new Date().toISOString().replace(/[:.]/g, "-");
const reportDir = path.join(root, "tmp", "test-results", runId);
await mkdir(reportDir, { recursive: true });

const finalArgs = [vitestBin];
if (!watch) finalArgs.push("run");
for (const project of uniqueProjects) finalArgs.push("--project", project);
if (serial) finalArgs.push("--maxWorkers=1", "--no-file-parallelism");
if (changed) finalArgs.push(changedRef ? `--changed=${changedRef}` : "--changed");
finalArgs.push(...passthrough);

const env = { ...process.env, HL_TEST_REPORT_DIR: reportDir };
console.log(
  `[test] projects=${uniqueProjects.join(",")}${watch ? " (watch)" : ""}${changed ? " (changed)" : ""}`,
);

const startedAt = Date.now();
const code = await new Promise((resolve) => {
  const child = spawn(process.execPath, finalArgs, {
    cwd: root,
    stdio: "inherit",
    env,
    windowsHide: false,
  });
  const forward = (signal) => child.kill(signal);
  process.once("SIGINT", forward);
  process.once("SIGTERM", forward);
  child.on("exit", (exitCode, signal) => {
    process.removeListener("SIGINT", forward);
    process.removeListener("SIGTERM", forward);
    if (signal) resolve(1);
    else resolve(exitCode ?? 1);
  });
});

if (!watch) {
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\n[test] 用时 ${elapsed}s，报告目录：${path.relative(root, reportDir)}`);
  try {
    const raw = await readFile(path.join(reportDir, "report.json"), "utf8");
    const report = JSON.parse(raw);
    const tests = (report.testResults ?? []).flatMap((file) =>
      (file.assertionResults ?? []).map((test) => ({
        name: test.fullName ?? test.title,
        status: test.status,
        duration: test.duration ?? 0,
        file: file.name,
      })),
    );
    const failed = tests.filter((test) => test.status === "failed");
    const slowest = [...tests].sort((a, b) => b.duration - a.duration).slice(0, 10);
    console.log(
      `[test] total=${tests.length} passed=${tests.filter((t) => t.status === "passed").length} failed=${
        failed.length
      } skipped=${tests.filter((t) => t.status === "pending" || t.status === "skipped").length}`,
    );
    if (slowest.length > 0) {
      console.log("[test] 最慢用例：");
      for (const test of slowest) {
        console.log(`  ${String(Math.round(test.duration)).padStart(7)}ms  ${test.name}`);
      }
    }
    if (failed.length > 0) {
      console.log("[test] 失败用例：");
      for (const test of failed) {
        console.log(`  - ${test.name} (${path.relative(root, test.file)})`);
      }
    }
  } catch {
    // report.json 在 watch / 强制杀进程时可能不存在，忽略摘要
  }
}
process.exitCode = code;
