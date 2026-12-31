import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { createHarness, createSkillTools, SkillRegistry } from "@hl/harness";

function skillMarkdown(name: string, triggers: string[], extra: string[] = []): string {
  return [
    "---",
    `name: ${name}`,
    `description: ${name} 的描述`,
    "triggers:",
    ...triggers.map((trigger) => `  - ${trigger}`),
    ...extra,
    "---",
    "",
    `# ${name}`,
    "正文",
  ].join("\n");
}

type StepEvent =
  | { type: "tool_call"; id: string; name: string; input: Record<string, unknown> }
  | { type: "text"; delta: string };

class ScriptedProvider implements Provider {
  readonly id = "scripted";
  readonly requests: CompletionRequest[] = [];
  private readonly script: StepEvent[][];

  constructor(script: StepEvent[][]) {
    this.script = script;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const events = this.script.shift() ?? [{ type: "text" as const, delta: "done" }];
    for (const event of events) {
      if (event.type === "tool_call") {
        yield {
          type: "tool_call",
          call: { id: event.id, name: event.name, arguments: JSON.stringify(event.input) },
        };
      } else {
        yield { type: "text", delta: event.delta };
      }
    }
    yield { type: "done", stopReason: "end" };
  }
}

test("skills: match() 按名称/触发词匹配命令，并归一化连字符", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-match-"));
  try {
    for (const [name, triggers] of [
      ["device", ["clish", "opencli", "opcli"]],
      ["md-run", ["用例执行"]],
    ] as const) {
      await mkdir(path.join(root, name), { recursive: true });
      await writeFile(path.join(root, name, "SKILL.md"), skillMarkdown(name, [...triggers]));
    }
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();

    assert.deepEqual(
      registry.match("opcli 'show version'").map((skill) => skill.name),
      ["device"],
    );
    assert.deepEqual(
      registry.match("source aliases.sh && mdrun start --case x.md").map((skill) => skill.name),
      ["md-run"],
    );
    assert.deepEqual(registry.match("echo hello"), []);
    assert.deepEqual(registry.match("clish show version", []), []);
    // 长触发词列表不能被截断：真实技能（device）有 30+ 触发词
    const longTriggers = Array.from({ length: 20 }, (_, index) => `trigger-${index}`);
    await writeFile(
      path.join(root, "long", "SKILL.md"),
      skillMarkdown("long", longTriggers),
    ).catch(async () => {
      await mkdir(path.join(root, "long"), { recursive: true });
      await writeFile(path.join(root, "long", "SKILL.md"), skillMarkdown("long", longTriggers));
    });
    await registry.refresh();
    assert.equal(registry.list().find((skill) => skill.name === "long")?.triggers.length, 20);
    assert.deepEqual(
      registry.match("run trigger-19 now").map((skill) => skill.name),
      ["long"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skills: matchCommand 只看命令位置的技能命令，不被路径/参数/通用 shell 命令误触发", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-match-command-"));
  try {
    await mkdir(path.join(root, "device"), { recursive: true });
    await writeFile(
      path.join(root, "device", "SKILL.md"),
      skillMarkdown("device", ["tail", "shell", "表", "clish", "adr", "adr-en"], [
        "commands:",
        "  - ndclish",
        "  - nr",
        "avoid:",
        "  - adr",
      ]),
    );
    await mkdir(path.join(root, "kb"), { recursive: true });
    await writeFile(
      path.join(root, "kb", "SKILL.md"),
      skillMarkdown("kb", ["知识库", "liuliangshaixuan", "hzbs"]),
    );
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();

    const names = (command: string) =>
      registry.matchCommand(command).map((skill) => skill.name);
    // 用户反馈的真实误拦：cd/ls/sed + 路径/文件名里的项目名与 hzbs 不应命中
    assert.deepEqual(
      names(
        "cd /root/code/liushai/ceshi/liuliangshaixuan && ls; echo \"=== 005 head ===\"; sed -n '1,60p' 005-hzbs-suffix-tlv.md",
      ),
      [],
    );
    // 普通 shell 命令 tail/shell 即使出现在命令位置也不触发 device
    assert.deepEqual(
      names("cd /root/code/nps-testcases && git status --porcelain | head -10; git diff --stat | tail -3"),
      [],
    );
    // 真实设备命令仍命中
    assert.deepEqual(names("adr 'show version'"), ["device"]);
    assert.deepEqual(names("cd /root/code/liushai/ceshi && timeout 25 bash -c 'source scripts/aliases.sh && adr-en \"show version\"'"), ["device"]);
    assert.deepEqual(names("ndclish 213 'show version'"), ["device"]);
    // mdrun log 的 --cmd 字符串里引用 adr 只是记录文本，不是真正执行 adr
    assert.deepEqual(
      names("cd /root/code/liushai/ceshi && source scripts/aliases.sh && mdrun log '1 清场' --cmd 'adr \"delete rule apn-dnn all\"' --echo ok --pass"),
      [],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("skills: 命中技能触发词的 bash 命令必须先 skill_load，加载后放行", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-gate-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skill-gate-ws-"));
  try {
    await mkdir(path.join(root, "device"), { recursive: true });
    await writeFile(
      path.join(root, "device", "SKILL.md"),
      skillMarkdown("device", ["clish", "opencli"]),
    );
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();

    const provider = new ScriptedProvider([
      [
        {
          type: "tool_call",
          id: "c1",
          name: "bash",
          input: { command: "clish -x /etc/clish-enable -c 'show version'" },
        },
      ],
      [
        {
          type: "tool_call",
          id: "c2",
          name: "bash",
          input: { command: "echo hello" },
        },
      ],
      [
        {
          type: "tool_call",
          id: "c3",
          name: "skill_load",
          input: { name: "device" },
        },
      ],
      [
        {
          type: "tool_call",
          id: "c4",
          name: "bash",
          input: { command: "clish -x /etc/clish-enable -c 'show version'" },
        },
      ],
      [{ type: "text", delta: "done" }],
    ]);

    const { runtime } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 8,
        maxToolCalls: 16,
        configPath: null,
      },
      provider,
      allowBash: false,
      skillMenu: registry.menuText(["device"]),
      skillRegistry: registry,
      enabledSkills: ["device"],
      skillTools: createSkillTools(registry, { enabledIds: ["device"] }),
    });

    const results: Array<{ name: string; ok: boolean; code?: string; content: string; meta?: Record<string, unknown> }> = [];
    for await (const event of runtime.run("show version", new AbortController().signal)) {
      if (event.type === "tool_result") {
        results.push({
          name: event.call.name,
          ok: event.result.ok,
          code: event.result.error?.code,
          content: event.result.content,
          meta: event.result.meta,
        });
      }
    }

    // 1) 命中 clish 触发词但本轮未加载技能：自动加载正文后直接执行当前命令，
    //    不再先失败一次要求重试（此处 allowBash=false 仍由 bash 本体返回 PERMISSION）
    assert.notEqual(results[0]?.code, "SKILL_PREFLIGHT_REQUIRED");
    assert.equal(results[0]?.code, "PERMISSION");
    assert.match(results[0]?.content ?? "", /已自动加载技能：device/);
    assert.equal(results[0]?.meta?.autoLoadedSkill, "device");
    // 技能正文与约束注入到后续模型请求
    assert.ok(
      provider.requests.some((request) => JSON.stringify(request.messages).includes("已自动加载技能正文：device")),
      "自动加载的技能正文应注入上下文",
    );
    // 2) 不命中任何触发词的普通命令：不拦截
    assert.notEqual(results[1]?.code, "SKILL_PREFLIGHT_REQUIRED");
    // 3) skill_load 成功
    assert.equal(results[2]?.name, "skill_load");
    assert.equal(results[2]?.ok, true);
    // 4) 同一轮已加载 device：放行到 bash 本体（此处 allowBash=false 返回 PERMISSION）
    assert.notEqual(results[3]?.code, "SKILL_PREFLIGHT_REQUIRED");
    assert.equal(results[3]?.code, "PERMISSION");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("skills: 加载后优先用技能声明的封装命令，底层写法被拦并给出改法，自定义脚本需显式放行", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-wrapper-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skill-wrapper-ws-"));
  try {
    await mkdir(path.join(root, "device"), { recursive: true });
    await writeFile(
      path.join(root, "device", "SKILL.md"),
      skillMarkdown("device", ["clish", "opencli", "adr"], [
        "commands:",
        "  - ndclish",
        "  - ndopencli",
        "  - ndshell",
        "  - nr",
        "avoid:",
        "  - adr",
        '  - "clish -x"',
        "  - device_exec.py",
      ]),
    );
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();

    const provider = new ScriptedProvider([
      [
        { type: "tool_call", id: "c1", name: "bash", input: { command: "adr 'show version'" } },
      ],
      [{ type: "tool_call", id: "c2", name: "skill_load", input: { name: "device" } }],
      [
        {
          type: "tool_call",
          id: "c3",
          name: "bash",
          input: { command: "clish -x /etc/clish-enable -c 'show version'" },
        },
      ],
      [
        { type: "tool_call", id: "c4", name: "bash", input: { command: "adr 'show version'" } },
      ],
      [
        { type: "tool_call", id: "c5", name: "bash", input: { command: "ndclish 213 'show version'" } },
      ],
      [
        {
          type: "tool_call",
          id: "c6",
          name: "bash",
          input: { command: "# custom: 需要抓原始报文\nclish -x /etc/clish-enable -c 'show version'" },
        },
      ],
      [{ type: "text", delta: "done" }],
    ]);

    const { runtime } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 10,
        maxToolCalls: 20,
        configPath: null,
      },
      provider,
      allowBash: false,
      skillMenu: registry.menuText(["device"]),
      skillRegistry: registry,
      enabledSkills: ["device"],
      skillTools: createSkillTools(registry, { enabledIds: ["device"] }),
    });

    const results: Array<{ id: string; name: string; code?: string; content: string }> = [];
    for await (const event of runtime.run("show version", new AbortController().signal)) {
      if (event.type === "tool_result") {
        results.push({
          id: event.call.id,
          name: event.call.name,
          code: event.result.error?.code,
          content: event.result.content,
        });
      }
    }
    const byId = (id: string) => results.find((item) => item.id === id);
    // 未加载前命中技能，自动加载正文后按技能声明的 avoid 拦截底层别名 adr 并给出改法
    assert.equal(byId("c1")?.code, "SKILL_WRAPPER_PREFERRED");
    assert.match(byId("c1")?.content ?? "", /ndclish/);
    assert.match(byId("c1")?.content ?? "", /禁用写法/);
    assert.match(byId("c1")?.content ?? "", /adr/);
    // 底层 clish -x 被引导改用封装命令
    assert.equal(byId("c3")?.code, "SKILL_WRAPPER_PREFERRED");
    assert.match(byId("c3")?.content ?? "", /ndclish/);
    // 加载后：项目临时别名 adr 也被引导
    assert.equal(byId("c4")?.code, "SKILL_WRAPPER_PREFERRED");
    // 用技能封装命令 ndclish：放行到 bash 本体（allowBash=false → PERMISSION）
    assert.equal(byId("c5")?.code, "PERMISSION");
    // 技能没覆盖的需求：显式 # custom: 注释放行
    assert.equal(byId("c6")?.code, "PERMISSION");
    // skill_load 后注入执行约束提示，且技能正文返回封装命令列表
    const loaded = results.find((item) => item.id === "c2");
    assert.match(loaded?.content ?? "", /封装命令\/别名：ndclish \/ ndopencli/);
    assert.ok(
      provider.requests.some((request) => JSON.stringify(request.messages).includes("技能执行约束")),
      "skill_load 后应在后续请求注入技能执行约束",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("skills: 已加载技能有现成命令时拦截临时 python heredoc/脚本，确需自定义可用 # custom: 放行", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-script-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skill-script-ws-"));
  try {
    await mkdir(path.join(root, "device"), { recursive: true });
    await writeFile(
      path.join(root, "device", "SKILL.md"),
      skillMarkdown("device", ["clish", "device"], [
        "commands:",
        "  - ndclish",
        "  - run-task",
      ]),
    );
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();

    const pyScript = "python3 - <<'PY'\nimport subprocess\nsubprocess.run(['run-task', '--timeout', '60'])\nprint('custom loop')\nPY";
    const provider = new ScriptedProvider([
      [{ type: "tool_call", id: "c1", name: "skill_load", input: { name: "device" } }],
      [{ type: "tool_call", id: "c2", name: "bash", input: { command: pyScript } }],
      [
        {
          type: "tool_call",
          id: "c3",
          name: "bash",
          input: { command: `# custom: 解析自定义数据\\n${pyScript}` },
        },
      ],
      [
        {
          type: "tool_call",
          id: "c4",
          name: "bash",
          input: { command: "run-task --timeout 60 -- 'show version'" },
        },
      ],
      [{ type: "text", delta: "done" }],
    ]);

    const { runtime } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 8,
        maxToolCalls: 16,
        configPath: null,
      },
      provider,
      allowBash: false,
      skillMenu: registry.menuText(["device"]),
      skillRegistry: registry,
      enabledSkills: ["device"],
      skillTools: createSkillTools(registry, { enabledIds: ["device"] }),
    });

    const results: Array<{ id: string; name: string; code?: string; content: string }> = [];
    for await (const event of runtime.run("处理数据", new AbortController().signal)) {
      if (event.type === "tool_result") {
        results.push({
          id: event.call.id,
          name: event.call.name,
          code: event.result.error?.code,
          content: event.result.content,
        });
      }
    }
    const byId = (id: string) => results.find((item) => item.id === id);
    // 临时 python 脚本批量调用已加载技能的封装命令：属于合法批处理，直接放行到 bash 本体
    assert.equal(byId("c2")?.code, "PERMISSION");
    assert.ok(!byId("c2")?.content?.includes("SKILL_SCRIPT_PREFERRED"));
    // 显式 # custom: 说明技能没覆盖：放行到 bash 本体（allowBash=false → PERMISSION）
    assert.equal(byId("c3")?.code, "PERMISSION");
    // 直接用技能命令 run-task：放行
    assert.equal(byId("c4")?.code, "PERMISSION");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("skills: 技能已加载后，普通 python 读文件/解析结果不被脚本门禁误拦", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-script-plain-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skill-script-plain-ws-"));
  try {
    await mkdir(path.join(root, "device"), { recursive: true });
    await writeFile(
      path.join(root, "device", "SKILL.md"),
      skillMarkdown("device", ["clish", "device"], ["commands:", "  - ndclish", "  - run-task"]),
    );
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();
    const provider = new ScriptedProvider([
      [{ type: "tool_call", id: "c1", name: "skill_load", input: { name: "device" } }],
      [
        {
          type: "tool_call",
          id: "c2",
          name: "bash",
          input: { command: "python3 - <<'PY'\nimport json\nprint(len(json.load(open('result.json'))))\nPY" },
        },
      ],
      [{ type: "text", delta: "done" }],
    ]);
    const { runtime } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 6,
        maxToolCalls: 12,
        configPath: null,
      },
      provider,
      allowBash: false,
      skillMenu: registry.menuText(["device"]),
      skillRegistry: registry,
      enabledSkills: ["device"],
      skillTools: createSkillTools(registry, { enabledIds: ["device"] }),
    });
    const results: Array<{ id: string; code?: string }> = [];
    for await (const event of runtime.run("解析结果", new AbortController().signal)) {
      if (event.type === "tool_result") {
        results.push({ id: event.call.id, code: event.result.error?.code });
      }
    }
    const c2 = results.find((item) => item.id === "c2");
    assert.notEqual(c2?.code, "SKILL_SCRIPT_PREFERRED");
    assert.equal(c2?.code, "PERMISSION");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("skills: 内联脚本仅编辑包含触发词/旧别名的本地文件时不误判为绕过技能命令", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-script-edit-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skill-script-edit-ws-"));
  try {
    await mkdir(path.join(root, "device"), { recursive: true });
    await writeFile(
      path.join(root, "device", "SKILL.md"),
      skillMarkdown("device", ["adr-en", "clish"], [
        "commands:",
        "  - ndclish",
        "avoid:",
        '  - "clish -x"',
      ]),
    );
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();
    const editScript =
      "python3 - <<'PY'\np='scripts/run_007.sh'\ns=open(p).read().replace('adr-en \"show rule\"','adr-en \"show rule id\"')\nopen(p,'w').write(s)\nPY";
    const provider = new ScriptedProvider([
      [{ type: "tool_call", id: "load1", name: "skill_load", input: { name: "device" } }],
      [{ type: "tool_call", id: "edit1", name: "bash", input: { command: editScript } }],
      [{ type: "text", delta: "done" }],
    ]);
    const { runtime } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 6,
        maxToolCalls: 12,
        configPath: null,
      },
      provider,
      allowBash: false,
      skillMenu: registry.menuText(["device"]),
      skillRegistry: registry,
      enabledSkills: ["device"],
      skillTools: createSkillTools(registry, { enabledIds: ["device"] }),
    });
    const results: Array<{ id: string; code?: string }> = [];
    for await (const event of runtime.run("编辑项目脚本", new AbortController().signal)) {
      if (event.type === "tool_result") {
        results.push({ id: event.call.id, code: event.result.error?.code });
      }
    }
    assert.equal(results.find((item) => item.id === "load1")?.code, undefined);
    assert.equal(
      results.find((item) => item.id === "edit1")?.code,
      "PERMISSION",
      "editing local script mentioning adr-en should not be blocked as bypassing device commands",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});

test("skills: 已加载技能资产的 #skill-asset 标记可放行临时脚本门禁，未标记仍被拦", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-asset-gate-"));
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skill-asset-gate-ws-"));
  try {
    await mkdir(path.join(root, "device", "assets"), { recursive: true });
    await writeFile(
      path.join(root, "device", "SKILL.md"),
      skillMarkdown("device", ["device"], ["commands:", "  - ndclish"]),
    );
    await writeFile(path.join(root, "device", "assets", "run.sh"), "#!/bin/sh\necho asset\n");
    const registry = new SkillRegistry({ roots: async () => [{ dir: root, origin: "local" }] });
    await registry.refresh();
    const inlineScript = "python3 - <<'PY'\nprint('device')\nPY";
    const provider = new ScriptedProvider([
      [{ type: "tool_call", id: "load1", name: "skill_load", input: { name: "device" } }],
      [
        {
          type: "tool_call",
          id: "asset1",
          name: "bash",
          input: { command: `# skill-asset: device/run.sh\n${inlineScript}` },
        },
      ],
      [{ type: "tool_call", id: "plain1", name: "bash", input: { command: inlineScript } }],
      [{ type: "text", delta: "done" }],
    ]);
    const { runtime } = createHarness({
      config: {
        apiKey: "fake",
        baseUrl: "http://fake",
        model: "fake",
        workspace,
        maxSteps: 8,
        maxToolCalls: 16,
        configPath: null,
      },
      provider,
      allowBash: false,
      skillMenu: registry.menuText(["device"]),
      skillRegistry: registry,
      enabledSkills: ["device"],
      skillTools: createSkillTools(registry, { enabledIds: ["device"] }),
    });
    const results: Array<{ id: string; code?: string }> = [];
    for await (const event of runtime.run("跑设备脚本", new AbortController().signal)) {
      if (event.type === "tool_result") {
        results.push({ id: event.call.id, code: event.result.error?.code });
      }
    }
    assert.equal(results.find((item) => item.id === "load1")?.code, undefined);
    assert.equal(
      results.find((item) => item.id === "asset1")?.code,
      "PERMISSION",
      "asset marker should bypass script guard and reach bash",
    );
    assert.equal(
      results.find((item) => item.id === "plain1")?.code,
      "SKILL_SCRIPT_PREFERRED",
      "without asset marker the inline script guard still blocks",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
});
