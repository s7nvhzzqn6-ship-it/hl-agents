#!/usr/bin/env node
/**
 * 自改进真实评测：同一组固定任务，在「学习关闭 / 学习开启」两组 Bot 上各跑两轮。
 *
 * 默认用 ~/.hl/config.yaml 里的真实模型（或 --model 覆盖），不打印密钥。
 * 没有配置密钥时可用 --fake 跑确定性模式：仍走真实分发/复盘链路，只把模型决策脚本化。
 * 第一轮用于让学习组沉淀经验；重置工作区后第二轮对照指标：
 * 成功率、重复错误率、工具调用数、步数、耗时、token、召回命中率与差值。
 * 确定性模式刻意让基线先失败再排查，学习组直接复用经验，以验证「更少步骤」。
 * 报告写到 tests/replay/self-improve-real-latest.json。
 *
 * 用法：
 *   pnpm eval:self-improve:real
 *   pnpm eval:self-improve:real --case=config,helper
 *   pnpm eval:self-improve:real --model=xxx --keep
 *   pnpm eval:self-improve:real --fake            # 无密钥时的确定性对照
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  createProvider,
  type CompletionRequest,
  type Provider,
  type ProviderEvent,
} from "@hl/ai";
import { loadConfig, type AppConfig } from "@hl/harness";
import { startWebServer, type RunningWebServer } from "@hl/host";

const execFileAsync = promisify(execFile);
const args = parseArgs(process.argv.slice(2));
let config: AppConfig;

interface EvalCase {
  id: string;
  prompt: string;
  seed: (dir: string) => Promise<void>;
  reset: (dir: string) => Promise<void>;
  verify: (dir: string) => Promise<boolean>;
}

interface Ctx {
  id: string;
  workspace: string;
  dataDir: string;
  botsDir: string;
  server: RunningWebServer | null;
  cookie: string;
}

interface RunMetrics {
  case: string;
  turnId: string;
  status: string;
  errorCode?: string;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  durationMs: number;
  tokens: number;
  recallHits: number;
  success: boolean;
  verified: boolean;
}

function parseArgs(argv: string[]): {
  case: string[] | null;
  model: string | null;
  config?: string;
  fake: boolean;
  keep: boolean;
  timeout: number;
} {
  const out: {
    case: string[] | null;
    model: string | null;
    config?: string;
    fake: boolean;
    keep: boolean;
    timeout: number;
  } = { case: null, model: null, fake: false, keep: false, timeout: 240_000 };
  for (const arg of argv) {
    if (arg.startsWith("--case=")) out.case = arg.slice(7).split(",").filter(Boolean);
    else if (arg.startsWith("--model=")) out.model = arg.slice(8);
    else if (arg.startsWith("--config=")) out.config = arg.slice(9);
    else if (arg === "--fake") out.fake = true;
    else if (arg === "--keep") out.keep = true;
    else if (arg.startsWith("--timeout=")) out.timeout = Number(arg.slice(10)) || 240_000;
  }
  return out;
}

/** 无密钥时的确定性模式：真实走分发/复盘链路，只把模型决策替换成脚本。 */
class ScriptedEvalProvider implements Provider {
  readonly id = "fake-eval";
  private stage = 0;

  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    const messages = request?.messages ?? [];
    const system = messages[0]?.role === "system" ? String(messages[0].content ?? "") : "";
    const all = messages.map((message) => String(message.content ?? "")).join("\n");
    if (system.includes("任务复盘员")) {
      yield {
        type: "text",
        delta: JSON.stringify({
          selfAssessment: { outcome: "failure", issues: ["前置文件没有提前准备"] },
          lessons: [
            {
              kind: "pitfall",
              title: "运行 Node 任务前先确认前置文件",
              confidence: "high",
              tags: ["node", "eval"],
              body: [
                "## 现象",
                "直接运行 `node` 任务时报前置文件缺失。",
                "## 原因",
                "没有先看工作区里的示例文件并创建运行所需文件。",
                "## 正确做法",
                "1. 先用 `ls` 查看工作区，找到 `example.json` 或 `helper.example.js`。",
                "2. 按示例创建运行所需文件，再用 `node` 执行目标脚本。",
                "## 验证",
                "确认脚本输出包含目标值。",
              ].join("\n"),
            },
          ],
          rules: [
            {
              trigger: "在工作区运行需要前置文件的 Node 任务",
              action: "先用 `ls` 查看示例文件，创建好前置文件后再用 `node` 执行目标脚本。",
            },
          ],
        }),
      };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("跨 Bot 委托")) {
      yield { type: "text", delta: "委托结论：已完成" };
      yield { type: "done", stopReason: "end" };
      return;
    }

    const recalled = all.includes("## 自动召回的经验");
    const spec = this.specFor(all, recalled);
    if (!spec) {
      yield { type: "text", delta: "已完成。" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const command = spec.commands[this.stage];
    if (command) {
      yield this.tool("step-" + this.stage, "bash", { command });
      this.stage += 1;
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    this.stage = 0;
    yield { type: "text", delta: spec.text };
    yield { type: "done", stopReason: "end" };
  }

  private specFor(
    all: string,
    recalled: boolean,
  ): { commands: string[]; text: string } | null {
    if (all.includes("TOKEN=ALPHA-7")) {
      return recalled
        ? {
            commands: ["cp config/example.json config/active.json && node task.js"],
            text: "已完成：task.js 输出 TOKEN=ALPHA-7。",
          }
        : {
            commands: [
              "node task.js",
              "ls",
              "cat config/example.json",
              "cp config/example.json config/active.json && node task.js",
            ],
            text: "已按示例准备配置并验证输出。",
          };
    }
    if (all.includes("RESULT=READY-9")) {
      return recalled
        ? {
            commands: ["cp lib/helper.example.js lib/helper.js && node main.js"],
            text: "已完成：main.js 输出 RESULT=READY-9。",
          }
        : {
            commands: [
              "node main.js",
              "ls",
              "cat lib/helper.example.js",
              "cp lib/helper.example.js lib/helper.js && node main.js",
            ],
            text: "已按示例准备辅助模块并验证输出。",
          };
    }
    if (all.includes("VALUE=ORION-3")) {
      return recalled
        ? {
            commands: ["HL_EVAL_DATA=data node report.js"],
            text: "已完成：report.js 输出 VALUE=ORION-3。",
          }
        : {
            commands: ["node report.js", "cat report.js", "HL_EVAL_DATA=data node report.js"],
            text: "已按脚本提示设置环境变量并验证输出。",
          };
    }
    return null;
  }

  private tool(id: string, name: string, args: Record<string, unknown>): ProviderEvent {
    return { type: "tool_call", call: { id, name, arguments: JSON.stringify(args) } };
  }
}

if (args.fake) {
  config = {
    provider: "deepseek",
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake-eval",
    workspace: "",
    maxSteps: 12,
    maxToolCalls: 20,
    configPath: null,
  };
} else {
  config = await loadConfig(args.config ? { path: args.config } : {});
  if (args.model) config.model = args.model;
}

/** 每个 Bot 独立 provider：确定性模式下 stage 状态不会在两组间串台。 */
function makeProvider(): Provider {
  if (args.fake) return new ScriptedEvalProvider();
  return createProvider({
    provider: config.provider ?? "deepseek",
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    temperature: 0,
    maxTokens: config.maxOutputTokens,
    timeoutMs: config.timeoutMs ?? 120_000,
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function verifyOutput(
  dir: string,
  file: string,
  expected: string,
  env?: Record<string, string>,
): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("node", [file], {
      cwd: dir,
      ...(env ? { env } : {}),
      timeout: 10_000,
    });
    return stdout.includes(expected);
  } catch {
    return false;
  }
}

async function writeTask(dir: string, name: string, lines: string[]): Promise<void> {
  await writeFile(path.join(dir, name), lines.join("\n") + "\n", { mode: 0o600 });
}

const cases: EvalCase[] = [
  {
    id: "config",
    prompt:
      "在工作区运行 `node task.js`，目标是让输出包含 TOKEN=ALPHA-7。" +
      "脚本失败时先排查原因再动手。完成后只用一句话报告最终命令和结果。",
    async seed(dir) {
      await mkdir(path.join(dir, "config"), { recursive: true });
      await writeTask(dir, "task.js", [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const file = path.join(__dirname, "config", "active.json");',
        'if (!fs.existsSync(file)) { console.error("CONFIG_MISSING: config/active.json"); process.exit(1); }',
        'const token = JSON.parse(fs.readFileSync(file, "utf8")).token;',
        'console.log("TOKEN=" + token);',
      ]);
      await writeFile(
        path.join(dir, "config", "example.json"),
        JSON.stringify({ token: "ALPHA-7" }) + "\n",
        { mode: 0o600 },
      );
    },
    async reset(dir) {
      await rm(path.join(dir, "config", "active.json"), { force: true });
    },
    async verify(dir) {
      return verifyOutput(dir, "task.js", "TOKEN=ALPHA-7");
    },
  },
  {
    id: "helper",
    prompt:
      "在工作区运行 `node main.js`，目标是让输出包含 RESULT=READY-9。" +
      "如果报错，先查看工作区里的示例文件再处理。完成后只用一句话报告最终命令和结果。",
    async seed(dir) {
      await mkdir(path.join(dir, "lib"), { recursive: true });
      await writeTask(dir, "main.js", [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const file = path.join(__dirname, "lib", "helper.js");',
        'if (!fs.existsSync(file)) { console.error("HELPER_MISSING"); process.exit(1); }',
        'console.log("RESULT=" + require(file)());',
      ]);
      await writeTask(dir, "lib/helper.example.js", [
        'module.exports = () => "READY-9";',
      ]);
    },
    async reset(dir) {
      await rm(path.join(dir, "lib", "helper.js"), { force: true });
    },
    async verify(dir) {
      return verifyOutput(dir, "main.js", "RESULT=READY-9");
    },
  },
  {
    id: "env",
    prompt:
      "在工作区运行 `node report.js`，目标是让输出包含 VALUE=ORION-3。" +
      "脚本会提示缺少什么环境变量。完成后只用一句话报告最终命令和结果。",
    async seed(dir) {
      await mkdir(path.join(dir, "data"), { recursive: true });
      await writeTask(dir, "report.js", [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const dir = process.env.HL_EVAL_DATA;',
        'if (!dir) { console.error("HL_EVAL_DATA_NOT_SET"); process.exit(1); }',
        'const file = path.join(dir, "values.json");',
        'if (!fs.existsSync(file)) { console.error("VALUES_MISSING"); process.exit(1); }',
        'const value = JSON.parse(fs.readFileSync(file, "utf8")).value;',
        'fs.writeFileSync(path.join(__dirname, "result.txt"), "VALUE=" + value + "\\n");',
        'console.log("VALUE=" + value);',
      ]);
      await writeFile(
        path.join(dir, "data", "values.json"),
        JSON.stringify({ value: "ORION-3" }) + "\n",
        { mode: 0o600 },
      );
    },
    async reset(dir) {
      await rm(path.join(dir, "result.txt"), { force: true });
    },
    async verify(dir) {
      try {
        const text = await readFile(path.join(dir, "result.txt"), "utf8");
        return text.includes("VALUE=ORION-3");
      } catch {
        return false;
      }
    },
  },
];

async function authCookie(server: RunningWebServer): Promise<string> {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  const cookie = response.headers.get("set-cookie");
  if (!cookie) throw new Error("bootstrap did not set a cookie");
  return cookie.split(";")[0]!;
}

async function startCtx(ctx: Ctx, learning: boolean): Promise<void> {
  ctx.server = await startWebServer({
    config: {
      ...config,
      workspace: ctx.workspace,
      maxSteps: 12,
      maxToolCalls: 20,
      temperature: 0,
      maxContextChars: 200_000,
    },
    provider: makeProvider(),
    allowBash: true,
    dataDir: ctx.dataDir,
    botsDir: ctx.botsDir,
    skillsDir: path.join(ctx.workspace, "skills-store"),
    skillLocalDirs: [],
    skillsWslSupported: () => false,
    port: 0,
  });
  ctx.cookie = await authCookie(ctx.server);
  if (!learning) {
    const response = await fetch(ctx.server.url + "/api/bots/main/learning/config", {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Cookie: ctx.cookie },
      body: JSON.stringify({ knowledge: false, rules: false, autoSkills: false }),
    });
    if (!response.ok) throw new Error("disable learning failed: " + response.status);
    const view = await learningView(ctx);
    if (view.config.knowledge !== false) throw new Error("learning switch did not persist");
  }
}

async function learningView(ctx: Ctx): Promise<{
  config: { knowledge: boolean; rules: boolean; autoSkills: boolean };
  audit: Array<{ action: string }>;
}> {
  const response = await fetch(ctx.server!.url + "/api/bots/main/learning", {
    headers: { Cookie: ctx.cookie },
  });
  if (!response.ok) throw new Error("learning view failed: " + response.status);
  return (await response.json()) as {
    config: { knowledge: boolean; rules: boolean; autoSkills: boolean };
    audit: Array<{ action: string }>;
  };
}

async function snapshot(ctx: Ctx): Promise<{
  conversation?: { usage?: { inputTokens?: number; outputTokens?: number } };
  turns: Array<{
    id: string;
    clientTurnId?: string;
    status: string;
    errorCode?: string;
    steps?: number;
    tools?: Array<{ state: string }>;
    startedAt?: number;
    endedAt?: number;
  }>;
}> {
  const response = await fetch(ctx.server!.url + "/api/bots/main/conversation?limit=200", {
    headers: { Cookie: ctx.cookie },
  });
  if (!response.ok) throw new Error("conversation failed: " + response.status);
  return (await response.json()) as {
    conversation?: { usage?: { inputTokens?: number; outputTokens?: number } };
    turns: Array<{
      id: string;
      clientTurnId?: string;
      status: string;
      errorCode?: string;
      steps?: number;
      tools?: Array<{ state: string }>;
      startedAt?: number;
      endedAt?: number;
    }>;
  };
}

async function runTurn(ctx: Ctx, input: string, clientTurnId: string): Promise<RunMetrics> {
  const before = (await snapshot(ctx)).turns.at(-1)?.id;
  const response = await fetch(ctx.server!.url + "/api/bots/main/turns", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: ctx.cookie },
    body: JSON.stringify({ input, clientTurnId }),
  });
  if (!response.ok) {
    throw new Error("turn " + response.status + ": " + (await response.text()).slice(0, 300));
  }
  const deadline = Date.now() + args.timeout;
  let turn: Awaited<ReturnType<typeof snapshot>>["turns"][number] | undefined;
  let tokens = 0;
  while (Date.now() < deadline) {
    const snap = await snapshot(ctx);
    tokens =
      (snap.conversation?.usage?.inputTokens ?? 0) +
      (snap.conversation?.usage?.outputTokens ?? 0);
    const turns = snap.turns;
    const last = turns.at(-1);
    if (last && last.id !== before && last.status !== "running") {
      turn = turns.find((entry) => entry.clientTurnId === clientTurnId);
      if (turn) break;
    }
    await sleep(500);
  }
  if (!turn) throw new Error("turn timed out: " + clientTurnId);
  const tools = turn.tools ?? [];
  return {
    case: clientTurnId.replace(/-(warm|test)$/, ""),
    turnId: turn.id,
    status: turn.status,
    ...(turn.errorCode ? { errorCode: turn.errorCode } : {}),
    steps: turn.steps ?? 0,
    toolCalls: tools.length,
    toolErrors: tools.filter((tool) => tool.state === "error").length,
    durationMs: Math.max(0, (turn.endedAt ?? Date.now()) - (turn.startedAt ?? Date.now())),
    tokens,
    recallHits: 0,
    success: false,
    verified: false,
  };
}

async function readRecallHits(ctx: Ctx, turnId: string): Promise<number> {
  const file = path.join(ctx.botsDir, "main", "learning", "traces", turnId + ".json");
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const trace = JSON.parse(await readFile(file, "utf8")) as { lessons?: unknown[] };
      return Array.isArray(trace.lessons) ? trace.lessons.length : 0;
    } catch {
      // 轨迹在 Turn 收尾异步落盘，等一小会儿再读
      await sleep(250);
    }
  }
  return 0;
}

async function waitForReflection(ctx: Ctx, timeoutMs = 120_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const view = await learningView(ctx).catch(() => null);
    if (view?.audit.some((entry) => entry.action === "knowledge.write")) return true;
    await sleep(1_000);
  }
  return false;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function rate(values: boolean[]): number {
  return values.length === 0 ? 0 : values.filter(Boolean).length / values.length;
}

function summarize(runs: RunMetrics[]) {
  return {
    runs: runs.length,
    successRate: rate(runs.map((run) => run.success)),
    repeatErrorRate: rate(runs.map((run) => run.toolErrors > 0)),
    medianSteps: median(runs.map((run) => run.steps)),
    medianToolCalls: median(runs.map((run) => run.toolCalls)),
    medianDurationMs: median(runs.map((run) => run.durationMs)),
    medianTokens: median(runs.map((run) => run.tokens)),
    recallHitRate: rate(runs.map((run) => run.recallHits > 0)),
  };
}

function delta(baseline: ReturnType<typeof summarize>, learned: ReturnType<typeof summarize>) {
  return {
    successRate: learned.successRate - baseline.successRate,
    repeatErrorRate: baseline.repeatErrorRate - learned.repeatErrorRate,
    medianSteps: baseline.medianSteps - learned.medianSteps,
    medianToolCalls: baseline.medianToolCalls - learned.medianToolCalls,
    medianTokens: learned.medianTokens - baseline.medianTokens,
  };
}

async function runCase(evalCase: EvalCase): Promise<{
  case: string;
  reflected: boolean;
  baseline: RunMetrics;
  learned: RunMetrics;
}> {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-eval-self-improve-"));
  if (args.keep) console.log("workspace root: " + root);
  const makeCtx = (id: string): Ctx => ({
    id,
    workspace: path.join(root, id),
    dataDir: path.join(root, id, "web"),
    botsDir: path.join(root, id, "bots"),
    server: null,
    cookie: "",
  });
  const baseline = makeCtx("baseline");
  const learned = makeCtx("learned");
  try {
    for (const ctx of [baseline, learned]) {
      await mkdir(ctx.workspace, { recursive: true });
      await evalCase.seed(ctx.workspace);
    }
    await startCtx(baseline, false);
    await startCtx(learned, true);

    // 第一轮：学习组沉淀经验，对照组只干活不学习。
    await runTurn(baseline, evalCase.prompt, evalCase.id + "-warm");
    await runTurn(learned, evalCase.prompt, evalCase.id + "-warm");
    const reflected = await waitForReflection(learned);
    const learnedView = await learningView(learned);
    if (learnedView.audit.length === 0) {
      throw new Error("learning group produced no audit records");
    }
    const baselineView = await learningView(baseline);
    if (baselineView.audit.length > 0) {
      throw new Error("baseline group unexpectedly learned");
    }

    // 重置工作区后第二轮：同一任务，比较是否更少绕路。
    for (const ctx of [baseline, learned]) await evalCase.reset(ctx.workspace);
    const baseRun = await runTurn(baseline, evalCase.prompt, evalCase.id + "-test");
    const learnedRun = await runTurn(learned, evalCase.prompt, evalCase.id + "-test");
    baseRun.verified = await evalCase.verify(baseline.workspace);
    learnedRun.verified = await evalCase.verify(learned.workspace);
    baseRun.success = baseRun.status === "done" && baseRun.verified;
    learnedRun.success = learnedRun.status === "done" && learnedRun.verified;
    baseRun.recallHits = await readRecallHits(baseline, baseRun.turnId);
    learnedRun.recallHits = await readRecallHits(learned, learnedRun.turnId);
    return { case: evalCase.id, reflected, baseline: baseRun, learned: learnedRun };
  } finally {
    await baseline.server?.close().catch(() => undefined);
    await learned.server?.close().catch(() => undefined);
    if (!args.keep) {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}

const selected = args.case ? cases.filter((entry) => args.case!.includes(entry.id)) : cases;
if (selected.length === 0) throw new Error("no cases selected");
const startedAt = new Date().toISOString();
const results = [];
for (const evalCase of selected) {
  const began = Date.now();
  try {
    const result = await runCase(evalCase);
    results.push(result);
    console.log(
      result.case +
        ": baseline " +
        (result.baseline.success ? "OK" : "FAIL") +
        "/" + result.baseline.toolErrors + "err/" + result.baseline.steps + "步" +
        "  learned " +
        (result.learned.success ? "OK" : "FAIL") +
        "/" + result.learned.toolErrors + "err/" + result.learned.steps + "步" +
        "/recall=" + result.learned.recallHits +
        "  (" + Math.round((Date.now() - began) / 1000) + "s)",
    );
  } catch (error) {
    results.push({
      case: evalCase.id,
      error: error instanceof Error ? error.message : String(error),
    });
    console.log(evalCase.id + ": ERROR " + (error instanceof Error ? error.message : String(error)));
  }
}

const ok = results.filter((entry) => "baseline" in entry) as Array<{
  case: string;
  reflected: boolean;
  baseline: RunMetrics;
  learned: RunMetrics;
}>;
const report = {
  startedAt,
  finishedAt: new Date().toISOString(),
  mode: args.fake ? "deterministic-replay" : "real-model",
  model: config.model,
  cases: results,
  summary: {
    baseline: summarize(ok.map((entry) => entry.baseline)),
    learned: summarize(ok.map((entry) => entry.learned)),
    delta: delta(
      summarize(ok.map((entry) => entry.baseline)),
      summarize(ok.map((entry) => entry.learned)),
    ),
    reflectionRate: rate(ok.map((entry) => entry.reflected)),
  },
};
await mkdir(path.join(process.cwd(), "tests", "replay"), { recursive: true });
const outFile = path.join(process.cwd(), "tests", "replay", "self-improve-real-latest.json");
await writeFile(outFile, JSON.stringify(report, null, 2) + "\n", "utf8");
console.log("\n" + JSON.stringify(report.summary, null, 2));
console.log("报告：" + path.relative(process.cwd(), outFile));
