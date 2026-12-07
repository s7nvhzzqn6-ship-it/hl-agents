import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FactStore, startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";

const BOT = "/api/bots/main";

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

test("memory api: MEMORY.md 读写保留事实投影并暴露提交历史", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-memory-content-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    const facts = new FactStore(botsDir);
    await facts.record("main", {
      key: "user.diet",
      body: "不吃辣",
      source: "user_explicit",
      evidenceIds: ["test"],
      volatility: "persistent",
    });

    server = await startWebServer({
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
      botsDir,
      port: 0,
    });
    const bootstrap = await fetch(server.bootstrapUrl, { redirect: "manual" });
    const cookie = bootstrap.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie);

    const initial = await call(server, cookie, BOT + "/memory/content");
    assert.equal(initial.status, 200);
    assert.equal(initial.json.content.includes("hl:facts:begin"), false);

    const written = await call(server, cookie, BOT + "/memory/content", "PUT", {
      content: "# 我的偏好\n\n- 喜欢简洁的回答",
    });
    assert.equal(written.status, 200);
    assert.match(written.json.content, /喜欢简洁的回答/);
    assert.equal(written.json.content.includes("hl:facts:begin"), false);
    assert.equal(written.json.warning, undefined);

    const file = await readFile(path.join(botsDir, "main", "memory", "MEMORY.md"), "utf8");
    assert.match(file, /喜欢简洁的回答/);
    assert.match(file, /hl:facts:begin/);
    assert.match(file, /不吃辣/);

    const reread = await call(server, cookie, BOT + "/memory/content");
    assert.equal(reread.status, 200);
    assert.match(reread.json.content, /喜欢简洁的回答/);
    assert.equal(reread.json.content.includes("hl:facts:begin"), false);

    const tooLarge = await call(server, cookie, BOT + "/memory/content", "PUT", {
      content: "x".repeat(20_001),
    });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.json.error.code, "TOO_LARGE");

    const log = await call(server, cookie, BOT + "/memory");
    assert.equal(log.status, 200);
    assert.ok(Array.isArray(log.json.commits));
    assert.ok(log.json.commits.length >= 1, "写入 MEMORY.md 后应产生提交");
    const hash = log.json.commits[0].hash as string;
    assert.match(hash, /^[0-9a-f]{7,40}$/i);

    const diff = await call(server, cookie, BOT + "/memory/commits/" + hash);
    assert.equal(diff.status, 200);
    assert.equal(diff.json.hash, hash);
    assert.match(diff.json.diff, /喜欢简洁的回答/);

    const missingBot = await call(server, cookie, "/api/bots/nope/memory/content");
    assert.equal(missingBot.status, 404);

    const factsView = await call(server, cookie, BOT + "/memory/facts");
    assert.equal(factsView.status, 200);
    const factId = factsView.json.facts[0]?.id as string;
    assert.ok(factId);

    const tooLongBody = await call(server, cookie, BOT + "/memory/facts/" + factId, "PATCH", {
      body: "x".repeat(801),
    });
    assert.equal(tooLongBody.status, 422);

    const unknownFact = await call(server, cookie, BOT + "/memory/facts/fact-missing", "DELETE");
    assert.equal(unknownFact.status, 404);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("memory api: 保存 MEMORY.md 只重建对应 Bot 的 runtime", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-memory-rebuild-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    for (const id of ["main", "dev"]) {
      await mkdir(path.join(botsDir, id), { recursive: true });
      await writeFile(
        path.join(botsDir, id, "bot.json"),
        JSON.stringify({
          schemaVersion: 1,
          id,
          name: id === "main" ? "主助手" : "开发助手",
          status: "active",
        }),
        "utf8",
      );
    }
    server = await startWebServer({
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
      botsDir,
      port: 0,
    });
    const bootstrap = await fetch(server.bootstrapUrl, { redirect: "manual" });
    const cookie = bootstrap.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie);

    const manager = server.manager as unknown as {
      states: Map<string, { runtime: unknown }>;
      replaceRuntime: (state: { record: { botId: string } }, options?: unknown) => void;
    };
    const rebuilt: string[] = [];
    const originalReplace = manager.replaceRuntime.bind(manager);
    manager.replaceRuntime = (state, options) => {
      rebuilt.push(state.record.botId);
      originalReplace(state, options);
    };
    const mainBefore = manager.states.get("main")?.runtime;
    const devBefore = manager.states.get("dev")?.runtime;
    assert.ok(mainBefore && devBefore, "两个 Bot 的 runtime 都应已初始化");

    const written = await call(server, cookie, BOT + "/memory/content", "PUT", {
      content: "# 新记忆\n\n- 只重建 main",
    });
    assert.equal(written.status, 200);

    assert.deepEqual(rebuilt, ["main"], "保存 MEMORY.md 不应重建其他 Bot");
    assert.notEqual(manager.states.get("main")?.runtime, mainBefore, "main 的 runtime 应被重建");
    assert.equal(manager.states.get("dev")?.runtime, devBefore, "dev 的 runtime 不应被重建");
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("memory api: 运行时重建失败不影响 MEMORY.md 保存", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-memory-rebuild-fail-"));
  const dataDir = path.join(workspace, "web");
  const botsDir = path.join(dataDir, "bots-registry");
  let server: RunningWebServer | null = null;
  try {
    await mkdir(path.join(botsDir, "main"), { recursive: true });
    await writeFile(
      path.join(botsDir, "main", "bot.json"),
      JSON.stringify({ schemaVersion: 1, id: "main", name: "主助手", status: "active" }),
      "utf8",
    );
    server = await startWebServer({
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
      botsDir,
      port: 0,
    });
    const bootstrap = await fetch(server.bootstrapUrl, { redirect: "manual" });
    const cookie = bootstrap.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.ok(cookie);

    const manager = server.manager as unknown as {
      rebuildRuntimesFor: (botIds: Iterable<string>) => Promise<void>;
    };
    manager.rebuildRuntimesFor = async () => {
      throw new Error("skill refresh failed");
    };

    const written = await call(server, cookie, BOT + "/memory/content", "PUT", {
      content: "# 新记忆\n\n- 重建失败也要保存成功",
    });
    assert.equal(written.status, 200);
    assert.match(written.json.content, /重建失败也要保存成功/);
    assert.match(written.json.warning, /已保存/);
    assert.match(written.json.warning, /运行时没有刷新/);
    const saved = await readFile(path.join(botsDir, "main", "memory", "MEMORY.md"), "utf8");
    assert.ok(saved.includes("重建失败也要保存成功"));
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
