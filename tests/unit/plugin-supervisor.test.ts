import { test } from "vitest";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  PluginSupervisor,
  PluginSupervisorError,
  type PluginSupervisorOptions,
  type SupervisedPluginSpec,
} from "../../packages/host/src/plugins/supervisor.ts";
import type { PluginEvent, PluginRuntimeStatus } from "@hl/plugin-sdk";

const FIXTURE = fileURLToPath(new URL("../fixtures/plugins/echo-plugin.mjs", import.meta.url));

const FAST_DEFAULTS: Omit<PluginSupervisorOptions, "pluginDataRoot"> = {
  startTimeoutMs: 2000,
  toolTimeoutMs: 400,
  uiTimeoutMs: 400,
  heartbeatIntervalMs: 100,
  heartbeatTimeoutMs: 80,
  crashWindowMs: 5000,
  maxCrashes: 3,
  maxConcurrent: 4,
  maxQueue: 32,
  maxEventBytes: 65536,
  maxEventRatePerSec: 100,
  restartBackoffMs: [50, 100, 200],
  killGraceMs: 150,
  stableResetMs: 1000,
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function spec(
  id: string,
  env: Record<string, string> = {},
  extra: Partial<SupervisedPluginSpec> = {},
): SupervisedPluginSpec {
  return {
    id,
    command: process.execPath,
    args: [FIXTURE],
    env,
    ...extra,
  };
}

interface Harness {
  dir: string;
  supervisor: PluginSupervisor;
  cleanup(): Promise<void>;
}

async function createHarness(
  overrides: Partial<PluginSupervisorOptions> = {},
): Promise<Harness> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-plugin-supervisor-"));
  const supervisor = new PluginSupervisor({
    pluginDataRoot: dir,
    ...FAST_DEFAULTS,
    ...overrides,
  });
  return {
    dir,
    supervisor,
    async cleanup() {
      try {
        await supervisor.shutdownAll();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(10);
  }
  assert.ok(await predicate(), `timed out waiting for ${label}`);
}

async function readPid(dir: string, id: string): Promise<number> {
  const text = await readFile(path.join(dir, id, "plugin.pid"), "utf8");
  return Number(text.trim());
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function hasCode(code: string): (error: unknown) => boolean {
  return (error: unknown) => {
    assert.ok(error instanceof PluginSupervisorError, `expected PluginSupervisorError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  };
}

test("PluginSupervisor: lazy start, initialize, tools/call, ui/call, logs empty", async () => {
  const statuses: Array<{ status: PluginRuntimeStatus; error?: string }> = [];
  const h = await createHarness({
    onStatus: (_id, status, error) => {
      statuses.push({ status, error });
    },
  });
  try {
    const id = "echo";
    h.supervisor.register(spec(id));
    assert.equal(h.supervisor.has(id), true);
    assert.equal(h.supervisor.status(id), "stopped");
    assert.equal(h.supervisor.error(id), undefined);
    assert.equal(existsSync(path.join(h.dir, id)), false, "register 不应创建数据目录/启动进程");

    await h.supervisor.ensureStarted(id);
    assert.equal(h.supervisor.status(id), "ready");
    assert.equal(h.supervisor.error(id), undefined);
    assert.equal(existsSync(path.join(h.dir, id)), true);
    assert.ok(statuses.some((item) => item.status === "ready" && item.error === undefined));

    const result = await h.supervisor.callTool(id, "echo", { text: "hi" });
    assert.equal(result.ok, true);
    assert.equal(result.content, "echo:hi");
    assert.equal(result.meta?.pluginId, id);
    assert.equal(result.meta?.dataDir, path.join(h.dir, id));

    const uiResult = await h.supervisor.callUi(id, "echoUi", { hello: "ui" });
    assert.deepEqual(uiResult, { hello: "ui" });

    assert.deepEqual(h.supervisor.getLogs(id), []);
    const copy = h.supervisor.getLogs(id);
    copy.push("mutated");
    assert.deepEqual(h.supervisor.getLogs(id), []);
    assert.equal(h.supervisor.status(id), "ready");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: initialize 校验拒绝未授权 tools/ui/protocolVersion", async () => {
  const h = await createHarness();
  try {
    const badTools = "bad-tools";
    h.supervisor.register(
      spec(
        badTools,
        { FIXTURE_ONLY_TOOLS: "echo", FIXTURE_EXTRA_TOOLS: "evil" },
        { allowedTools: ["echo"] },
      ),
    );
    const toolRes = await h.supervisor.callTool(badTools, "echo", { text: "x" });
    assert.equal(toolRes.ok, false);
    assert.equal(toolRes.error?.code, "PLUGIN_BAD_RESPONSE");
    assert.equal(toolRes.error?.retryable, false);
    assert.equal(h.supervisor.status(badTools), "failed");
    assert.match(h.supervisor.error(badTools) ?? "", /evil/);
    await assert.rejects(h.supervisor.callUi(badTools, "echoUi", {}), hasCode("PLUGIN_UNAVAILABLE"));

    const badUi = "bad-ui";
    h.supervisor.register(
      spec(
        badUi,
        { FIXTURE_ONLY_UI: "echoUi", FIXTURE_EXTRA_UI: "evilUi" },
        { allowedUiApi: ["echoUi"] },
      ),
    );
    await assert.rejects(h.supervisor.ensureStarted(badUi), hasCode("PLUGIN_BAD_RESPONSE"));
    assert.equal(h.supervisor.status(badUi), "failed");
    assert.match(h.supervisor.error(badUi) ?? "", /evilUi/);

    const badVersion = "bad-version";
    h.supervisor.register(spec(badVersion, { FIXTURE_PROTOCOL_VERSION: "2" }));
    await assert.rejects(h.supervisor.ensureStarted(badVersion), hasCode("PLUGIN_BAD_RESPONSE"));
    assert.equal(h.supervisor.status(badVersion), "failed");
    assert.match(h.supervisor.error(badVersion) ?? "", /协议|protocol/i);

    const badInitRpc = "bad-init-rpc";
    h.supervisor.register(spec(badInitRpc, { FIXTURE_BAD_INIT_RPC: "1" }));
    await assert.rejects(h.supervisor.ensureStarted(badInitRpc), hasCode("PLUGIN_BAD_RESPONSE"));
    assert.equal(h.supervisor.status(badInitRpc), "failed");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: allowedTools/allowedUiApi 限制调用并返回对应错误码", async () => {
  const h = await createHarness();
  try {
    const id = "restricted";
    h.supervisor.register(
      spec(
        id,
        { FIXTURE_ONLY_TOOLS: "echo", FIXTURE_ONLY_UI: "echoUi" },
        { allowedTools: ["echo"], allowedUiApi: ["echoUi"] },
      ),
    );
    await h.supervisor.ensureStarted(id);
    const ok = await h.supervisor.callTool(id, "echo", { text: "ok" });
    assert.equal(ok.ok, true);
    assert.equal(ok.content, "echo:ok");

    const denied = await h.supervisor.callTool(id, "slow", { ms: 1 });
    assert.equal(denied.ok, false);
    assert.equal(denied.error?.code, "PLUGIN_METHOD_NOT_ALLOWED");
    assert.equal(denied.error?.retryable, false);

    assert.deepEqual(await h.supervisor.callUi(id, "echoUi", { a: 1 }), { a: 1 });
    await assert.rejects(h.supervisor.callUi(id, "failUi", {}), hasCode("PLUGIN_METHOD_NOT_ALLOWED"));

    const unknown = await h.supervisor.callTool("ghost", "echo", {});
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error?.code, "PLUGIN_UNKNOWN");
    await assert.rejects(h.supervisor.callUi("ghost", "echoUi", {}), hasCode("PLUGIN_UNKNOWN"));
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 初始化超时 -> PLUGIN_TIMEOUT/failed 并清理子进程", async () => {
  // 全量并行测试时子进程启动可能较慢：超时阈值与退出等待留足余量，避免负载抖动导致偶发失败
  const h = await createHarness({ startTimeoutMs: 500 });
  try {
    const id = "init-hang";
    h.supervisor.register(spec(id, { FIXTURE_INIT_HANG: "1" }));
    const res = await h.supervisor.callTool(id, "echo", { text: "x" });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "PLUGIN_TIMEOUT");
    assert.equal(res.error?.retryable, true);
    assert.equal(h.supervisor.status(id), "failed");
    assert.match(h.supervisor.error(id) ?? "", /超时/);
    const pid = await readPid(h.dir, id);
    await waitFor(() => !isProcessAlive(pid), 5000, "hung init child exit");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 工具超时返回 PLUGIN_TIMEOUT，杀死子进程并自动重启恢复", async () => {
  const statuses: PluginRuntimeStatus[] = [];
  const h = await createHarness({
    toolTimeoutMs: 300,
    onStatus: (_id, status) => {
      statuses.push(status);
    },
  });
  try {
    const id = "timeout";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);
    const pidBefore = await readPid(h.dir, id);

    const startedAt = Date.now();
    const res = await h.supervisor.callTool(id, "slow", { ms: 3000 });
    const elapsed = Date.now() - startedAt;
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "PLUGIN_TIMEOUT");
    assert.equal(res.error?.retryable, true);
    assert.ok(elapsed >= 200 && elapsed < 1500, `unexpected timeout elapsed ${elapsed}ms`);

    await waitFor(
      () => statuses.filter((status) => status === "ready").length >= 2,
      3000,
      "ready after timeout restart",
    );
    assert.equal(h.supervisor.status(id), "ready");
    assert.ok(statuses.includes("restarting"));
    assert.ok(statuses.includes("starting"));
    const pidAfter = await readPid(h.dir, id);
    assert.notEqual(pidAfter, pidBefore);

    const echoed = await h.supervisor.callTool(id, "echo", { text: "recovered" });
    assert.equal(echoed.ok, true);
    assert.equal(echoed.content, "echo:recovered");
    assert.ok(h.supervisor.getLogs(id).some((line) => /超时|timeout/i.test(line)));
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 同步死循环触发心跳超时杀死并重启，调用方收到 PLUGIN_CRASHED", async () => {
  const statuses: PluginRuntimeStatus[] = [];
  const h = await createHarness({
    onStatus: (_id, status) => {
      statuses.push(status);
    },
  });
  try {
    const id = "busy";
    h.supervisor.register(spec(id, {}, { toolTimeoutMs: 5000 }));
    await h.supervisor.ensureStarted(id);

    const res = await h.supervisor.callTool(id, "hang", {});
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "PLUGIN_CRASHED");
    assert.equal(res.error?.retryable, true);

    await waitFor(
      () => statuses.filter((status) => status === "ready").length >= 2,
      3000,
      "ready after heartbeat restart",
    );
    assert.equal(h.supervisor.status(id), "ready");
    assert.ok(statuses.includes("restarting"));
    assert.ok(statuses.includes("starting"));
    assert.ok(h.supervisor.getLogs(id).some((line) => /心跳|heartbeat/i.test(line)));

    const echoed = await h.supervisor.callTool(id, "echo", { text: "alive" });
    assert.equal(echoed.ok, true);
    assert.equal(echoed.content, "echo:alive");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 工具执行中进程退出 -> PLUGIN_CRASHED 并自动重启", async () => {
  const statuses: PluginRuntimeStatus[] = [];
  const h = await createHarness({
    onStatus: (_id, status) => {
      statuses.push(status);
    },
  });
  try {
    const id = "crashy";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);

    const res = await h.supervisor.callTool(id, "crash", {});
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "PLUGIN_CRASHED");
    assert.equal(res.error?.retryable, true);

    await waitFor(
      () => statuses.filter((status) => status === "ready").length >= 2,
      3000,
      "ready after crash",
    );
    assert.equal(h.supervisor.status(id), "ready");
    assert.ok(statuses.includes("restarting"));
    assert.ok(statuses.includes("starting"));

    const echoed = await h.supervisor.callTool(id, "echo", { text: "after-crash" });
    assert.equal(echoed.ok, true);
    assert.equal(echoed.content, "echo:after-crash");
    assert.ok(h.supervisor.getLogs(id).some((line) => /崩溃|crash/i.test(line)));
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 连续启动崩溃进入 failed 停止自动重启，manual restart 后恢复", async () => {
  const statuses: PluginRuntimeStatus[] = [];
  const h = await createHarness({
    maxCrashes: 3,
    crashWindowMs: 5000,
    restartBackoffMs: [40, 60, 120],
    onStatus: (_id, status) => {
      statuses.push(status);
    },
  });
  try {
    const id = "loop";
    h.supervisor.register(spec(id, { FIXTURE_CRASH_STARTS: "3" }));

    const first = await h.supervisor.callTool(id, "echo", { text: "x" });
    assert.equal(first.ok, false);
    assert.equal(first.error?.code, "PLUGIN_CRASHED");

    await waitFor(() => h.supervisor.status(id) === "failed", 4000, "failed after crash loop");
    assert.match(h.supervisor.error(id) ?? "", /连续崩溃/);
    assert.match(h.supervisor.error(id) ?? "", /3/);

    const countFile = path.join(h.dir, id, "starts.count");
    assert.equal(Number(await readFile(countFile, "utf8")), 3);
    const startingCount = statuses.filter((status) => status === "starting").length;
    assert.equal(startingCount, 3);

    await sleep(250);
    assert.equal(h.supervisor.status(id), "failed");
    assert.equal(statuses.filter((status) => status === "starting").length, startingCount);
    assert.equal(Number(await readFile(countFile, "utf8")), 3);

    await h.supervisor.restart(id);
    assert.equal(h.supervisor.status(id), "ready");
    assert.equal(h.supervisor.error(id), undefined);
    assert.equal(Number(await readFile(countFile, "utf8")), 4);
    const echoed = await h.supervisor.callTool(id, "echo", { text: "back" });
    assert.equal(echoed.ok, true);
    assert.equal(echoed.content, "echo:back");
    assert.ok(statuses.includes("failed"));
    assert.ok(statuses.includes("restarting"));
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 命令不存在时 error 事件走崩溃重启并最终 failed", async () => {
  const h = await createHarness({ restartBackoffMs: [20, 20, 20], maxCrashes: 2 });
  try {
    const id = "missing";
    h.supervisor.register({
      id,
      command: path.join(h.dir, "no-such-binary"),
      args: [],
    });
    const res = await h.supervisor.callTool(id, "echo", {});
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "PLUGIN_CRASHED");
    await waitFor(() => h.supervisor.status(id) === "failed", 3000, "failed after spawn error");
    assert.match(h.supervisor.error(id) ?? "", /崩溃/);
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 并发与队列上限 -> PLUGIN_QUEUE_FULL", async () => {
  const h = await createHarness({
    maxConcurrent: 1,
    maxQueue: 1,
    toolTimeoutMs: 600,
  });
  try {
    const id = "queue";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);

    const p1 = h.supervisor.callTool(id, "slow", { ms: 200 });
    await sleep(30);
    const p2 = h.supervisor.callTool(id, "slow", { ms: 60 });
    await sleep(30);
    const r3 = await h.supervisor.callTool(id, "echo", { text: "full" });
    assert.equal(r3.ok, false);
    assert.equal(r3.error?.code, "PLUGIN_QUEUE_FULL");
    assert.equal(r3.error?.retryable, true);

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r1.content, "slept:200");
    assert.equal(r2.ok, true);
    assert.equal(r2.content, "slept:60");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 事件转发、超限丢弃、超频丢弃与令牌桶恢复", async () => {
  const events: Array<{ pluginId: string; event: PluginEvent }> = [];
  const h = await createHarness({
    maxEventBytes: 512,
    maxEventRatePerSec: 5,
    onEvent: (pluginId, event) => {
      events.push({ pluginId, event });
    },
  });
  try {
    const id = "events";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);

    const spam = await h.supervisor.callTool(id, "spam-events", { count: 20, type: "spam" });
    assert.equal(spam.ok, true);
    const spamEvents = events.filter((item) => item.event.type === "spam");
    assert.equal(spamEvents.length, 5);
    assert.equal(spamEvents[0].pluginId, id);
    assert.deepEqual(spamEvents[0].event.payload, { i: 0 });

    const big = await h.supervisor.callTool(id, "big-event", { size: 5000, type: "big" });
    assert.equal(big.ok, true);
    assert.equal(events.filter((item) => item.event.type === "big").length, 0);

    const logs = h.supervisor.getLogs(id);
    assert.ok(logs.some((line) => line.includes("丢弃事件 spam")));
    assert.ok(logs.some((line) => line.includes("丢弃事件 big")));

    await sleep(350);
    const emitted = await h.supervisor.callTool(id, "emit", {
      type: "after",
      payload: { ok: true },
    });
    assert.equal(emitted.ok, true);
    assert.equal(events.filter((item) => item.event.type === "after").length, 1);
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 非 JSON stdout 容忍、stderr/诊断日志、shutdownAll 后无残留进程", async () => {
  const h = await createHarness();
  try {
    const id = "noisy";
    h.supervisor.register(
      spec(id, { FIXTURE_NOISY_STDOUT: "1", FIXTURE_STDERR_ON_START: "1" }),
    );
    await h.supervisor.ensureStarted(id);
    assert.equal(h.supervisor.status(id), "ready");

    const stderrRes = await h.supervisor.callTool(id, "stderr", { text: "hello-stderr-line" });
    assert.equal(stderrRes.ok, true);
    const noisyRes = await h.supervisor.callTool(id, "noisy", { text: "hello-non-json-line" });
    assert.equal(noisyRes.ok, true);

    const logs = h.supervisor.getLogs(id);
    assert.ok(logs.some((line) => line.includes("startup stderr line")));
    assert.ok(logs.some((line) => line.includes("hello-stderr-line")));
    assert.ok(logs.some((line) => line.includes("this is not json noise")));
    assert.ok(logs.some((line) => line.includes("hello-non-json-line")));

    const pid = await readPid(h.dir, id);
    assert.ok(isProcessAlive(pid));
    await h.supervisor.shutdownAll();
    assert.equal(h.supervisor.status(id), "stopped");
    await waitFor(() => !isProcessAlive(pid), 1500, "fixture process exit after shutdownAll");
  } finally {
    await h.cleanup();
  }
});

test("fixture 在 stdin EOF 时自行退出", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-plugin-eof-"));
  try {
    const child = spawn(process.execPath, [FIXTURE], {
      env: { ...process.env, HL_PLUGIN_DATA_DIR: dir },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    try {
      const exited = new Promise<number | null>((resolve) => {
        child.once("exit", (code) => resolve(code));
      });
      await sleep(50);
      child.stdin.end();
      const result = await Promise.race([
        exited.then((code) => ({ kind: "exit" as const, code })),
        sleep(2000).then(() => ({ kind: "timeout" as const, code: null })),
      ]);
      assert.equal(result.kind, "exit", "fixture did not exit on stdin EOF");
      assert.equal(result.code, 0);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("PluginSupervisor: unregister 杀死并移除插件，后续调用报 PLUGIN_UNKNOWN", async () => {
  const h = await createHarness();
  try {
    const id = "temp";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);
    const pid = await readPid(h.dir, id);

    await h.supervisor.unregister(id);
    assert.equal(h.supervisor.has(id), false);
    assert.equal(h.supervisor.status(id), "stopped");
    assert.equal(h.supervisor.error(id), undefined);
    assert.deepEqual(h.supervisor.getLogs(id), []);
    await waitFor(() => !isProcessAlive(pid), 1500, "unregistered child exit");

    const res = await h.supervisor.callTool(id, "echo", { text: "x" });
    assert.equal(res.ok, false);
    assert.equal(res.error?.code, "PLUGIN_UNKNOWN");
    assert.equal(res.error?.retryable, false);
    await assert.rejects(h.supervisor.callUi(id, "echoUi", {}), hasCode("PLUGIN_UNKNOWN"));
    await assert.rejects(h.supervisor.ensureStarted(id), hasCode("PLUGIN_UNKNOWN"));
    await assert.rejects(h.supervisor.restart(id), hasCode("PLUGIN_UNKNOWN"));
    await h.supervisor.unregister(id); // 幂等
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: JSON-RPC 错误/坏结果映射，非法协议行触发杀死重启", async () => {
  const statuses: PluginRuntimeStatus[] = [];
  const h = await createHarness({
    onStatus: (_id, status) => {
      statuses.push(status);
    },
  });
  try {
    const id = "mapping";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);

    const rpcError = await h.supervisor.callTool(id, "rpc-error", { message: "boom" });
    assert.equal(rpcError.ok, false);
    assert.equal(rpcError.content, "boom");
    assert.deepEqual(rpcError.error, {
      code: "PLUGIN_TOOL_ERROR",
      message: "boom",
      retryable: false,
    });

    const badResult = await h.supervisor.callTool(id, "bad-result", {});
    assert.equal(badResult.ok, false);
    assert.equal(badResult.error?.code, "PLUGIN_BAD_RESPONSE");

    const unknownTool = await h.supervisor.callTool(id, "not-a-tool", {});
    assert.equal(unknownTool.ok, false);
    assert.equal(unknownTool.error?.code, "PLUGIN_TOOL_ERROR");

    await assert.rejects(h.supervisor.callUi(id, "failUi", {}), (error: unknown) => {
      assert.ok(error instanceof PluginSupervisorError);
      assert.equal(error.code, "PLUGIN_UI_ERROR");
      assert.equal(error.retryable, false);
      assert.equal(error.message, "ui failed");
      return true;
    });
    // JSON-RPC error.data.code 透传为领域错误码
    await assert.rejects(
      h.supervisor.callUi(id, "failUi", { code: "SMART_HOME_VERSION_CONFLICT" }),
      (error: unknown) => {
        assert.ok(error instanceof PluginSupervisorError);
        assert.equal(error.code, "SMART_HOME_VERSION_CONFLICT");
        assert.equal(error.retryable, false);
        assert.equal(error.message, "ui failed");
        return true;
      },
    );
    assert.equal(h.supervisor.status(id), "ready");

    const garbage = await h.supervisor.callTool(id, "garbage", {});
    assert.equal(garbage.ok, false);
    assert.equal(garbage.error?.code, "PLUGIN_CRASHED");
    await waitFor(
      () => statuses.filter((status) => status === "ready").length >= 2,
      3000,
      "ready after invalid protocol restart",
    );
    const echoed = await h.supervisor.callTool(id, "echo", { text: "ok" });
    assert.equal(echoed.ok, true);
    assert.ok(h.supervisor.getLogs(id).some((line) => /invalid protocol/i.test(line)));
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 运行中 manual restart 重启子进程", async () => {
  const h = await createHarness();
  try {
    const id = "manual";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);
    const pidBefore = await readPid(h.dir, id);

    await h.supervisor.restart(id);
    assert.equal(h.supervisor.status(id), "ready");
    const pidAfter = await readPid(h.dir, id);
    assert.notEqual(pidAfter, pidBefore);
    await waitFor(() => !isProcessAlive(pidBefore), 1500, "old process exit after restart");
    const echoed = await h.supervisor.callTool(id, "echo", { text: "new" });
    assert.equal(echoed.ok, true);
    assert.equal(echoed.content, "echo:new");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 空闲超时自动停止，不累计崩溃次数，可再次冷启动", async () => {
  const statuses: PluginRuntimeStatus[] = [];
  const h = await createHarness({
    idleTimeoutMs: 180,
    maxCrashes: 2,
    crashWindowMs: 10_000,
    onStatus: (_id, status) => {
      statuses.push(status);
    },
  });
  try {
    const id = "idle-auto";
    h.supervisor.register(spec(id));
    for (let cycle = 0; cycle < 3; cycle += 1) {
      await h.supervisor.ensureStarted(id);
      assert.equal(h.supervisor.status(id), "ready");
      const pid = await readPid(h.dir, id);
      await waitFor(() => h.supervisor.status(id) === "stopped", 4000, `idle stop cycle ${cycle}`);
      const stats = h.supervisor.stats(id);
      assert.equal(stats.status, "stopped");
      assert.equal(stats.stoppedReason, "idle");
      assert.equal(stats.pid, undefined);
      await waitFor(() => !isProcessAlive(pid), 2000, `idle child exit cycle ${cycle}`);
    }
    assert.equal(h.supervisor.status(id), "stopped");
    assert.ok(!statuses.includes("failed"), "idle stop should not count as crash");

    await h.supervisor.ensureStarted(id);
    assert.equal(h.supervisor.status(id), "ready");
    assert.equal(h.supervisor.stats(id).stoppedReason, undefined);
    const echoed = await h.supervisor.callTool(id, "echo", { text: "cold" });
    assert.equal(echoed.ok, true);
    assert.equal(echoed.content, "echo:cold");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 工具调用活动会重置空闲计时", async () => {
  const h = await createHarness({ idleTimeoutMs: 400 });
  try {
    const id = "idle-activity";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);
    await sleep(220);
    const echoed = await h.supervisor.callTool(id, "echo", { text: "keep" });
    assert.equal(echoed.ok, true);
    await sleep(220);
    assert.equal(h.supervisor.status(id), "ready", "activity should reset idle deadline");
    await waitFor(() => h.supervisor.status(id) === "stopped", 4000, "idle stop after last activity");
    assert.equal(h.supervisor.stats(id).stoppedReason, "idle");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 租约阻止空闲停止，续约延长，释放后按空闲超时停止", async () => {
  const h = await createHarness({ idleTimeoutMs: 200, leaseTtlMs: 5_000 });
  try {
    const id = "lease";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);
    const lease = h.supervisor.acquireLease(id);
    assert.equal(typeof lease.leaseId, "string");
    assert.equal(lease.ttlMs, 5_000);
    assert.equal(h.supervisor.leaseCount(id), 1);

    await sleep(350);
    assert.equal(h.supervisor.status(id), "ready", "lease should block idle stop");

    assert.equal(h.supervisor.renewLease(id, lease.leaseId), true);
    assert.equal(h.supervisor.renewLease(id, "missing-lease"), false);
    await sleep(120);
    assert.equal(h.supervisor.status(id), "ready");

    assert.equal(h.supervisor.releaseLease(id, lease.leaseId), true);
    assert.equal(h.supervisor.releaseLease(id, lease.leaseId), false);
    assert.equal(h.supervisor.leaseCount(id), 0);
    await waitFor(() => h.supervisor.status(id) === "stopped", 4000, "idle stop after release");
    assert.equal(h.supervisor.stats(id).stoppedReason, "idle");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 租约 TTL 过期自动释放并触发空闲停止", async () => {
  const h = await createHarness({ idleTimeoutMs: 200, leaseTtlMs: 120 });
  try {
    const id = "lease-ttl";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);
    h.supervisor.acquireLease(id);
    await sleep(60);
    assert.equal(h.supervisor.status(id), "ready");
    assert.equal(h.supervisor.leaseCount(id), 1);
    await waitFor(() => h.supervisor.status(id) === "stopped", 4000, "idle stop after lease expiry");
    assert.equal(h.supervisor.leaseCount(id), 0);
    assert.equal(h.supervisor.stats(id).stoppedReason, "idle");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 手动停止走优雅 shutdown，不自动重启", async () => {
  const statuses: PluginRuntimeStatus[] = [];
  const h = await createHarness({
    idleTimeoutMs: 0,
    restartBackoffMs: [30, 30, 30],
    onStatus: (_id, status) => {
      statuses.push(status);
    },
  });
  try {
    const id = "manual-stop";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);
    const pid = await readPid(h.dir, id);
    const startingBefore = statuses.filter((status) => status === "starting").length;

    await h.supervisor.stop(id, "manual");
    assert.equal(h.supervisor.status(id), "stopped");
    const stats = h.supervisor.stats(id);
    assert.equal(stats.status, "stopped");
    assert.equal(stats.stoppedReason, "manual");
    assert.equal(stats.pid, undefined);
    assert.ok(
      h.supervisor.getLogs(id).some((line) => line.includes("shutdown")),
      "graceful shutdown should run plugin onShutdown",
    );
    await waitFor(() => !isProcessAlive(pid), 1500, "stopped child exit");

    await sleep(250);
    assert.equal(h.supervisor.status(id), "stopped");
    assert.equal(statuses.filter((status) => status === "starting").length, startingBefore);

    // 再次停止是幂等的，保留已有停止原因
    await h.supervisor.stop(id, "manual");
    assert.equal(h.supervisor.stats(id).stoppedReason, "manual");

    // 冷启动清除停止原因
    const echoed = await h.supervisor.callTool(id, "echo", { text: "again" });
    assert.equal(echoed.ok, true);
    assert.equal(echoed.content, "echo:again");
    assert.equal(h.supervisor.stats(id).stoppedReason, undefined);
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 停止时拒绝挂起调用（PLUGIN_UNAVAILABLE）", async () => {
  const h = await createHarness({ toolTimeoutMs: 5_000, idleTimeoutMs: 0 });
  try {
    const id = "stop-pending";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);
    const pending = h.supervisor.callTool(id, "slow", { ms: 2_000 });
    await sleep(50);
    await h.supervisor.stop(id, "manual");
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "PLUGIN_UNAVAILABLE");
    assert.match(result.error?.message ?? "", /插件正在停止/);
    assert.equal(h.supervisor.status(id), "stopped");
    assert.equal(h.supervisor.stats(id).stoppedReason, "manual");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: 心跳 ping 不阻止空闲自动停止", async () => {
  const h = await createHarness({
    idleTimeoutMs: 200,
    heartbeatIntervalMs: 30,
    heartbeatTimeoutMs: 150,
  });
  try {
    const id = "idle-heartbeat";
    h.supervisor.register(spec(id));
    await h.supervisor.ensureStarted(id);
    await waitFor(() => h.supervisor.status(id) === "stopped", 4000, "idle stop despite heartbeat");
    assert.equal(h.supervisor.stats(id).stoppedReason, "idle");
  } finally {
    await h.cleanup();
  }
});

test("PluginSupervisor: stats 字段与未知插件错误", async () => {
  const h = await createHarness({ idleTimeoutMs: 5_000 });
  try {
    assert.throws(() => h.supervisor.stats("ghost"), hasCode("PLUGIN_UNKNOWN"));
    await assert.rejects(h.supervisor.stop("ghost", "manual"), hasCode("PLUGIN_UNKNOWN"));
    assert.throws(() => h.supervisor.acquireLease("ghost"), hasCode("PLUGIN_UNKNOWN"));

    const id = "stats";
    h.supervisor.register(spec(id));
    const initial = h.supervisor.stats(id);
    assert.equal(initial.status, "stopped");
    assert.equal(initial.idleTimeoutMs, 5_000);
    assert.equal(initial.pid, undefined);
    assert.equal(initial.stoppedReason, undefined);

    await h.supervisor.ensureStarted(id);
    const ready = h.supervisor.stats(id);
    assert.equal(ready.status, "ready");
    assert.equal(typeof ready.pid, "number");
    assert.equal(typeof ready.lastActivityAt, "number");
    assert.equal(ready.idleTimeoutMs, 5_000);
    assert.equal(ready.stoppedReason, undefined);
    assert.equal(ready.error, undefined);
    const beforeActivity = ready.lastActivityAt!;
    await sleep(15);
    const echoed = await h.supervisor.callTool(id, "echo", { text: "stats" });
    assert.equal(echoed.ok, true);
    const afterActivity = h.supervisor.stats(id);
    assert.ok((afterActivity.lastActivityAt ?? 0) >= beforeActivity);

    await h.supervisor.stop(id, "manual");
    const stopped = h.supervisor.stats(id);
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.stoppedReason, "manual");
    assert.equal(stopped.pid, undefined);

    const bad = "stats-bad";
    h.supervisor.register(spec(bad, { FIXTURE_BAD_INIT_RPC: "1" }));
    await assert.rejects(h.supervisor.ensureStarted(bad), hasCode("PLUGIN_BAD_RESPONSE"));
    const failed = h.supervisor.stats(bad);
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /初始化失败/);
    assert.equal(failed.pid, undefined);
  } finally {
    await h.cleanup();
  }
});
