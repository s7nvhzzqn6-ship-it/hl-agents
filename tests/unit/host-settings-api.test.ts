import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
  lan?: WebServerOptions["lan"];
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
    lan: options.lan,
  });
  return { server, dir };
}

async function authHeaders(server: RunningWebServer): Promise<Record<string, string>> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return { cookie: cookie.split(";")[0] ?? "" };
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

test("host api: 局域网开关透传并提示需要重启", async () => {
  let applied = false;
  const { server, dir } = await start({
    lan: {
      enabled: false,
      set: async (enabled: boolean) => {
        applied = enabled;
      },
    },
  });
  try {
    const headers = await authHeaders(server);
    const before = (await (await fetch(server.url + "/api/lan", { headers })).json()) as {
      supported: boolean;
      enabled: boolean;
    };
    assert.equal(before.supported, true);
    assert.equal(before.enabled, false);

    const response = await fetch(server.url + "/api/lan", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(response.status, 200);
    const after = (await response.json()) as { enabled: boolean; restartRequired: boolean };
    assert.equal(after.enabled, true);
    assert.equal(after.restartRequired, true);
    assert.equal(applied, true);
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
