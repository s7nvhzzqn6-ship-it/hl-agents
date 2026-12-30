import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createSkillTools, SkillRegistry } from "@hl/harness";
import { SkillLibrary, SkillLibraryError } from "@hl/host";

const BODY = [
  "## 触发条件",
  "用户要求在工作区跑 Node 脚本时使用。",
  "## 前置检查",
  "先用 where node 确认解释器路径。",
  "## 步骤",
  "1. 确认 node 路径",
  "2. 用完整路径执行脚本",
  "## 验证",
  "检查退出码为 0 且输出了预期文件。",
  "## 已知坑",
  "Git Bash 下直接写 node 可能命中 Windows 别名。",
].join("\n");

function skillMarkdown(name: string, body: string): string {
  return [
    "---",
    "name: " + name,
    "description: " + name + " 的描述",
    "triggers: [演示]",
    "---",
    "",
    body,
  ].join("\n");
}

async function library(): Promise<{ root: string; skills: SkillLibrary }> {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-assets-"));
  const skills = new SkillLibrary({ root, localDirs: [], wslSupported: () => false });
  await skills.init();
  return { root, skills };
}

test("authored skills: create with script+template assets, registry loads sorted assets", async () => {
  const { root, skills } = await library();
  try {
    await skills.createAuthored({
      botId: "main",
      name: "run-node",
      description: "在工作区运行 Node 脚本",
      triggers: ["跑 node 脚本"],
      body: BODY,
      assets: [
        { name: "zeta.md", content: "# 模板\n" },
        { name: "alpha.sh", content: "#!/bin/sh\necho hi\n" },
        { name: "mid.py", kind: "script", content: "print('hi')\n" },
      ],
    });

    const assetsDir = path.join(root, "installed", "run-node", "assets");
    assert.equal(
      await readFile(path.join(assetsDir, "alpha.sh"), "utf8"),
      "#!/bin/sh\necho hi\n",
    );
    assert.equal(await readFile(path.join(assetsDir, "zeta.md"), "utf8"), "# 模板\n");

    const loaded = await skills.registry.load("run-node");
    assert.deepEqual(
      loaded.assets?.map((asset) => asset.name),
      ["alpha.sh", "mid.py", "zeta.md"],
    );
    assert.equal(loaded.assets?.find((asset) => asset.name === "alpha.sh")?.kind, "script");
    assert.equal(loaded.assets?.find((asset) => asset.name === "zeta.md")?.kind, "template");
    assert.equal(loaded.assets?.find((asset) => asset.name === "mid.py")?.kind, "script");
    const meta = skills.registry.list().find((entry) => entry.name === "run-node");
    assert.deepEqual(meta?.assetNames, ["alpha.sh", "mid.py", "zeta.md"]);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("authored skills: update with assets replaces old set; omitting keeps assets; delete removes assets", async () => {
  const { root, skills } = await library();
  try {
    await skills.createAuthored({
      botId: "main",
      name: "run-node",
      description: "在工作区运行 Node 脚本",
      triggers: ["跑 node 脚本"],
      body: BODY,
      assets: [
        { name: "old.sh", content: "echo old\n" },
        { name: "keep.md", content: "旧模板\n" },
      ],
    });

    // 更新只给 assets：替换旧资产目录
    await skills.updateAuthored({
      botId: "main",
      name: "run-node",
      assets: [{ name: "new.sh", content: "echo new\n" }],
    });
    let loaded = await skills.registry.load("run-node");
    assert.deepEqual(loaded.assets?.map((asset) => asset.name), ["new.sh"]);
    await assert.rejects(() =>
      readFile(path.join(root, "installed", "run-node", "assets", "old.sh"), "utf8"),
    );

    // 省略 assets：保留现有资产
    await skills.updateAuthored({
      botId: "main",
      name: "run-node",
      body: BODY + "\n补充：先检查端口是否被占用。",
    });
    loaded = await skills.registry.load("run-node");
    assert.deepEqual(loaded.assets?.map((asset) => asset.name), ["new.sh"]);
    assert.match(loaded.body, /端口是否被占用/);

    // 显式空数组：清空资产
    await skills.updateAuthored({ botId: "main", name: "run-node", assets: [] });
    loaded = await skills.registry.load("run-node");
    assert.equal(loaded.assets, undefined);

    await skills.updateAuthored({
      botId: "main",
      name: "run-node",
      assets: [{ name: "again.sh", content: "echo again\n" }],
    });
    await skills.deleteAuthored({ botId: "main", name: "run-node" });
    await assert.rejects(() =>
      readFile(path.join(root, "installed", "run-node", "assets", "again.sh"), "utf8"),
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("authored skills: reject invalid asset name, extension, count and size", async () => {
  const { root, skills } = await library();
  const base = {
    botId: "main",
    name: "bad-assets",
    description: "非法资产",
    triggers: ["测试"],
    body: BODY,
  };
  try {
    const invalidCases: Array<{ name: string; content: string }[]> = [
      [{ name: "../evil.sh", content: "echo x" }],
      [{ name: "dir/evil.sh", content: "echo x" }],
      [{ name: "evil.exe", content: "x" }],
      [{ name: ".hidden.sh", content: "x" }],
      Array.from({ length: 6 }, (_, index) => ({ name: `a${index}.sh`, content: "echo x" })),
      [{ name: "big.sh", content: "x".repeat(16 * 1024 + 1) }],
      [
        { name: "a.txt", content: "x".repeat(16 * 1024) },
        { name: "b.txt", content: "x".repeat(16 * 1024) },
        { name: "c.txt", content: "x".repeat(1024) },
      ],
    ];
    for (const assets of invalidCases) {
      await assert.rejects(
        () => skills.createAuthored({ ...base, assets }),
        (error: unknown) =>
          error instanceof SkillLibraryError && error.code === "SKILL_INVALID",
      );
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("skill_load: appends asset section and returns meta.assets with bytes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-load-assets-"));
  try {
    const dir = path.join(root, "demo");
    await mkdir(path.join(dir, "assets"), { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), skillMarkdown("demo", "技能正文"));
    await writeFile(path.join(dir, "assets", "run.sh"), "#!/bin/sh\necho hi\n");
    await writeFile(path.join(dir, "assets", "note.md"), "# 模板\n");
    // 不允许的文件被忽略
    await writeFile(path.join(dir, "assets", "ignored.exe"), "binary");
    await writeFile(path.join(dir, "assets", "huge.txt"), "x".repeat(16 * 1024 + 1));

    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();
    const tools = createSkillTools(registry, { enabledIds: null });
    const load = tools.find((tool) => tool.name === "skill_load");
    assert.ok(load);

    const ctx = {
      turnId: "turn-1",
      runId: "run-1",
      workspace: process.cwd(),
      signal: new AbortController().signal,
      log: () => undefined,
      budget: { maxSteps: 8, maxToolCalls: 16 },
      callId: "call-1",
    };
    const result = await load.run({ name: "demo" }, ctx);
    assert.equal(result.ok, true);
    assert.match(result.content, /## 技能资产（assets）/);
    assert.match(result.content, /### run\.sh \(script\)/);
    assert.match(result.content, /### note\.md \(template\)/);
    assert.match(result.content, /# skill-asset: <skill>\/<name>/);
    assert.equal(result.content.includes("ignored.exe"), false);
    assert.equal(result.content.includes("huge.txt"), false);
    assert.equal(result.meta?.skill, "demo");
    assert.deepEqual(result.meta?.assets, [
      { name: "note.md", kind: "template", bytes: Buffer.byteLength("# 模板\n", "utf8") },
      { name: "run.sh", kind: "script", bytes: Buffer.byteLength("#!/bin/sh\necho hi\n", "utf8") },
    ]);
    assert.equal("skill" in (result.meta ?? {}), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skill_load: behavior unchanged when skill has no assets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-load-no-assets-"));
  try {
    const dir = path.join(root, "plain");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "SKILL.md"), skillMarkdown("plain", "无资产正文"));
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();
    const tools = createSkillTools(registry, { enabledIds: null });
    const load = tools.find((tool) => tool.name === "skill_load");
    assert.ok(load);
    const result = await load.run(
      { name: "plain" },
      {
        turnId: "t",
        runId: "r",
        workspace: process.cwd(),
        signal: new AbortController().signal,
        log: () => undefined,
        budget: { maxSteps: 1, maxToolCalls: 1 },
        callId: "c",
      },
    );
    assert.equal(result.ok, true);
    assert.equal(result.content.includes("技能资产"), false);
    assert.equal(result.meta?.assets, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
