import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getComputerBackend, resetComputerBackendForTest } from "@hl/harness";
import { startWebServer, type RunningWebServer } from "@hl/host";
import type {
  BotSettingsView,
  BotSummary,
  ComputerCommandResult,
  ComputerDoctorView,
  ComputerStatusView,
  SettingsView,
} from "@hl/protocol";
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
    assert.equal(status.data.supported, process.platform === "win32");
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
          approveObserve: true,
        },
      },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.data.computer.mode, "manual");
    assert.equal(updated.data.computer.toolMode, "lite");
    assert.equal(updated.data.computer.aiCanChangeMode, true);
    assert.equal(updated.data.computer.stopHotkey, "ctrl+alt+q");
    assert.equal(updated.data.computer.defaultScale, 0.5);
    assert.equal(updated.data.computer.approveObserve, true);
    // 未提交的字段保持原值
    assert.equal(updated.data.computer.typingIntervalMs, 0);

    const saved = JSON.parse(
      await readFile(path.join(dir, "data", "settings.json"), "utf8"),
    ) as { computer?: { mode?: string; toolMode?: string } };
    assert.equal(saved.computer?.mode, "manual");
    assert.equal(saved.computer?.toolMode, "lite");

    for (const body of [
      { computer: { mode: "root" } },
      { computer: { unknown: 1 } },
      { computer: { defaultScale: 2 } },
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

test("host computer api: 启用后 Bot 可选工具出现 computer_*，/computer 批准、恢复急停与撤销", async () => {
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
    assert.equal(computerTools.length, 21);
    assert.ok(computerTools.some((tool) => tool.name === "computer_screenshot"));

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
    assert.equal(doctor.data.supported, process.platform === "win32");
    if (process.platform === "win32") {
      assert.ok(doctor.data.powershell, "应报告 PowerShell 版本");
      assert.equal(doctor.data.uia, true, "应报告 UI Automation 可用");
    } else {
      assert.match(doctor.data.error ?? "", /仅支持 Windows/);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
