import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadConfig } from "@hl/harness";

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
  try {
    await run({ dir, configPath });
  } finally {
    if (previous === undefined) delete process.env.HL_HOME;
    else process.env.HL_HOME = previous;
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
