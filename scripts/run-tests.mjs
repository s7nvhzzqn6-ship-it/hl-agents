import { availableParallelism } from "node:os";
import { spawn } from "node:child_process";

// 文件级并发用 Node 测试运行器的 --test-concurrency。
// 默认是可用核数减 1（和 node --test 的默认一致）。
// 单线程：HL_TEST_CONCURRENCY=1 pnpm test，或 pnpm test:serial。
// 文件内部的 describe({ concurrency }) 不受这个开关影响。
const concurrency =
  process.env.HL_TEST_CONCURRENCY ??
  String(Math.max(1, availableParallelism() - 1));

const child = spawn(
  process.execPath,
  [
    "--import",
    "./scripts/workspace-ts-loader.mjs",
    "--test",
    "--test-concurrency=" + concurrency,
    "tests/**/*.test.ts",
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" },
);

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
