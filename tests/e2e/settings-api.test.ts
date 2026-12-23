import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { BotSettingsView, SettingsView } from "@hl/contracts";
import { FakeProvider } from "../fixtures/fake-provider.ts";

interface Harness {
  server: RunningWebServer;
  dir: string;
  workspace: string;
  dataDir: string;
  cookie: string;
}

async function setup(): Promise<Harness> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-settings-"));
  const workspace = path.join(dir, "workspace");
  await mkdir(workspace, { recursive: true });
  const dataDir = path.join(dir, "data");
  const server = await startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace,
      maxSteps: 4,
      maxToolCalls: 4,
      maxContextChars: 200_000,
      configPath: null,
    },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir,
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
  });
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  assert.equal(response.status, 302);
  assert.ok(cookie);
  return { server, dir, workspace, dataDir, cookie };
}

async function call(
  server: RunningWebServer,
  cookie: string,
  route: string,
  method = "GET",
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await fetch(server.url + route, {
    method,
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

test("settings api: 全局设置校验、更新并落盘", async () => {
  const h = await setup();
  try {
    const baseline = await call(h.server, h.cookie, "/api/settings");
    assert.equal(baseline.status, 200);
    const before = baseline.json as SettingsView;
    assert.equal(before.model, "fake");
    assert.equal(before.uiTheme, "dark");
    assert.ok(before.models.some((entry) => entry.name === "fake"));

    const invalid: Array<Record<string, unknown>> = [
      { uiFontSize: "huge" },
      { uiTheme: "sepia" },
      { fallbackModel: "missing-model" },
      { fastModel: "missing-model" },
      { model: "not-configured" },
      { models: "fake" },
      { defaultMaxSteps: 0 },
      { defaultMaxToolCalls: 1000 },
      { hostName: "" },
      { defaultWorkspace: path.join(h.dir, "missing-workspace") },
    ];
    for (const patch of invalid) {
      const response = await call(h.server, h.cookie, "/api/settings", "PATCH", patch);
      assert.equal(response.status, 422, JSON.stringify(patch));
      assert.ok(
        ["INVALID_INPUT", "INVALID_WORKSPACE"].includes(response.json.error.code),
        JSON.stringify({ patch, code: response.json.error.code }),
      );
    }

    const modelProbe = await call(h.server, h.cookie, "/api/settings/models/test", "POST", {});
    assert.equal(modelProbe.status, 200);
    assert.equal(modelProbe.json.ok, false);
    assert.equal(modelProbe.json.error.code, "INVALID_INPUT");

    const noKey = await call(h.server, h.cookie, "/api/settings/models/test", "POST", {
      provider: "openai",
      model: "gpt-x",
      baseUrl: "http://127.0.0.1:1",
    });
    assert.equal(noKey.status, 200);
    assert.equal(noKey.json.ok, false);
    assert.equal(noKey.json.error.code, "AUTH_REQUIRED");

    const workspace2 = path.join(h.dir, "workspace-2");
    await mkdir(workspace2, { recursive: true });
    const updated = await call(h.server, h.cookie, "/api/settings", "PATCH", {
      hostName: "测试宿主",
      uiFontSize: "lg",
      uiTheme: "dark",
      defaultMaxSteps: 999,
      defaultMaxToolCalls: 999,
      defaultWorkspace: workspace2,
    });
    assert.equal(updated.status, 200);
    const view = updated.json as SettingsView;
    assert.equal(view.hostName, "测试宿主");
    assert.equal(view.uiFontSize, "lg");
    assert.equal(view.uiTheme, "dark");
    assert.equal(view.fallbackModel, "");
    assert.equal(view.fastModel, "");
    assert.equal(view.maxSteps, 999);
    assert.equal(view.maxToolCalls, 999);
    assert.equal(view.defaultWorkspace, workspace2);
    assert.equal(view.model, "fake");

    // 空模型池不是错误：归一化会回落到现有配置，避免把宿主锁死在无模型状态
    const fallback = await call(h.server, h.cookie, "/api/settings", "PATCH", { models: [] });
    assert.equal(fallback.status, 200);
    assert.equal((fallback.json as SettingsView).models.length, before.models.length);

    const reread = (await call(h.server, h.cookie, "/api/settings")).json as SettingsView;
    assert.equal(reread.hostName, "测试宿主");
    assert.equal(reread.defaultWorkspace, workspace2);

    const persisted = JSON.parse(
      await readFile(path.join(h.dataDir, "settings.json"), "utf8"),
    ) as { default?: { hostName?: string }; hostName?: string };
    assert.equal(
      persisted.hostName ?? persisted.default?.hostName,
      "测试宿主",
      "宿主名应写入 settings.json",
    );
  } finally {
    await h.server.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});

test("settings api: Bot 设置校验、过滤无效工具并持久化", async () => {
  const h = await setup();
  try {
    const url = "/api/bots/main/settings";
    const baseline = await call(h.server, h.cookie, url);
    assert.equal(baseline.status, 200);
    const before = baseline.json as BotSettingsView;
    assert.equal(before.autoOpenRemoteDesktop, false, "默认不自动弹出远程桌面");
    const toolNames = before.availableTools.map((tool) => tool.name);
    assert.ok(toolNames.includes("read"));
    assert.ok(toolNames.includes("write"));

    const invalid: Array<Record<string, unknown>> = [
      { contextChars: 1_000 },
      { contextChars: 3_000_000 },
      { model: "not-configured" },
      { maxSteps: 0 },
      { maxSteps: 1.5 },
      { maxToolCalls: -1 },
      { maxToolCalls: 1_000 },
      { reasoningEffort: "max" },
      { autoOpenRemoteDesktop: "yes" },
      { enabledTools: "read" },
      { enabledSkills: "demo" },
      { name: "   " },
      { group: "x".repeat(41) },
      { workspace: path.join(h.dir, "missing-dir") },
      { codeAgent: "pi" },
      { codeAgent: { provider: "not-a-provider" } },
      { codeAgent: { provider: "pi", permission: "write" } },
    ];
    for (const patch of invalid) {
      const response = await call(h.server, h.cookie, url, "PATCH", patch);
      assert.equal(response.status, 422, JSON.stringify(patch));
      assert.ok(
        ["INVALID_INPUT", "INVALID_WORKSPACE"].includes(response.json.error.code),
        JSON.stringify({ patch, code: response.json.error.code }),
      );
    }

    const updated = await call(h.server, h.cookie, url, "PATCH", {
      name: "测试助手",
      group: "研发",
      maxSteps: 7,
      maxToolCalls: 9,
      contextChars: 100_000,
      reasoningEffort: "high",
      autoOpenRemoteDesktop: true,
      enabledTools: ["read", "write", "no-such-tool"],
    });
    assert.equal(updated.status, 200);
    const view = updated.json as BotSettingsView;
    assert.equal(view.name, "测试助手");
    assert.equal(view.group, "研发");
    assert.equal(view.maxSteps, 7);
    assert.equal(view.maxToolCalls, 9);
    assert.equal(view.contextChars, 100_000);
    assert.equal(view.reasoningEffort, "high");
    assert.equal(view.autoOpenRemoteDesktop, true);
    assert.deepEqual([...view.enabledTools].sort(), ["read", "write"]);
    assert.ok(view.groups.includes("研发"));

    const persisted = JSON.parse(
      await readFile(path.join(h.dataDir, "bots", "main", "settings.json"), "utf8"),
    ) as { name?: string; maxSteps?: number; enabledTools?: string[]; autoOpenRemoteDesktop?: boolean };
    assert.equal(persisted.name, "测试助手");
    assert.equal(persisted.maxSteps, 7);
    assert.equal(persisted.autoOpenRemoteDesktop, true, "开关需持久化到 settings.json");
    assert.deepEqual([...(persisted.enabledTools ?? [])].sort(), ["read", "write"]);

    assert.equal((await call(h.server, h.cookie, "/api/bots/nope/settings")).status, 404);
  } finally {
    await h.server.close();
    await rm(h.dir, { recursive: true, force: true });
  }
});
