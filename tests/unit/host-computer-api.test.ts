import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { getComputerBackend, resetComputerBackendForTest } from "@hl/harness";
import { startWebServer, type RunningWebServer } from "@hl/host";
import type {
  BotSettingsView,
  BotSummary,
  ComputerCommandResult,
  ComputerDoctorView,
  ComputerLiveCapability,
  ComputerStatusView,
  ComputerTakeoverStatus,
  SettingsView,
} from "@hl/contracts";
import { FakeProvider } from "../fixtures/fake-provider.ts";

function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 2,
    maxToolCalls: 2,
    maxContextChars: 20_000,
    configPath: null,
  };
}

let stateDir = "";

before(async () => {
  stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-computer-host-state-"));
  process.env.HL_COMPUTER_STATE_DIR = stateDir;
  resetComputerBackendForTest();
});

after(async () => {
  delete process.env.HL_COMPUTER_STATE_DIR;
  resetComputerBackendForTest();
  await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function start(): Promise<{ server: RunningWebServer; dir: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-computer-api-"));
  const server = await startWebServer({
    config: config(dir),
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
  });
  getComputerBackend().clearStop();
  return { server, dir };
}

async function authHeaders(server: RunningWebServer): Promise<Record<string, string>> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return { cookie: cookie.split(";")[0] ?? "" };
}

async function json<T>(
  url: string,
  headers: Record<string, string>,
  init?: { method?: string; body?: unknown },
): Promise<{ status: number; data: T }> {
  const response = await fetch(url, {
    method: init?.method ?? "GET",
    headers:
      init?.body !== undefined
        ? { ...headers, "content-type": "application/json" }
        : headers,
    ...(init?.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });
  return { status: response.status, data: (await response.json()) as T };
}

test("host computer api: 默认禁用、状态与设置视图字段", async () => {
  const { server, dir } = await start();
  try {
    const headers = await authHeaders(server);
    const settings = await json<SettingsView>(server.url + "/api/settings", headers);
    assert.equal(settings.status, 200);
    assert.equal(settings.data.computer.mode, "disabled");
    assert.equal(settings.data.computer.toolMode, "all");
    assert.equal(settings.data.computer.stopHotkey, "ctrl+alt+esc");

    const status = await json<ComputerStatusView>(server.url + "/api/computer/status", headers);
    assert.equal(status.status, 200);
    assert.equal(status.data.mode, "disabled");
    assert.equal(status.data.approved, false);
    assert.equal(status.data.stopped, false);
    assert.equal(status.data.platform, process.platform);
    // 本机 bot 在 win32 / linux / darwin 均有对应本地后端，一律受支持
    assert.equal(status.data.supported, true);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("host computer api: PATCH /api/settings 校验电脑操作设置并落盘", async () => {
  const { server, dir } = await start();
  try {
    const headers = await authHeaders(server);
    const updated = await json<SettingsView>(server.url + "/api/settings", headers, {
      method: "PATCH",
      body: {
        computer: {
          mode: "manual",
          toolMode: "lite",
          aiCanChangeMode: true,
          stopHotkey: "Ctrl+Alt+Q",
          defaultScale: 0.5,
          inputSpeed: 1.2,
          approveObserve: true,
          showTakeoverBanner: true,
        },
      },
    });
    assert.equal(updated.status, 200);
    // 极简化：旧模式折叠为 auto，隐藏字段钉死默认值；数值参数照常落盘
    assert.equal(updated.data.computer.mode, "auto");
    assert.equal(updated.data.computer.toolMode, "all");
    assert.equal(updated.data.computer.aiCanChangeMode, false);
    assert.equal(updated.data.computer.stopHotkey, "ctrl+alt+q");
    assert.equal(updated.data.computer.defaultScale, 0.5);
    assert.equal(updated.data.computer.inputSpeed, 1.2);
    assert.equal(updated.data.computer.approveObserve, false);
    assert.equal(updated.data.computer.showTakeoverBanner, false);
    // 未提交的字段保持原值
    assert.equal(updated.data.computer.typingIntervalMs, 0);

    const saved = JSON.parse(
      await readFile(path.join(dir, "data", "settings.json"), "utf8"),
    ) as { computer?: { mode?: string; toolMode?: string } };
    assert.equal(saved.computer?.mode, "auto");
    assert.equal(saved.computer?.toolMode, "all");

    for (const body of [
      { computer: { mode: "root" } },
      { computer: { unknown: 1 } },
      { computer: { defaultScale: 2 } },
      { computer: { inputSpeed: 0.4 } },
      { computer: { inputSpeed: 5.1 } },
      { computer: { inputSpeed: "fast" } },
      { computer: { showTakeoverBanner: "yes" } },
      { computer: { scrollUnits: 1.5 } },
      { computer: { stopHotkey: "" } },
      { computer: "yes" },
    ]) {
      const response = await json<{ code?: string }>(server.url + "/api/settings", headers, {
        method: "PATCH",
        body,
      });
      assert.equal(response.status, 422, `应拒绝非法设置：${JSON.stringify(body)}`);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("host computer api: 启用后 Bot 可选工具只出现 computer_task，/computer 批准、恢复急停与撤销", async () => {
  const { server, dir } = await start();
  try {
    const headers = await authHeaders(server);
    const created = await json<BotSummary>(server.url + "/api/bots", headers, {
      method: "POST",
      body: { id: "computer-test", name: "电脑操作测试" },
    });
    assert.equal(created.status, 201);
    const botId = created.data.id;

    const before = await json<BotSettingsView>(
      `${server.url}/api/bots/${botId}/settings`,
      headers,
    );
    assert.equal(
      before.data.availableTools.some((tool) => tool.name.startsWith("computer_")),
      false,
      "禁用时不列出电脑操作工具",
    );

    const enable = await json<SettingsView>(server.url + "/api/settings", headers, {
      method: "PATCH",
      body: { computer: { mode: "manual", toolMode: "all" } },
    });
    assert.equal(enable.status, 200);

    const after = await json<BotSettingsView>(
      `${server.url}/api/bots/${botId}/settings`,
      headers,
    );
    const computerTools = after.data.availableTools.filter((tool) =>
      tool.name.startsWith("computer_"),
    );
    assert.equal(computerTools.length, 1);
    assert.ok(computerTools.some((tool) => tool.name === "computer_task"));
    assert.equal(computerTools.some((tool) => tool.name === "computer_screenshot"), false);
    assert.equal(computerTools.some((tool) => tool.name === "computer_click_text"), false);

    const command = () =>
      json<ComputerCommandResult>(server.url + "/api/computer/command", headers, {
        method: "POST",
        body: { botId },
      });

    // 第一次 /computer：批准
    const approved = await command();
    assert.equal(approved.status, 200);
    assert.equal(approved.data.approved, true);
    assert.equal(approved.data.resumed, false);
    assert.match(approved.data.message, /已批准/);

    const statusApproved = await json<ComputerStatusView>(
      `${server.url}/api/computer/status?botId=${botId}`,
      headers,
    );
    assert.equal(statusApproved.data.approved, true);

    // 已批准时触发急停：再输入一次 /computer 是恢复而不是撤销
    getComputerBackend().requestStop("timeout");
    const resumed = await command();
    assert.equal(resumed.data.approved, true);
    assert.equal(resumed.data.resumed, true);
    assert.equal(await getComputerBackend().isStopped(), false);
    assert.match(resumed.data.message, /已恢复/);

    // 再次 /computer：撤销批准
    const revoked = await command();
    assert.equal(revoked.data.approved, false);
    assert.equal(revoked.data.resumed, false);
    assert.match(revoked.data.message, /已撤销/);

    // clear-stop 接口保持批准状态不变
    getComputerBackend().requestStop("button");
    const cleared = await json<ComputerStatusView>(
      server.url + "/api/computer/clear-stop",
      headers,
      { method: "POST", body: { botId } },
    );
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.stopped, false);
    assert.equal(cleared.data.approved, false);

    // 未知 Bot 的 /computer 返回 404
    const unknown = await json<{ code?: string }>(server.url + "/api/computer/command", headers, {
      method: "POST",
      body: { botId: "no-such-bot" },
    });
    assert.equal(unknown.status, 404);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("host computer api: 环境自检接口与平台能力一致", async () => {
  const { server, dir } = await start();
  try {
    const headers = await authHeaders(server);
    const doctor = await json<ComputerDoctorView>(server.url + "/api/computer/doctor", headers, {
      method: "POST",
      body: {},
    });
    assert.equal(doctor.status, 200);
    assert.equal(doctor.data.platform, process.platform);
    assert.equal(doctor.data.supported, true);
    if (process.platform === "win32") {
      assert.ok(doctor.data.powershell, "应报告 PowerShell 版本");
      assert.equal(doctor.data.uia, true, "应报告 UI Automation 可用");
    } else {
      // Linux / macOS 本机已支持；不再出现「仅支持 Windows」旧文案
      assert.doesNotMatch(doctor.data.error ?? "", /仅支持 Windows/);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("host computer api: 远程桌面连接前检测环境，不支持时给出原因", async () => {
  const { server, dir } = await start();
  try {
    const headers = await authHeaders(server);
    const disabled = await json<ComputerLiveCapability>(
      server.url + "/api/computer/live?botId=main",
      headers,
    );
    assert.equal(disabled.status, 200);
    assert.equal(disabled.data.supported, false);
    assert.equal(disabled.data.canView, false);
    assert.ok(disabled.data.reason, "不支持时应给出明确原因");

    const enabled = await json<SettingsView>(server.url + "/api/settings", headers, {
      method: "PATCH",
      body: { computer: { mode: "manual" } },
    });
    assert.equal(enabled.status, 200);

    const live = await json<ComputerLiveCapability>(
      server.url + "/api/computer/live?botId=main",
      headers,
    );
    assert.equal(live.status, 200);
    if (process.platform === "win32") {
      assert.equal(live.data.supported, true);
      assert.equal(live.data.canView, true);
      assert.equal(live.data.canInput, true);
    } else {
      // 本机 Linux / macOS 已支持；能否看画面取决于采集环境，不再由平台决定
      assert.equal(live.data.supported, live.data.canView);
      assert.equal(typeof live.data.canInput, "boolean");
      if (!live.data.canView) {
        assert.ok(live.data.reason, "无法查看时应给出明确原因");
        assert.doesNotMatch(live.data.reason ?? "", /仅支持 Windows/);
      }
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("host computer api: 接管会话必须显式开启，输入参数在服务端校验", async () => {
  const { server, dir } = await start();
  try {
    const headers = await authHeaders(server);
    const before = await json<{ code?: string }>(server.url + "/api/computer/input", headers, {
      method: "POST",
      body: { botId: "main", event: { type: "move", x: 1, y: 2 } },
    });
    assert.equal(before.status, 403);

    await json<SettingsView>(server.url + "/api/settings", headers, {
      method: "PATCH",
      body: { computer: { mode: "manual" } },
    });
    const takeover = await json<ComputerTakeoverStatus>(
      server.url + "/api/computer/takeover",
      headers,
      { method: "POST", body: { botId: "main", active: true } },
    );
    if (process.platform !== "win32") {
      assert.equal(takeover.status, 422);
      return;
    }
    assert.equal(takeover.status, 200);
    assert.equal(takeover.data.active, true);
    assert.ok((takeover.data.expiresAt ?? 0) > Date.now());

    const invalid = await json<{ error?: { code?: string } }>(
      server.url + "/api/computer/input",
      headers,
      {
        method: "POST",
        body: { botId: "main", event: { type: "move", x: "bad", y: 2 } },
      },
    );
    assert.equal(invalid.status, 422);
    assert.equal(invalid.data.error?.code, "INVALID_INPUT");

    const released = await json<ComputerTakeoverStatus>(
      server.url + "/api/computer/takeover",
      headers,
      { method: "POST", body: { botId: "main", active: false } },
    );
    assert.equal(released.status, 200);
    assert.equal(released.data.active, false);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

interface HostWsClient {
  on(event: "message", cb: (data: unknown, isBinary: boolean) => void): void;
  on(event: "close" | "error" | "open", cb: (...args: unknown[]) => void): void;
  send(data: string): void;
  close(): void;
}

function hostWebSocketCtor(): new (
  url: string,
  options?: { headers?: Record<string, string> },
) => HostWsClient {
  const requireFromHost = createRequire(new URL("../../packages/host/package.json", import.meta.url));
  return (requireFromHost("ws") as { WebSocket: new (url: string, options?: { headers?: Record<string, string> }) => HostWsClient }).WebSocket;
}

test("host computer api: 实时桌面 WebSocket 推送二进制帧并校验接管输入", async () => {
  const { server, dir } = await start();
  const HostWebSocket = hostWebSocketCtor();
  const wsUrl =
    server.url.replace(/^http/, "ws") +
    "/api/computer/live/ws?botId=main&scale=0.25&fps=5&quality=50";
  let ws: HostWsClient | undefined;
  try {
    const headers = await authHeaders(server);
    const enabled = await json<SettingsView>(server.url + "/api/settings", headers, {
      method: "PATCH",
      body: { computer: { mode: "manual" } },
    });
    assert.equal(enabled.status, 200);

    ws = new HostWebSocket(wsUrl, { headers });
    const errors: string[] = [];
    let firstFrame: { meta: Record<string, unknown>; bytes: number } | null = null;
    let ready = false;
    const waiters: Array<() => void> = [];
    const notify = (): void => {
      for (const waiter of waiters.splice(0)) waiter();
    };
    const waitFor = async (check: () => boolean, timeoutMs: number, label: string) => {
      const deadline = Date.now() + timeoutMs;
      while (!check()) {
        if (Date.now() > deadline) throw new Error(`等待${label}超时`);
        await new Promise<void>((resolve) => {
          waiters.push(resolve);
          setTimeout(resolve, 100);
        });
      }
    };
    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        const text =
          typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8");
        let parsed: { type?: string; message?: string; fatal?: boolean };
        try {
          parsed = JSON.parse(text) as { type?: string; message?: string; fatal?: boolean };
        } catch {
          return;
        }
        if (parsed.type === "ready") ready = true;
        if (parsed.type === "error") {
          errors.push(parsed.message ?? "");
          if (parsed.fatal) ready = true;
        }
        notify();
        return;
      }
      const buffer = Buffer.isBuffer(data)
        ? data
        : data instanceof ArrayBuffer
          ? Buffer.from(data)
          : Buffer.from(String(data));
      if (buffer.subarray(0, 4).toString("ascii") !== "HLF1") return;
      const headerLen = buffer.readUInt32LE(4);
      const meta = JSON.parse(buffer.subarray(8, 8 + headerLen).toString("utf8")) as Record<
        string,
        unknown
      >;
      const jpegLen = buffer.readUInt32LE(8 + headerLen);
      if (jpegLen > 0 && !firstFrame) {
        firstFrame = { meta, bytes: jpegLen };
        notify();
      }
    });

    if (process.platform !== "win32") {
      await waitFor(() => ready || errors.length > 0, 10_000, "不支持提示");
      // 非 Windows 本机后端无实时流：应给出明确的环境 / 能力错误，且不含旧文案
      assert.ok(errors.length > 0, "非 Windows 后端应返回明确错误原因");
      assert.doesNotMatch(errors.join(" "), /仅支持 Windows/);
      assert.ok(
        errors.some((m) => /实时截图不可用|不支持实时截图|暂不提供实时桌面流|不支持实时画面流|禁用模式/.test(m)),
        `实际错误：${errors.join(" | ")}`,
      );
      return;
    }

    await waitFor(() => firstFrame !== null, 25_000, "首帧画面");
    const frame = firstFrame as { meta: Record<string, unknown>; bytes: number } | null;
    assert.ok(frame, "应收到二进制画面帧");
    const meta = frame.meta as {
      width?: number;
      height?: number;
      scale?: number;
      cursor?: [number, number];
    };
    assert.ok((meta.width ?? 0) > 0 && (meta.height ?? 0) > 0);
    assert.equal(meta.scale, 0.25);

    // 未接管时输入应被服务端拒绝
    ws.send(JSON.stringify({ type: "input", event: { type: "move", x: 10, y: 20 } }));
    await waitFor(() => errors.some((message) => /接管/.test(message)), 5_000, "未接管拒绝");
    const beforeTakeover = errors.length;

    const takeover = await json<ComputerTakeoverStatus>(
      server.url + "/api/computer/takeover",
      headers,
      { method: "POST", body: { botId: "main", active: true } },
    );
    assert.equal(takeover.status, 200);
    assert.equal(takeover.data.active, true);

    // 非法坐标仍由服务端校验拒绝
    ws.send(JSON.stringify({ type: "input", event: { type: "move", x: "bad", y: 2 } }));
    await waitFor(
      () => errors.slice(beforeTakeover).some((message) => /finite number/.test(message)),
      5_000,
      "非法输入拒绝",
    );
    // 合法输入（移动到当前光标位置，不实际移动鼠标）应被接受
    const afterInvalid = errors.length;
    const cursor = meta.cursor ?? [0, 0];
    ws.send(JSON.stringify({ type: "input", event: { type: "move", x: cursor[0], y: cursor[1] } }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(errors.length, afterInvalid, "合法输入不应再返回错误");
    await json(server.url + "/api/computer/takeover", headers, {
      method: "POST",
      body: { botId: "main", active: false },
    });
  } finally {
    try {
      ws?.close();
    } catch {
      // 已关闭
    }
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
