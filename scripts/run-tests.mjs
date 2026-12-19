import { availableParallelism } from "node:os";
import { spawn } from "node:child_process";

// 文件级并发用 Node 测试运行器的 --test-concurrency。
// 默认上限 2：e2e 文件内部还有 describe({ concurrency })（每用例一个 host server），
// turn 结束后的后台学习/复盘是异步任务；并发过高时资源紧张，后台任务来不及
// 在测试轮询窗口内完成，导致长耗时 e2e 偶发失败（flaky）。实测并发 2 明显更稳。
// 需要更快可显式调高：HL_TEST_CONCURRENCY=8 pnpm test；单线程：pnpm test:serial。
const DEFAULT_MAX_CONCURRENCY = 2;
const rawArgs = process.argv.slice(2);
// --serial 与 --concurrency=N 是纯 Node flag，避免依赖 shell 环境变量语法
// （Windows 的 cmd.exe 不认识 `VAR=value cmd`），供 package.json 的 test:serial 使用。
const serialFlag = rawArgs.indexOf("--serial");
const concurrencyFlag = rawArgs.find((arg) => arg.startsWith("--concurrency="));
const flagConcurrency = concurrencyFlag?.slice("--concurrency=".length);
const concurrency =
  serialFlag >= 0 || flagConcurrency === "1"
    ? "1"
    : flagConcurrency ??
      process.env.HL_TEST_CONCURRENCY ??
      String(Math.max(1, Math.min(DEFAULT_MAX_CONCURRENCY, availableParallelism() - 1)));

const userArgs = rawArgs.filter(
  (arg) => arg !== "--serial" && !arg.startsWith("--concurrency="),
);

function buildArgs(namePattern) {
  const args = [
    "--import",
    "./scripts/workspace-ts-loader.mjs",
    "--test",
    "--test-concurrency=" + concurrency,
    // 解析失败用例依赖 TAP 的 "not ok" 行；Node 23+ 非 TTY 默认 spec，必须固定。
    "--test-reporter=tap",
  ];
  // 用户自定义 flag 置于 glob 之前才生效（Node 测试运行器要求）。
  // 重跑时用生成的 namePattern 精确限定失败用例，排除用户原有 pattern（避免 OR 叠加）。
  args.push(...userArgs.filter(
    (arg) => !arg.startsWith("--test-reporter") && !(namePattern && arg.startsWith("--test-name-pattern")),
  ));
  if (namePattern) args.push("--test-name-pattern=" + namePattern);
  args.push("tests/**/*.test.ts");
  return args;
}

// 单次测试运行的硬超时：正常情况下全量约 4–5 分钟，留足余量但仍远小于 CI 的 30 分钟 job 超时。
// 之前没有该保护，任一测试文件挂起（如常驻子进程未 unref）就会静默卡到 CI 超时取消，
// 既拿不到失败用例也浪费 30 分钟。超时后打印最后的 TAP 进度，便于定位卡点。
const TIMEOUT_MS = Number(process.env.HL_TEST_TIMEOUT_MS) > 0
  ? Number(process.env.HL_TEST_TIMEOUT_MS)
  : 12 * 60 * 1000;

/** 跑一次测试；输出实时透传，同时收集 TAP 文本用于提取失败用例名 */
function run(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ["inherit", "pipe", "pipe"] });
    // 转发信号，避免只杀父进程留下孤儿测试子进程/server
    const forwardSignal = (sig) => { if (!child.killed) child.kill(sig); };
    process.once("SIGINT", forwardSignal);
    process.once("SIGTERM", forwardSignal);
    let output = "";
    let timedOut = false;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      process.removeListener("SIGINT", forwardSignal);
      process.removeListener("SIGTERM", forwardSignal);
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      process.stderr.write(
        `\n[run-tests] 测试运行超过 ${Math.round(TIMEOUT_MS / 1000)} 秒，判定为挂起并终止。\n` +
          "[run-tests] 通常是某个测试启动了未 unref / 未 close 的常驻子进程，或存在无超时的等待。\n" +
          "[run-tests] 下方是最后收到的 TAP 输出，最后一行附近的用例即可能的卡点：\n",
      );
      const tail = output.split(/\r?\n/).filter(Boolean).slice(-20).join("\n");
      if (tail) process.stderr.write(tail + "\n");
      if (!child.killed) child.kill("SIGKILL");
    }, TIMEOUT_MS);
    timer.unref?.();
    const forward = (chunk, stream) => {
      output += chunk.toString();
      stream.write(chunk);
    };
    child.stdout.on("data", (chunk) => forward(chunk, process.stdout));
    child.stderr.on("data", (chunk) => forward(chunk, process.stderr));
    child.on("error", (error) => {
      process.stderr.write(String(error) + "\n");
      finish({ code: 1, signal: null, output, timedOut });
    });
    child.on("exit", (code, signal) => {
      finish({ code: code ?? 1, signal, output, timedOut });
    });
  });
}

/** 从 TAP 输出里提取失败用例名（not ok N - <name>） */
function failedTestNames(output) {
  const names = new Set();
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    // TAP: "not ok 12 - web: xxx"，文件级失败形如 "not ok 1 - tests\x\broken.test.ts"
    const tap = /^not ok \d+ - (.+)$/.exec(trimmed);
    // spec reporter（Node 23+ 非 TTY）："✖ web: xxx"，排除文件级 "✖ tests\x.test.ts (..ms)"
    const spec = /^✖ (.+)$/.exec(trimmed);
    const raw = tap ? tap[1] : spec ? spec[1] : null;
    if (!raw) continue;
    const name = raw.replace(/\s+#.*$/, "").replace(/\s+\(\d+(?:\.\d+)?m?s\)$/, "").trim();
    // 跳过文件级失败（路径），它们会由 --test-name-pattern 误匹配
    if (!name || /\.(test|spec)\.tsx?$/.test(name)) continue;
    names.add(name);
  }
  return [...names];
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function main() {
  let result = await run(buildArgs());
  if (result.timedOut) {
    // 挂起属于确定性故障，重跑同样会卡住，直接失败退出并保留上面的诊断输出
    process.exitCode = 1;
    return;
  }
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
  const pattern = names.map((n) => "^" + escapeRegExp(n) + "$").join("|");
  process.stdout.write(
    "\n[run-tests] 首轮有 " + names.length + " 个用例失败，仅重跑这些用例以排除偶发抖动…\n" +
      "[run-tests] pattern: " + pattern + "\n\n",
  );
  const retry = await run(buildArgs(pattern));
  if (retry.timedOut) {
    process.exitCode = 1;
    return;
  }
  if (retry.signal) {
    process.kill(process.pid, retry.signal);
    return;
  }
  if (retry.code === 0) {
    // 首轮失败、重跑通过：明确标记为 flaky，保留质量信号（不掩盖为"完全通过"）
    process.stdout.write(
      "\n[run-tests] 注意：首轮失败用例重跑后通过，已标记为偶发（flaky）。\n" +
        "若这些用例持续偶发失败，请检查异步任务/共享状态竞态。\n\n",
    );
  }
  process.exitCode = retry.code;
}

void main();