import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";

class IdleProvider implements Provider {
  readonly id = "fake";

  async *complete(): AsyncIterable<ProviderEvent> {
    yield { type: "text", delta: "ok" };
    yield { type: "done", stopReason: "end" };
  }
}

function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 4,
    maxToolCalls: 4,
    maxContextChars: 200_000,
    configPath: null,
  };
}

async function start(
  workspace: string,
  dataDir: string,
  skillLocalDirs: string[] = [],
): Promise<RunningWebServer> {
  return await startWebServer({
    config: config(workspace),
    provider: new IdleProvider(),
    allowBash: false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    skillsDir: path.join(dataDir, "skills"),
    skillLocalDirs,
    // 测试不依赖真实 WSL，避免扫描宿主发行版
    skillsWslSupported: () => false,
    port: 0,
  });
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

test("web skills: targeted runtime rebuild only replaces requested bots", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-skills-rebuild-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skills-rebuild-ws-"));
  const server = await start(workspace, dataDir);
  try {
    const headers = { cookie: await authCookie(server) };
    const created = await json<{ id: string }>(server.url + "/api/bots", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);
    // 先把两个 Bot 都加载进内存
    await json(server.url + "/api/bots/main/settings", { headers });
    await json(server.url + `/api/bots/${created.body.id}/settings`, { headers });

    const manager = server.manager as unknown as {
      states: Map<string, { runtime: unknown }>;
      rebuildRuntimesFor(botIds: string[]): Promise<void>;
    };
    const mainBefore = manager.states.get("main")?.runtime;
    const helperBefore = manager.states.get(created.body.id)?.runtime;
    assert.ok(mainBefore);
    assert.ok(helperBefore);

    await manager.rebuildRuntimesFor(["main"]);
    assert.notEqual(manager.states.get("main")?.runtime, mainBefore);
    assert.equal(manager.states.get(created.body.id)?.runtime, helperBefore);
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("web skills: auth, list, local dirs, detail, per-bot toggle and guards", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-skills-web-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skills-ws-"));
  const fixture = await mkdtemp(path.join(os.tmpdir(), "hl-skills-fixture-"));
  const botFixture = await mkdtemp(path.join(os.tmpdir(), "hl-skills-bot-fixture-"));
  await mkdir(path.join(botFixture, "bot-only"), { recursive: true });
  await writeFile(
    path.join(botFixture, "bot-only", "SKILL.md"),
    [
      "---",
      "name: bot-only",
      "description: Bot 专属技能",
      "triggers: [专属]",
      "---",
      "",
      "# Bot Only",
      "bot only body",
    ].join("\n"),
  );
  await mkdir(path.join(fixture, "demo"), { recursive: true });
  await writeFile(
    path.join(fixture, "demo", "SKILL.md"),
    [
      "---",
      "name: demo",
      "description: 演示技能",
      "triggers: [演示]",
      "---",
      "",
      "# Demo",
      "demo body",
    ].join("\n"),
  );
  const server = await start(workspace, dataDir);
  try {
    const unauth = await fetch(server.url + "/api/skills");
    assert.equal(unauth.status, 401);

    const headers = { cookie: await authCookie(server) };
    const empty = await json<{
      windows: { skills: unknown[]; localDirs: string[] };
      wsl: { skills: unknown[]; localDirs: string[] };
      wslSupported: boolean;
    }>(server.url + "/api/skills", { headers });
    assert.equal(empty.status, 200);
    assert.equal(empty.body.windows.skills.length, 0);
    assert.deepEqual(empty.body.windows.localDirs, []);
    // 测试宿主关闭了 WSL：分组为空且标记为不可用
    assert.equal(empty.body.wslSupported, false);
    assert.equal(empty.body.wsl.skills.length, 0);

    const added = await json<{
      windows: {
        skills: Array<{ name: string; editable: boolean; origin: string; enabledBots: number }>;
      };
    }>(server.url + "/api/skills/local-dirs", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ path: fixture }),
    });
    assert.equal(added.status, 200);
    assert.deepEqual(
      added.body.windows.skills.map((skill) => skill.name),
      ["demo"],
    );
    assert.equal(added.body.windows.skills[0]?.editable, false);
    assert.equal(added.body.windows.skills[0]?.origin, "local");

    const detail = await json<{ body: string; content: string }>(
      server.url + "/api/skills/demo",
      { headers },
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.body.body.includes("demo body"), true);
    assert.equal(detail.body.content.startsWith("---"), true);

    const missing = await fetch(server.url + "/api/skills/nope", { headers });
    assert.equal(missing.status, 404);

    const settings = await json<{
      enabledSkills: string[];
      availableSkills: Array<{ name: string }>;
      skillsWslSupported: boolean;
    }>(server.url + "/api/bots/main/settings", { headers });
    assert.equal(settings.status, 200);
    // WSL 按钮只依赖 Skills 自己的状态，测试宿主明确关闭了 WSL
    assert.equal(settings.body.skillsWslSupported, false);
    // 本地目录技能默认不启用，需要在 Bot 配置里手动开启
    assert.deepEqual(settings.body.enabledSkills, []);
    assert.deepEqual(
      settings.body.availableSkills.map((skill) => skill.name),
      ["demo"],
    );

    const on = await json<{ enabledSkills: string[] }>(
      server.url + "/api/bots/main/settings",
      {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ enabledSkills: ["demo"] }),
      },
    );
    assert.equal(on.status, 200);
    assert.deepEqual(on.body.enabledSkills, ["demo"]);
    const savedOn = JSON.parse(
      await readFile(path.join(dataDir, "bots", "main", "settings.json"), "utf8"),
    ) as { enabledSkills?: string[] };
    assert.deepEqual(savedOn.enabledSkills, ["demo"]);

    const off = await json<{ enabledSkills: string[] }>(
      server.url + "/api/bots/main/settings",
      {
        method: "PATCH",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ enabledSkills: [] }),
      },
    );
    assert.equal(off.status, 200);
    assert.deepEqual(off.body.enabledSkills, []);
    const savedOff = JSON.parse(
      await readFile(path.join(dataDir, "bots", "main", "settings.json"), "utf8"),
    ) as { enabledSkills?: string[] };
    assert.deepEqual(savedOff.enabledSkills, []);

    const withBotDir = await json<{
      skillDirs: string[];
      availableSkills: Array<{ name: string }>;
      enabledSkills: string[];
    }>(server.url + "/api/bots/main/settings", {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ skillDirs: [botFixture], enabledSkills: ["bot-only"] }),
    });
    assert.equal(withBotDir.status, 200);
    assert.deepEqual(withBotDir.body.skillDirs, [botFixture]);
    assert.deepEqual(
      withBotDir.body.availableSkills.map((skill) => skill.name),
      ["bot-only", "demo"],
    );
    assert.deepEqual(withBotDir.body.enabledSkills, ["bot-only"]);
    const savedDir = JSON.parse(
      await readFile(path.join(dataDir, "bots", "main", "settings.json"), "utf8"),
    ) as { skillDirs?: string[]; enabledSkills?: string[] };
    assert.deepEqual(savedDir.skillDirs, [botFixture]);
    assert.deepEqual(savedDir.enabledSkills, ["bot-only"]);

    // 目录内容变化后，手动刷新能重新扫描并返回最新技能列表
    await mkdir(path.join(botFixture, "later"), { recursive: true });
    await writeFile(
      path.join(botFixture, "later", "SKILL.md"),
      [
        "---",
        "name: later",
        "description: 后加的技能",
        "triggers: [后加]",
        "---",
        "",
        "# Later",
      ].join("\n"),
    );
    const refreshed = await json<{ availableSkills: Array<{ name: string }> }>(
      server.url + "/api/bots/main/skills/refresh?env=windows",
      { method: "POST", headers },
    );
    assert.equal(refreshed.status, 200);
    assert.deepEqual(
      refreshed.body.availableSkills.map((skill) => skill.name),
      ["bot-only", "demo", "later"],
    );

    const invalidDir = await fetch(server.url + "/api/bots/main/settings", {
      method: "PATCH",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ skillDirs: ["relative/skills"] }),
    });
    assert.equal(invalidDir.status, 422);

    const removedDir = await json<{
      windows: { localDirs: string[]; skills: Array<{ name: string }> };
    }>(
      server.url +
        "/api/skills/local-dirs/" +
        encodeURIComponent(fixture) +
        "?env=windows",
      { method: "DELETE", headers },
    );
    assert.equal(removedDir.status, 200);
    assert.deepEqual(removedDir.body.windows.localDirs, []);
    assert.deepEqual(
      removedDir.body.windows.skills.map((skill) => skill.name),
      [],
    );

    const remove = await fetch(server.url + "/api/skills/demo", { method: "DELETE", headers });
    assert.equal(remove.status, 403);

    const badSource = await fetch(server.url + "/api/skills/install", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/a.txt" }),
    });
    assert.equal(badSource.status, 422);

    const badLocal = await fetch(server.url + "/api/skills/local-dirs", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ path: "relative" }),
    });
    assert.equal(badLocal.status, 422);
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
    await rm(fixture, { recursive: true, force: true });
    await rm(botFixture, { recursive: true, force: true });
  }
});

test("web skills: self-authored skill is visible only to its author", async () => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), "hl-skills-authored-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skills-authored-ws-"));
  const server = await start(workspace, dataDir);
  try {
    const headers = { cookie: await authCookie(server) };
    const created = await json<{ id: string }>(server.url + "/api/bots", {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({ name: "Helper" }),
    });
    assert.equal(created.status, 201);
    // 先把两个 Bot 都加载进内存，再写入技能，才能验证默认可见集
    await json(server.url + "/api/bots/main/settings", { headers });
    await json(server.url + `/api/bots/${created.body.id}/settings`, { headers });

    const manager = server.manager as unknown as {
      skills: {
        createAuthored(input: {
          botId: string;
          name: string;
          description: string;
          triggers: string[];
          body: string;
        }): Promise<unknown>;
      };
      skillAuthorFor(botId: string): (input: {
        action: "create" | "update" | "delete" | "list";
        name?: string;
      }) => Promise<{ ok: boolean; message: string; skills?: Array<{ name: string }> }>;
      states: Map<string, { runtime: unknown }>;
    };
    await manager.skills.createAuthored({
      botId: "main",
      name: "run-node",
      description: "运行 Node 脚本",
      triggers: ["跑 node"],
      body: [
        "## 触发条件",
        "用户要求运行 Node 脚本时。",
        "## 前置检查",
        "确认 node 路径。",
        "## 步骤",
        "用完整路径执行。",
        "## 验证",
        "检查退出码。",
        "## 已知坑",
        "Git Bash 别名。",
      ].join("\n"),
    });

    const main = await json<{
      availableSkills: Array<{ name: string; authoredBy?: string }>;
      enabledSkills: string[];
    }>(server.url + "/api/bots/main/settings", { headers });
    assert.equal(main.status, 200);
    assert.deepEqual(main.body.availableSkills.map((skill) => skill.name), ["run-node"]);
    assert.equal(main.body.availableSkills[0]?.authoredBy, "main");
    assert.deepEqual(main.body.enabledSkills, ["run-node"]);

    // 运行时确实注册了 skill_author；宿主回调能列出自己创建的技能。
    const runtime = manager.states.get("main")?.runtime as
      | { tools?: { list(): Array<{ name: string }> } }
      | undefined;
    assert.ok(runtime?.tools?.list().some((tool) => tool.name === "skill_author"));
    const listed = await manager.skillAuthorFor("main")({ action: "list" });
    assert.equal(listed.ok, true);
    assert.match(listed.message, /run-node/);

    const helper = await json<{
      availableSkills: Array<{ name: string }>;
      enabledSkills: string[];
    }>(server.url + `/api/bots/${created.body.id}/settings`, { headers });
    assert.equal(helper.status, 200);
    assert.deepEqual(helper.body.availableSkills.map((skill) => skill.name), []);
    assert.deepEqual(helper.body.enabledSkills, []);

    const global = await json<{
      windows: { skills: Array<{ name: string; source?: { kind: string }; authoredBy?: string }> };
    }>(server.url + "/api/skills", { headers });
    const skill = global.body.windows.skills.find((entry) => entry.name === "run-node");
    assert.ok(skill);
    assert.equal(skill.source?.kind, "authored");
    assert.equal(skill.authoredBy, "main");
  } finally {
    await server.close();
    await rm(dataDir, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});
