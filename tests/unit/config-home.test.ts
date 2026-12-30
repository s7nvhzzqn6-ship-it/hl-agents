import assert from "node:assert/strict";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import { loadConfig } from "@hl/harness";
import { saveSetupConfig } from "../../apps/desktop/src/setup.ts";

const BASE_CONFIG = [
  "provider:",
  "  kind: deepseek",
  '  api_key: "sk-test"',
  'workspace: "./workspace"',
  "",
].join("\n");

async function withConfig(
  body: string,
  run: (context: { dir: string; configPath: string }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-home-"));
  const configPath = path.join(dir, "config.yaml");
  await writeFile(configPath, body);
  const previous = process.env.HL_HOME;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    await run({ dir, configPath });
  } finally {
    if (previous === undefined) delete process.env.HL_HOME;
    else process.env.HL_HOME = previous;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    await rm(dir, { recursive: true, force: true });
  }
}

test("config home: 默认基于用户主目录的 .hl", async () => {
  await withConfig(BASE_CONFIG, async ({ dir, configPath }) => {
    delete process.env.HL_HOME;
    const config = await loadConfig({ path: configPath, cwd: dir });
    assert.equal(config.home, path.join(os.homedir(), ".hl"));
  });
});

test("config home: 配置里的 home 支持相对路径与 ~", async () => {
  await withConfig(BASE_CONFIG + 'home: "./data-home"\n', async ({ dir, configPath }) => {
    const config = await loadConfig({ path: configPath, cwd: dir });
    assert.equal(config.home, path.resolve(dir, "data-home"));
  });
  await withConfig(BASE_CONFIG + 'home: "~/hl-home"\n', async ({ dir, configPath }) => {
    const config = await loadConfig({ path: configPath, cwd: dir });
    assert.equal(config.home, path.join(os.homedir(), "hl-home"));
  });
});

test("config home: HL_HOME 环境变量生效，且配置里的 home 优先", async () => {
  await withConfig(BASE_CONFIG, async ({ dir, configPath }) => {
    process.env.HL_HOME = path.join(dir, "from-env");
    const config = await loadConfig({ path: configPath, cwd: dir });
    assert.equal(config.home, path.resolve(dir, "from-env"));
  });
  await withConfig(BASE_CONFIG + 'home: "./from-config"\n', async ({ dir, configPath }) => {
    process.env.HL_HOME = path.join(dir, "from-env");
    const config = await loadConfig({ path: configPath, cwd: dir });
    assert.equal(config.home, path.resolve(dir, "from-config"));
  });
});

test("config home: 不允许指向文件系统根", async () => {
  const root = path.parse(os.tmpdir()).root;
  const body = BASE_CONFIG + "home: " + JSON.stringify(root) + "\n";
  await withConfig(body, async ({ dir, configPath }) => {
    await assert.rejects(() => loadConfig({ path: configPath, cwd: dir }), /home must not be/);
  });
});

test("config: 默认仍拒绝缺少 API key", async () => {
  const body = [
    "provider:",
    "  kind: deepseek",
    'workspace: "./workspace"',
    "",
  ].join("\n");
  await withConfig(body, async ({ dir, configPath }) => {
    await assert.rejects(
      () => loadConfig({ path: configPath, cwd: dir }),
      /missing DeepSeek API key/,
    );
  });
});

test("config: allowMissingApiKey 时无 key 返回空 apiKey", async () => {
  const body = [
    "provider:",
    "  kind: deepseek",
    'workspace: "./workspace"',
    "",
  ].join("\n");
  await withConfig(body, async ({ dir, configPath }) => {
    const config = await loadConfig({ path: configPath, cwd: dir, allowMissingApiKey: true });
    assert.equal(config.provider, "deepseek");
    assert.equal(config.apiKey, "");
  });
});

test("desktop setup: 允许不填 API Key 也能保存配置", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-setup-"));
  const configPath = path.join(dir, "config.yaml");
  const previous = process.env.HL_DESKTOP_CONFIG;
  const previousKey = process.env.DEEPSEEK_API_KEY;
  process.env.HL_DESKTOP_CONFIG = configPath;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    const saved = await saveSetupConfig({
      provider: "deepseek",
      model: "deepseek-v4-flash",
      baseUrl: "https://api.deepseek.com",
      apiKey: "",
      workspace: path.join(dir, "workspace"),
    });
    assert.equal(saved, configPath);
    const config = await loadConfig({ path: configPath, cwd: dir, allowMissingApiKey: true });
    assert.equal(config.provider, "deepseek");
    assert.equal(config.apiKey, "");
    assert.equal(config.workspace, await realpath(path.join(dir, "workspace")));
  } finally {
    if (previous === undefined) delete process.env.HL_DESKTOP_CONFIG;
    else process.env.HL_DESKTOP_CONFIG = previous;
    if (previousKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = previousKey;
    await rm(dir, { recursive: true, force: true });
  }
});
