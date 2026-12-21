import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { listProviderViews } from "@hl/code-agents";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import type { BotSettingsView, CodeAgentProviderView } from "@hl/contracts";

const exec = promisify(execFile);

class QuietProvider implements Provider {
  readonly id = "fake";

  async *complete(_request: CompletionRequest): AsyncIterable<ProviderEvent> {
    yield { type: "text", delta: "ok" };
    yield { type: "done", stopReason: "end" };
  }
}

class RecordingProvider extends QuietProvider {
  readonly systems: string[] = [];

  override async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system =
      request.messages[0]?.role === "system" ? String(request.messages[0].content) : "";
    this.systems.push(system);
    yield* super.complete(request);
  }
}

async function waitForPrompts(provider: RecordingProvider, count = 1): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (provider.systems.length < count && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(provider.systems.length >= count, `应捕获到 ${count} 条 system prompt`);
}

async function makeRepo(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-code-e2e-ws-"));
  await exec("git", ["init", "-q"], { cwd: dir });
  await writeFile(path.join(dir, "README.md"), "# ws\n", "utf8");
  await exec("git", ["add", "-A"], { cwd: dir });
  await exec("git", ["-c", "user.email=a@b", "-c", "user.name=t", "commit", "-qm", "init"], {
    cwd: dir,
  });
  return dir;
}

async function writeBot(
  botsDir: string,
  id: string,
  definition: Record<string, unknown>,
): Promise<void> {
  const dir = path.join(botsDir, id);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "bot.json"), JSON.stringify(definition, null, 2), "utf8");
}

async function authCookie(server: RunningWebServer): Promise<string> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  assert.equal(response.status, 302);
  const cookie = response.headers.get("set-cookie");
  assert.ok(cookie);
  return cookie.split(";")[0] ?? "";
}

async function json<T>(url: string, init?: RequestInit): Promise<{ status: number; body: T }> {
  const response = await fetch(url, init);
  const body = (await response.json()) as T;
  return { status: response.status, body };
}

/** CI 未安装执行手；注入 ready 快照，让 e2e 只测设置接口行为而不依赖本机环境 */
async function readyCodeAgentViews(): Promise<CodeAgentProviderView[]> {
  const views = await listProviderViews();
  return views.map((view) => ({ ...view, status: "ready" as const }));
}

test("code agents e2e: 主 Bot 与工作 Bot 都能挂执行手，接口暴露安装状态", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-code-e2e-"));
  const botsDir = path.join(dataDir, "bots-registry");
  const workspace = await makeRepo();
  const plainWorkspace = await mkdtemp(path.join(os.tmpdir(), "hl-code-e2e-plain-"));

  await writeBot(botsDir, "main", {
    schemaVersion: 1,
    id: "main",
    name: "主助手",
    status: "active",
  });
  await writeBot(botsDir, "dev", {
    schemaVersion: 1,
    id: "dev",
    name: "开发助手",
    purpose: "写代码",
    status: "active",
  });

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
      mcp: { servers: [] },
    },
    provider: new QuietProvider(),
    allowBash: false,
    dataDir,
    botsDir,
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs: [],
    skillsWslSupported: () => false,
    codeAgentViews: await readyCodeAgentViews(),
    port: 0,
  });

  try {
    const cookie = await authCookie(server);
    const headers = { cookie, "content-type": "application/json" };

    // 安装状态接口：只列已实现的 provider；按 Windows / WSL 分组
    const list = await json<{
      windows: CodeAgentProviderView[];
      wsl: CodeAgentProviderView[];
      wslSupported: boolean;
    }>(server.url + "/api/code-agents", {
      headers,
    });
    assert.equal(list.status, 200);
    const providers = list.body.windows.map((entry) => entry.provider).sort();
    assert.deepEqual(providers, ["codebuddy", "pi"]);
    for (const entry of list.body.windows) {
      assert.ok(["not-installed", "needs-auth", "ready", "error"].includes(entry.status));
      assert.equal(typeof entry.routesFs, "boolean");
    }
    assert.equal(typeof list.body.wslSupported, "boolean");

    // 主 Bot 也能挂：隔离按 Bot 自己的 workspace 完成，不再按 kind 限制
    const mainAttempt = await json<BotSettingsView & { error?: { code?: string } }>(
      server.url + "/api/bots/main/settings",
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ codeAgent: { provider: "pi", permission: "workspace-write" } }),
      },
    );
    if (mainAttempt.status === 200) {
      assert.equal(mainAttempt.body.codeAgent?.provider, "pi");
      assert.ok(mainAttempt.body.availableTools.some((tool) => tool.name === "code_task"));
    } else {
      assert.equal(mainAttempt.status, 422);
      assert.ok(
        ["CODE_AGENT_NOT_INSTALLED"].includes(
          mainAttempt.body.error?.code ?? "",
        ),
      );
    }

    // 未注册 provider 不允许
    const unknown = await json<{ error?: { code?: string } }>(
      server.url + "/api/bots/dev/settings",
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ codeAgent: { provider: "claude", permission: "workspace-write" } }),
      },
    );
    assert.equal(unknown.status, 422);

    // 工作 Bot + 已安装 provider + git workspace：成功；否则必须给出明确原因
    const dev = await json<BotSettingsView & { error?: { code?: string } }>(
      server.url + "/api/bots/dev/settings",
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ codeAgent: { provider: "pi", permission: "workspace-write" } }),
      },
    );

    if (dev.status === 200) {
      assert.equal(dev.body.codeAgent?.provider, "pi");
      assert.equal(dev.body.codeAgentWorkspaceReady, true);
      // 启用执行手时 Skills 默认全部关闭，UI 列表开关与运行时白名单保持一致
      assert.deepEqual(dev.body.codeAgentCapabilities.pi?.skills, []);
      const result = await json<BotSettingsView>(
        server.url + "/api/bots/dev/settings",
        { headers },
      );
      const names = result.body.availableTools.map((tool) => tool.name);
      assert.ok(names.includes("code_task"));
      assert.ok(names.includes("code_status"));
      assert.deepEqual(result.body.codeAgentCapabilities.pi?.skills, []);
    } else {
      assert.equal(dev.status, 422);
      assert.ok(
        ["CODE_AGENT_NOT_INSTALLED", "INVALID_INPUT"].includes(
          dev.body.error?.code ?? "",
        ),
        `unexpected error code: ${dev.body.error?.code}`,
      );
    }

    // 非 git workspace：挂了执行手就自动 init，不再拒绝
    const plain = await json<BotSettingsView & { error?: { code?: string } }>(
      server.url + "/api/bots/dev/settings",
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({ workspace: plainWorkspace }),
      },
    );
    assert.equal(plain.status, 200);
    assert.ok(existsSync(path.join(plainWorkspace, ".git")));
  } finally {
    await server.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(plainWorkspace, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("code agents e2e: 全局配置接口只暴露引用，密钥写进 Vault", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-code-cfg-e2e-"));
  const botsDir = path.join(dataDir, "bots-registry");
  const workspace = await makeRepo();
  await writeBot(botsDir, "main", {
    schemaVersion: 1,
    id: "main",
    name: "主助手",
    status: "active",
  });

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
      mcp: { servers: [] },
    },
    provider: new QuietProvider(),
    allowBash: false,
    dataDir,
    botsDir,
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs: [],
    skillsWslSupported: () => false,
    port: 0,
  });

  try {
    const cookie = await authCookie(server);
    const headers = { cookie, "content-type": "application/json" };
    const url = server.url + "/api/code-agents/pi/config";

    const before = await json<{ hasApiKey: boolean }>(url, { headers });
    assert.equal(before.status, 200);
    assert.equal(before.body.hasApiKey, false);

    const patched = await json<{
      hasApiKey: boolean;
      apiKeyRef?: string;
      defaultModel?: string;
      apiKey?: string;
    }>(url, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        apiKey: "sk-e2e-secret-value",
        modelProvider: "deepseek",
        defaultModel: "deepseek-v4-flash",
        thinking: "high",
      }),
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.hasApiKey, true);
    assert.ok((patched.body.apiKeyRef ?? "").startsWith("vault://"));
    assert.equal(patched.body.defaultModel, "deepseek-v4-flash");
    // 接口绝不回显明文
    assert.equal(patched.body.apiKey, undefined);
    assert.doesNotMatch(JSON.stringify(patched.body), /sk-e2e-secret-value/);

    // Vault 里确实有这条加密条目
    const vault = await json<{ items: Array<{ title: string; tags: string[] }> }>(
      server.url + "/api/vault",
      { headers },
    );
    assert.ok(vault.body.items.some((item) => item.title === "pi API key"));

    const restored = await json<{ hasApiKey: boolean }>(url, {
      method: "DELETE",
      headers,
    });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.hasApiKey, false);

    const unknown = await json<{ error?: { code?: string } }>(
      server.url + "/api/code-agents/unknown/config",
      { headers },
    );
    assert.equal(unknown.status, 404);
  } finally {
    await server.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("code agents e2e: 执行记录接口可读，未接管时发消息返回 404", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-code-runs-e2e-"));
  const botsDir = path.join(dataDir, "bots-registry");
  const workspace = await makeRepo();
  await writeBot(botsDir, "main", {
    schemaVersion: 1,
    id: "main",
    name: "主助手",
    status: "active",
  });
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
      mcp: { servers: [] },
    },
    provider: new QuietProvider(),
    allowBash: false,
    dataDir,
    botsDir,
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs: [],
    skillsWslSupported: () => false,
    port: 0,
  });

  try {
    const cookie = await authCookie(server);
    const headers = { cookie, "content-type": "application/json" };
    const runs = await json<Array<{ taskId: string }>>(
      server.url + "/api/code-agents/runs/main",
      { headers },
    );
    assert.equal(runs.status, 200);
    assert.deepEqual(runs.body, []);

    const send = await json<{ error?: { code?: string } }>(
      server.url + "/api/code-agents/attach/main/send",
      { method: "POST", headers, body: JSON.stringify({ text: "hi" }) },
    );
    assert.equal(send.status, 404);
    assert.equal(send.body.error?.code, "NOT_ATTACHED");

    const missing = await fetch(server.url + "/api/code-agents/runs/main/code-missing", { headers });
    assert.equal(missing.status, 404);

    const attach = await json<{ error?: { code?: string } }>(
      server.url + "/api/code-agents/attach/main",
      { method: "POST", headers },
    );
    assert.equal(attach.status, 422);
    assert.equal(attach.body.error?.code, "NO_CODE_AGENT");

    const detach = await json<{ error?: { code?: string } }>(
      server.url + "/api/code-agents/attach/main",
      { method: "DELETE", headers },
    );
    assert.equal(detach.status, 404);
    assert.equal(detach.body.error?.code, "NOT_ATTACHED");

    const cancel = await json<{ error?: { code?: string } }>(
      server.url + "/api/code-agents/attach/main/cancel",
      { method: "POST", headers },
    );
    assert.equal(cancel.status, 404);
    assert.equal(cancel.body.error?.code, "NOT_ATTACHED");
  } finally {
    await server.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("code agents e2e: 挂执行手不移除内置工具，只在提示词中引导优先派活", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-code-only-e2e-"));
  const botsDir = path.join(dataDir, "bots-registry");
  const workspace = await makeRepo();
  await writeBot(botsDir, "main", {
    schemaVersion: 1,
    id: "main",
    name: "主助手",
    status: "active",
  });
  const provider = new RecordingProvider();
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
      mcp: { servers: [] },
    },
    provider,
    allowBash: true,
    dataDir,
    botsDir,
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs: [],
    skillsWslSupported: () => false,
    codeAgentViews: await readyCodeAgentViews(),
    port: 0,
  });

  try {
    const cookie = await authCookie(server);
    const headers = { cookie, "content-type": "application/json" };
    const url = server.url + "/api/bots/main/settings";

    const baseline = await json<BotSettingsView>(url, { headers });
    assert.equal(baseline.status, 200);
    for (const name of ["read", "write", "edit", "bash"]) {
      assert.ok(baseline.body.availableTools.some((tool) => tool.name === name));
    }

    // 挂执行手后四个内置工具仍然保留，只靠提示词引导编码任务优先派活
    const enabled = await json<BotSettingsView>(url, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        codeAgent: { provider: "pi", permission: "workspace-write" },
      }),
    });
    assert.equal(enabled.status, 200);
    const names = enabled.body.availableTools.map((tool) => tool.name);
    for (const name of ["read", "write", "edit", "bash"]) {
      assert.ok(names.includes(name), `${name} 不应被强制移除`);
    }
    assert.ok(names.includes("code_task"));
    assert.ok(names.includes("code_status"));
    assert.ok(names.includes("bot_list"));
    assert.ok(names.includes("bot_delegate"));

    const turn = await fetch(server.url + "/api/bots/main/turns", {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "帮我改个 bug", clientTurnId: "ct-code-prompt" }),
    });
    assert.equal(turn.status, 202);
    await waitForPrompts(provider);
    assert.match(provider.systems[0] ?? "", /尽量写成清楚的 brief 用 code_task 派给执行手/);

    // codeOnly：内置工具仍保留，只是 skills/MCP/连接器不注入
    const codeOnly = await json<BotSettingsView>(url, {
      method: "PATCH",
      headers,
      body: JSON.stringify({
        codeAgent: { provider: "pi", permission: "workspace-write", codeOnly: true },
      }),
    });
    assert.equal(codeOnly.status, 200);
    for (const name of ["read", "write", "edit", "bash"]) {
      assert.ok(codeOnly.body.availableTools.some((tool) => tool.name === name));
    }

    // 卸载执行手后工具列表保持完整
    const disabled = await json<BotSettingsView>(url, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ codeAgent: null }),
    });
    assert.equal(disabled.status, 200);
    const disabledNames = disabled.body.availableTools.map((tool) => tool.name);
    for (const name of ["read", "write", "edit", "bash"]) {
      assert.ok(disabledNames.includes(name));
    }
    assert.ok(!disabledNames.includes("code_task"));
    assert.ok(!disabledNames.includes("code_status"));
  } finally {
    await server.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("code agents e2e: 冷启动已从配置恢复执行手派活提示词", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-code-cold-e2e-"));
  const botsDir = path.join(dataDir, "bots-registry");
  const workspace = await makeRepo();
  await writeBot(botsDir, "main", {
    schemaVersion: 1,
    id: "main",
    name: "主助手",
    status: "active",
  });
  await mkdir(path.join(dataDir, "bots", "main"), { recursive: true });
  await writeFile(
    path.join(dataDir, "bots", "main", "settings.json"),
    JSON.stringify({ codeAgent: { provider: "pi", permission: "workspace-write" } }),
    "utf8",
  );
  const provider = new RecordingProvider();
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
      mcp: { servers: [] },
    },
    provider,
    allowBash: true,
    dataDir,
    botsDir,
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs: [],
    skillsWslSupported: () => false,
    port: 0,
  });
  try {
    const cookie = await authCookie(server);
    const response = await fetch(server.url + "/api/bots/main/turns", {
      method: "POST",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ input: "改一下 README", clientTurnId: "ct-cold-start" }),
    });
    assert.equal(response.status, 202);
    await waitForPrompts(provider);
    assert.match(provider.systems[0] ?? "", /尽量写成清楚的 brief 用 code_task 派给执行手/);
  } finally {
    await server.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(dataDir, { recursive: true, force: true });
  }
});
