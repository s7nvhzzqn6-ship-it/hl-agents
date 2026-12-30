import { test } from "vitest";
import assert from "node:assert/strict";
import { wslDistro } from "../../packages/harness/src/tools/wsl.ts";
import {
  disposeWslSessions,
  runWslSessionCommand,
} from "../../packages/harness/src/tools/wsl-session.ts";

test("wsl session: 常驻工作进程复用连接、保留引号/反引号并支持超时与并发", async (t) => {
  if (process.platform !== "win32") {
    t.skip("WSL only runs on Windows");
    return;
  }
  const distro = wslDistro();
  const cwd = "/tmp";
  const signal = new AbortController().signal;
  try {
    const firstStarted = Date.now();
    const first = await runWslSessionCommand({
      distro,
      cwd,
      command: "printf '%s\\n' 'hello `echo BAD` $HOME'",
      timeoutMs: 5_000,
      signal,
    });
    if (!first) {
      t.skip("WSL/python3 unavailable");
      return;
    }
    assert.equal(first.code, 0);
    assert.equal(first.stdout, "hello `echo BAD` $HOME\n", "引号/反引号/$HOME 原样传给 bash");
    assert.ok(Date.now() - firstStarted < 5_000);

    // 第二次复用同一个 worker：不再启动 wsl.exe，应明显快于首次启动
    const secondStarted = Date.now();
    const second = await runWslSessionCommand({
      distro,
      cwd,
      command: "printf 'second'",
      timeoutMs: 5_000,
      signal,
    });
    assert.equal(second?.code, 0);
    assert.equal(second?.stdout, "second");
    assert.ok(Date.now() - secondStarted < 1_000, "复用 worker 的二次调用不应重新建连接");

    // 超时只杀该命令的进程组，不拖死 worker
    const timedOut = await runWslSessionCommand({
      distro,
      cwd,
      command: "sleep 5",
      timeoutMs: 200,
      signal,
    });
    assert.equal(timedOut?.timedOut, true);
    const afterTimeout = await runWslSessionCommand({
      distro,
      cwd,
      command: "echo alive",
      timeoutMs: 5_000,
      signal,
    });
    assert.equal(afterTimeout?.code, 0);
    assert.equal(afterTimeout?.stdout, "alive\n");

    // 并发调用互不阻塞
    const concurrentStarted = Date.now();
    const [slow, fast] = await Promise.all([
      runWslSessionCommand({ distro, cwd, command: "sleep 0.25; echo A", timeoutMs: 5_000, signal }),
      runWslSessionCommand({ distro, cwd, command: "echo B", timeoutMs: 5_000, signal }),
    ]);
    assert.equal(slow?.stdout.trim(), "A");
    assert.equal(fast?.stdout.trim(), "B");
    assert.ok(Date.now() - concurrentStarted < 2_000, "并发命令应并行执行而不是串行等待");
  } finally {
    disposeWslSessions();
  }
});
