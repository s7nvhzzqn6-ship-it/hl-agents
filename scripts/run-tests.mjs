import { availableParallelism } from "node:os";
import { spawn } from "node:child_process";

// 文件级并发用 Node 测试运行器的 --test-concurrency。
// 默认上限 2：e2e 文件内部还有 describe({ concurrency })（每用例一个 host server），
// turn 结束后的后台学习/复盘是异步任务；并发过高时资源紧张，后台任务来不及
// 在测试轮询窗口内完成，导致长耗时 e2e 偶发失败（flaky）。实测并发 2 明显更稳。
// 需要更快可显式调高：HL_TEST_CONCURRENCY=8 pnpm test；单线程：pnpm test:serial。
const DEFAULT_MAX_CONCURRENCY = 2;
const concurrency =
  process.env.HL_TEST_CONCURRENCY ??
  String(Math.max(1, Math.min(DEFAULT_MAX_CONCURRENCY, availableParallelism() - 1)));

const userArgs = process.argv.slice(2);

function buildArgs(namePattern) {
  const args = [
    "--import",
    "./scripts/workspace-ts-loader.mjs",
    "--test",
    "--test-concurrency=" + concurrency,
  ];
  if (namePattern) args.push("--test-name-pattern=" + namePattern);
  args.push("tests/**/*.test.ts");
  args.push(...userArgs);
  return args;
}

/** 跑一次测试；输出实时透传，同时收集 TAP 文本用于提取失败用例名 */
function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ["inherit", "pipe", "pipe"] });
    let output = "";
    const forward = (chunk, stream) => {
      output += chunk.toString();
      stream.write(chunk);
    };
    child.stdout.on("data", (chunk) => forward(chunk, process.stdout));
    child.stderr.on("data", (chunk) => forward(chunk, process.stderr));
    child.on("error", (error) => {
      process.stderr.write(String(error) + "\n");
      resolve({ code: 1, signal: null, output });
    });
    child.on("exit", (code, signal) => resolve({ code: code ?? 1, signal, output }));
  });
}

/** 从 TAP 输出里提取失败用例名（not ok N - <name>） */
function failedTestNames(output) {
  const names = new Set();
  for (const line of output.split(/\r?\n/)) {
    const match = /^not ok \d+ - (.+)$/.exec(line.trim());
    if (!match) continue;
    const name = match[1].replace(/\s+#.*$/, "").trim();
    if (name) names.add(name);
  }
  return [...names];
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function main() {
  let result = await run(buildArgs());
  if (result.signal) {
    process.kill(process.pid, result.signal);
    return;
  }
  if (result.code === 0) {
    process.exitCode = 0;
    return;
  }

  // 首轮有失败：只重跑失败用例，吸收后台学习等异步任务的偶发时序抖动。
  const names = failedTestNames(result.output);
  if (names.length === 0) {
    process.exitCode = result.code;
    return;
  }
  const pattern = names.map(escapeRegExp).join("|");
  process.stdout.write(
    "\n[run-tests] 首轮有 " + names.length + " 个用例失败，仅重跑这些用例以排除偶发抖动…\n" +
      "[run-tests] pattern: " + pattern + "\n\n",
  );
  const retry = await run(buildArgs(pattern));
  if (retry.signal) {
    process.kill(process.pid, retry.signal);
    return;
  }
  process.exitCode = retry.code;
}

void main();