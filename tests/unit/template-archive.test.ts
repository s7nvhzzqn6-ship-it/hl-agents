import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { zipSync, strToU8 } from "fflate";
import { parseManifest, unpackArchive, buildArchive, type ImportDeps } from "../../packages/host/src/template-archive.ts";
import { RemoteBotTemplateStore } from "../../packages/host/src/remote-bot-template-store.ts";
import { BotTemplateStore } from "../../packages/host/src/bot-template-store.ts";

test("模板包 manifest 严格校验：版本/kind/字段", () => {
  assert.throws(() => parseManifest({ schemaVersion: 2, kind: "bot" }), /不支持的模板包版本/);
  assert.throws(() => parseManifest({ schemaVersion: 1, kind: "x" }), /kind/);
  assert.throws(() => parseManifest({ schemaVersion: 1, kind: "bot", template: {} }), /template.name/);
  const ok = parseManifest({
    schemaVersion: 1, kind: "bot", template: { name: "编码", config: { model: "m" } },
    resources: {}, requirements: {}, warnings: [],
  });
  assert.equal(ok.template.config?.model, "m");
  assert.deepEqual(ok.resources.skills, []);
});

test("模板包拒绝路径穿越与重复条目", async () => {
  const bad = Buffer.from(zipSync({ "manifest.json": strToU8(JSON.stringify({ schemaVersion: 1, kind: "deploy", template: { name: "x" }, resources: {}, requirements: {} })), "../evil.txt": strToU8("x") }));
  await assert.rejects(unpackArchive(bad), /非法归档路径/);
});

test("远端模板 store：内置种子与保护", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tpl-store-"));
  try {
    const store = new RemoteBotTemplateStore(dir);
    await store.load();
    assert.deepEqual(store.list().map((t) => t.id).sort(), ["coding", "full", "minimal"]);
    const custom = await store.upsert({ name: "仅工具", capabilities: ["tools"] });
    assert.equal(custom.capabilities.length, 1);
    await assert.rejects(store.remove("full"), /内置模板不可删除/);
    await store.load();
    assert.ok(store.get(custom.id));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("Bot 模板 store：config 白名单，不保存 skillDirs", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "bot-tpl-store-"));
  try {
    const store = new BotTemplateStore(dir);
    await store.load();
    const t = await store.save({
      name: "编码", ownerUserId: "u1",
      config: { model: "m", enabledSkills: ["a"], skillDirs: ["/secret/path"], soul: "hi" },
    });
    assert.equal(t.config.model, "m");
    assert.equal((t.config as Record<string, unknown>).skillDirs, undefined);
    assert.equal(store.get(t.id, "u2"), undefined);
    assert.ok(store.get(t.id, "u1"));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("导出模板包：MCP 敏感字段默认脱敏", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tpl-export-"));
  try {
    const dataDir = path.join(dir, "data");
    const skillsDir = path.join(dir, "skills");
    await mkdir(dataDir, { recursive: true });
    await mkdir(skillsDir, { recursive: true });
    const store = new BotTemplateStore(dataDir);
    await store.load();
    const t = await store.save({
      name: "MCP", ownerUserId: "u1",
      config: { model: "m", enabledMcpServers: ["srv"] },
    });
    const mcpServers = {
      merge: async () => [{ config: { name: "srv", transport: "http", url: "http://x", headers: { Authorization: "secret" } } }],
      upsert: async () => ({ name: "srv" }),
      setEnabled: async () => undefined,
    } as unknown as ImportDeps["mcpServers"];
    const zip = await buildArchive({
      kind: "bot", template: t, includeSecrets: false,
      skillsDir, dataDir, mcpServers,
    });
    const { dir: staged, manifest } = await unpackArchive(zip);
    assert.equal(manifest.resources.mcpServers.length, 1);
    const headers = manifest.resources.mcpServers[0].config.headers as Record<string, unknown> | undefined;
    assert.equal(headers?.Authorization, "");
    assert.ok(manifest.resources.mcpServers[0].redactedFields.includes("headers.Authorization"));
    await rm(staged, { recursive: true, force: true });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
