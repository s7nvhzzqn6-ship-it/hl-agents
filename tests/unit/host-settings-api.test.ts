import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { availableWorkspaceEnv, persistedWorkspaceEnv, startWebServer, type RunningWebServer, type WebServerOptions } from "@hl/host";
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

async function start(options: {
  version?: string;
  updater?: WebServerOptions["updater"];
}): Promise<{ server: RunningWebServer; dir: string }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-api-"));
  const server = await startWebServer({
    config: config(dir),
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    version: options.version,
    updater: options.updater,
  });
  return { server, dir };
}

async function authHeaders(_server: RunningWebServer): Promise<Record<string, string>> {
  return {};
}

test("host api: 版本号来自启动参数而不是硬编码", async () => {
  const { server, dir } = await start({ version: "9.9.9" });
  try {
    const headers = await authHeaders(server);
    const meta = (await (await fetch(server.url + "/api/meta", { headers })).json()) as {
      host: { version: string };
    };
    assert.equal(meta.host.version, "9.9.9");
    const host = (await (await fetch(server.url + "/api/host", { headers })).json()) as {
      version: string;
    };
    assert.equal(host.version, "9.9.9");
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("host api: 远程连接相关旧接口已移除", async () => {
  const { server, dir } = await start({});
  try {
    const headers = await authHeaders(server);
    for (const endpoint of ["/api/lan", "/api/remote", "/api/wechat/status"]) {
      const response = await fetch(server.url + endpoint, { headers });
      assert.equal(response.status, 404, endpoint);
    }
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("host api: 未注入 updater 时更新接口返回 501", async () => {
  const { server, dir } = await start({});
  try {
    const headers = await authHeaders(server);
    const response = await fetch(server.url + "/api/update/check", { method: "POST", headers });
    assert.equal(response.status, 501);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("host api: 注入 updater 后透传检查结果和下载结果", async () => {
  const { server, dir } = await start({
    updater: {
      check: async () => ({ status: "available", current: "1.0.0", latest: "1.1.0" }),
      download: async () => ({ started: true, message: "已开始下载" }),
    },
  });
  try {
    const headers = await authHeaders(server);
    const checked = (await (
      await fetch(server.url + "/api/update/check", { method: "POST", headers })
    ).json()) as { status: string; latest?: string };
    assert.equal(checked.status, "available");
    assert.equal(checked.latest, "1.1.0");

    const downloaded = (await (
      await fetch(server.url + "/api/update/download", { method: "POST", headers })
    ).json()) as { started: boolean };
    assert.equal(downloaded.started, true);
  } finally {
    await server.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("workspace env: WSL 不可用时视图回退到本机环境", () => {
  assert.equal(
    availableWorkspaceEnv("wsl", { platform: "win32", wslSupported: true }),
    "wsl",
    "Windows 且 WSL 可用时保留 wsl",
  );
  assert.equal(
    availableWorkspaceEnv("wsl", { platform: "win32", wslSupported: false }),
    "windows",
    "Windows 但 WSL 不可用时应回退",
  );
  assert.equal(
    availableWorkspaceEnv("wsl", { platform: "darwin", wslSupported: false }),
    "windows",
    "非 Windows 宿主不应出现 wsl",
  );
  assert.equal(
    availableWorkspaceEnv("windows", { platform: "win32", wslSupported: true }),
    "windows",
    "本机环境保持不变",
  );
});

test("workspace env: 写入时同样夹紧，WSL 不可用不会把 wsl 落盘", () => {
  assert.equal(
    persistedWorkspaceEnv("wsl", "windows", { platform: "win32", wslSupported: false }),
    "windows",
  );
  assert.equal(
    persistedWorkspaceEnv("wsl", "windows", { platform: "win32", wslSupported: true }),
    "wsl",
  );
  assert.equal(
    persistedWorkspaceEnv(undefined, "wsl", { platform: "win32", wslSupported: false }),
    "windows",
  );
  assert.equal(persistedWorkspaceEnv("wsl", "wsl", { platform: "linux", wslSupported: false }), "windows");
});
