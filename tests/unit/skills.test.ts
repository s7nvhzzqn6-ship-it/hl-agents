import { test } from "vitest";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalWorkspaceFs, parseSkillMarkdown, SkillRegistry } from "@hl/harness";
import { SkillLibrary, SkillLibraryError, parseSkillSource } from "@hl/host";

function skillMarkdown(name: string, body: string, triggers = "演示"): string {
  return [
    "---",
    "name: " + name,
    "description: " + name + " 的描述",
    "triggers: [" + triggers + "]",
    "---",
    "",
    "# " + name,
    body,
  ].join("\n");
}

async function tempRoot(): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), "hl-skills-"));
}

test("skills: parse frontmatter and reject invalid SKILL.md", () => {
  const parsed = parseSkillMarkdown(skillMarkdown("demo", "正文"));
  assert.ok(parsed);
  assert.equal(parsed.meta.name, "demo");
  assert.deepEqual(parsed.meta.triggers, ["演示"]);
  assert.equal(parsed.body.includes("正文"), true);
  assert.equal(parsed.meta.userInvocable, true);

  assert.equal(parseSkillMarkdown("no frontmatter"), null);
  assert.equal(parseSkillMarkdown("---\nname: Bad Name\n---\nbody"), null);
  assert.equal(parseSkillMarkdown("---\nname: [unclosed\n---\nbody"), null);
  assert.equal(parseSkillMarkdown("---\ndescription: x\n---\nbody"), null);

  const withCommands = parseSkillMarkdown(
    [
      "---",
      "name: device",
      "description: 设备操作",
      "triggers: [clish]",
      "commands: [ndclish, ndopencli]",
      "avoid:",
      "  - adr",
      '  - "clish -x"',
      "---",
      "",
      "正文",
    ].join("\n"),
  );
  assert.ok(withCommands);
  assert.deepEqual(withCommands.meta.commands, ["ndclish", "ndopencli"]);
  assert.deepEqual(withCommands.meta.avoid, ["adr", "clish -x"]);
});

test("skills: registry scans roots, resolves duplicates and filters enabled set", async () => {
  const root = await tempRoot();
  try {
    const first = path.join(root, "first");
    const second = path.join(root, "second");
    await mkdir(path.join(first, "alpha"), { recursive: true });
    await mkdir(path.join(second, "alpha"), { recursive: true });
    await mkdir(path.join(second, "beta"), { recursive: true });
    await writeFile(path.join(first, "alpha", "SKILL.md"), skillMarkdown("alpha", "第一份"));
    await writeFile(path.join(second, "alpha", "SKILL.md"), skillMarkdown("alpha", "第二份"));
    await writeFile(
      path.join(second, "beta", "SKILL.md"),
      skillMarkdown("beta", "beta 正文", "beta,测试").replace(
        "---\n\n",
        "commands: [ndclish, ndopencli]\n---\n\n",
      ),
    );

    const registry = new SkillRegistry({
      roots: async () => [
        { dir: first, origin: "managed" },
        { dir: second, origin: "local" },
      ],
    });
    await registry.refresh();

    assert.deepEqual(registry.list().map((skill) => skill.name), ["alpha", "beta"]);
    assert.equal(registry.list().find((skill) => skill.name === "alpha")?.origin, "managed");
    assert.ok(registry.warningList().some((warning) => warning.includes("duplicate")));
    assert.equal(registry.menuText()?.includes("- beta："), true);
    assert.equal(registry.menuText([]), "");
    // 技能声明 commands 时，菜单直接展示封装命令，提醒模型别造轮子
    assert.match(registry.menuText() ?? "", /- beta：.*（命令：ndclish \/ ndopencli）/);

    const body = await registry.load("alpha");
    assert.equal(body.body.includes("第一份"), true);
    await assert.rejects(
      () => registry.load("beta", []),
      (error: unknown) => error instanceof Error && error.message.includes("not enabled"),
    );
    assert.deepEqual(
      registry.search("beta", 5).map((skill) => skill.name),
      ["beta"],
    );
    // "*" 与空查询用于“列出全部已启用技能”，不能返回 NOT_FOUND
    assert.deepEqual(
      registry.search("*", 5).map((skill) => skill.name),
      ["alpha", "beta"],
    );
    assert.deepEqual(
      registry.search("  ", 5).map((skill) => skill.name),
      ["alpha", "beta"],
    );
    assert.deepEqual(
      registry.search("*", 1).map((skill) => skill.name),
      ["alpha"],
    );
    assert.deepEqual(registry.search("*", 5, ["beta"]).map((skill) => skill.name), ["beta"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skills: menu collapses to search entry when more than 50 skills", async () => {
  const root = await tempRoot();
  try {
    for (let index = 0; index < 51; index += 1) {
      const dir = path.join(root, "skill-" + String(index).padStart(2, "0"));
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "SKILL.md"), skillMarkdown("skill-" + index, "body"));
    }
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();
    assert.equal(registry.size(), 51);
    const menu = registry.menuText() ?? "";
    assert.equal(menu.includes("skill_search"), true);
    assert.equal(menu.split("\n").length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skills: parse github, git, archive and single file sources", () => {
  const github = parseSkillSource("https://github.com/o/r/tree/main/skills/x");
  assert.equal(github.kind, "github");
  assert.equal(github.ref, "main");
  assert.equal(github.subdir, "skills/x");
  assert.equal(github.url, "https://codeload.github.com/o/r/tar.gz/main");
  assert.equal(github.gitUrl, "https://github.com/o/r.git");

  assert.equal(parseSkillSource("https://github.com/o/r").kind, "github");
  assert.equal(parseSkillSource("https://gitlab.com/o/r.git").kind, "git");
  assert.equal(parseSkillSource("https://example.com/a.zip").kind, "archive");
  assert.equal(parseSkillSource("https://example.com/a.tar.gz").kind, "archive");
  assert.equal(
    parseSkillSource("https://raw.githubusercontent.com/o/r/main/SKILL.md").kind,
    "file",
  );

  assert.throws(() => parseSkillSource("ftp://example.com/a.zip"), /http/);
  assert.throws(() => parseSkillSource("https://example.com/a.txt"), /unsupported/);
  assert.throws(
    () => parseSkillSource("https://github.com/o/r", undefined, "../etc"),
    /\.\./,
  );
});

test("skills: install, update, rollback and uninstall a single-file source", async () => {
  const root = await tempRoot();
  let content = skillMarkdown("demo", "v1");
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/markdown" });
    response.end(content);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const url = "http://127.0.0.1:" + port + "/SKILL.md";
  const library = new SkillLibrary({ root, allowPrivateNetwork: true, localDirs: [] });

  try {
    await library.init();

    const preview = await library.install({ url });
    assert.ok("skills" in preview);
    assert.equal(preview.skills[0]?.name, "demo");

    const installed = await library.install({ url, confirm: true });
    assert.ok("installed" in installed);
    assert.equal(installed.installed[0]?.name, "demo");
    assert.equal((await library.detail("demo")).body.includes("v1"), true);

    const again = await library.install({ url, confirm: true });
    assert.ok("skipped" in again);
    assert.equal(again.skipped[0]?.reason.includes("已安装"), true);

    content = skillMarkdown("demo", "v2");
    const updates = await library.checkUpdates();
    assert.equal(updates[0]?.name, "demo");
    assert.equal(updates[0]?.changed, true);

    await library.update("demo");
    assert.equal((await library.detail("demo")).body.includes("v2"), true);

    await library.writeContent("demo", skillMarkdown("demo", "local-edit"));
    assert.equal((await library.detail("demo")).userEdited, true);
    await assert.rejects(
      () => library.update("demo"),
      (error: unknown) => error instanceof SkillLibraryError && error.code === "SKILL_LOCAL_CHANGES",
    );

    await library.rollback("demo");
    assert.equal((await library.detail("demo")).body.includes("v1"), true);

    await library.uninstall("demo");
    assert.equal((await library.view()).skills.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});

test("skills: managed local dirs are read-only and reject relative paths", async () => {
  const root = await tempRoot();
  const local = await tempRoot();
  try {
    await mkdir(path.join(local, "demo"), { recursive: true });
    await writeFile(path.join(local, "demo", "SKILL.md"), skillMarkdown("demo", "body"));
    const library = new SkillLibrary({ root, localDirs: [] });
    await library.init();

    const view = await library.addLocalDir(local);
    const skill = view.skills.find((entry) => entry.name === "demo");
    assert.ok(skill);
    assert.equal(skill.editable, false);
    assert.equal(skill.removable, false);

    await assert.rejects(
      () => library.writeContent("demo", skillMarkdown("demo", "changed")),
      (error: unknown) => error instanceof SkillLibraryError && error.code === "SKILL_READONLY",
    );
    await assert.rejects(
      () => library.uninstall("demo"),
      (error: unknown) => error instanceof SkillLibraryError && error.code === "SKILL_READONLY",
    );
    await assert.rejects(() => library.addLocalDir("relative/path"), /absolute/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(local, { recursive: true, force: true });
  }
});

test("skills: bot profile registry adds private dirs without leaking them globally", async () => {
  const root = await tempRoot();
  const global = path.join(root, "global");
  const botOnly = path.join(root, "bot-only");
  try {
    await mkdir(path.join(global, "shared"), { recursive: true });
    await mkdir(path.join(botOnly, "shared"), { recursive: true });
    await mkdir(path.join(botOnly, "private"), { recursive: true });
    await writeFile(path.join(global, "shared", "SKILL.md"), skillMarkdown("shared", "全局版本"));
    await writeFile(path.join(botOnly, "shared", "SKILL.md"), skillMarkdown("shared", "Bot 版本"));
    await writeFile(path.join(botOnly, "private", "SKILL.md"), skillMarkdown("private", "Bot 专属"));

    const library = new SkillLibrary({
      root: path.join(root, "library"),
      localDirs: [global],
      wslLocalDirs: [],
      wslSupported: () => false,
    });
    await library.init();

    assert.deepEqual(
      library.registry.list().map((skill) => skill.name),
      ["shared"],
    );
    const body = await library.registry.load("shared");
    assert.equal(body.body.includes("全局版本"), true);

    const botRegistry = library.registryForProfile([botOnly], "windows");
    await botRegistry.refresh();
    assert.deepEqual(
      botRegistry.list().map((skill) => skill.name),
      ["private", "shared"],
    );
    const privateBody = await botRegistry.load("private");
    assert.equal(privateBody.body.includes("Bot 专属"), true);
    const sharedBody = await botRegistry.load("shared");
    assert.equal(sharedBody.body.includes("全局版本"), true);
    assert.ok(botRegistry.warningList().some((warning) => warning.includes("duplicate")));

    await assert.rejects(
      () => library.resolveBotSkillDirs(["relative/skills"], "windows"),
      (error: unknown) => error instanceof SkillLibraryError && error.code === "SKILL_SOURCE_INVALID",
    );
    await assert.rejects(
      () => library.resolveBotSkillDirs([path.join(root, "missing")], "windows"),
      /不存在/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skills: remote 注册表按 connectionId 隔离，切换连接看到各自的技能", async () => {
  const root = await tempRoot();
  try {
    const connA = path.join(root, "conn-a");
    const connB = path.join(root, "conn-b");
    for (const [dir, name] of [
      [connA, "skill-a"],
      [connB, "skill-b"],
    ] as const) {
      await mkdir(path.join(dir, name), { recursive: true });
      await writeFile(path.join(dir, name, "SKILL.md"), skillMarkdown(name, name + " 正文"));
    }

    const library = new SkillLibrary({ root: path.join(root, "library") });
    const fs = new LocalWorkspaceFs();
    for (const [id, dir, name] of [
      ["conn-a", connA, "skill-a"],
      ["conn-b", connB, "skill-b"],
    ] as const) {
      library.configureRemote(id, {
        fs,
        roots: async () => [{ dir, origin: "local" }],
      });
      await library.refreshRemoteRegistry(id);
      assert.equal(library.hasRemote(id), true);
      assert.deepEqual(
        (await library.viewRemote(id)).skills.map((skill) => skill.name),
        [name],
      );
    }

    // 两个连接的注册表互不影响：各自只看到自己的技能
    const regA = library.registryFor("remote", "conn-a");
    const regB = library.registryFor("remote", "conn-b");
    assert.notEqual(regA, regB);
    assert.deepEqual(regA.list().map((skill) => skill.name), ["skill-a"]);
    assert.deepEqual(regB.list().map((skill) => skill.name), ["skill-b"]);

    // 带专属目录的 Bot 注册表也按连接缓存隔离
    const profileA = library.registryForProfile([connA], "remote", "conn-a");
    const profileB = library.registryForProfile([connA], "remote", "conn-b");
    assert.notEqual(profileA, profileB);
    await profileA.refresh();
    await profileB.refresh();
    assert.deepEqual(profileA.list().map((skill) => skill.name), ["skill-a"]);
    assert.deepEqual(profileB.list().map((skill) => skill.name), ["skill-a", "skill-b"]);

    // 详情也按连接读取：同一技能名若存在，取对应连接的内容
    const detailA = await library.detailRemote("skill-a", "conn-a");
    assert.equal(detailA.body.includes("skill-a 正文"), true);
    await assert.rejects(() => library.detailRemote("skill-a", "conn-b"));

    // 删除连接后该连接变为空，其它连接不受影响
    library.removeRemote("conn-a");
    assert.equal(library.hasRemote("conn-a"), false);
    assert.deepEqual((await library.viewRemote("conn-a")).skills, []);
    assert.deepEqual(regB.list().map((skill) => skill.name), ["skill-b"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
