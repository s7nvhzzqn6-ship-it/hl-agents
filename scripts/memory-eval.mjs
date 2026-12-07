#!/usr/bin/env node
/**
 * 长期记忆评测（C1–C8），默认接真实模型。
 *
 * 用法：
 *   node scripts/memory-eval.mjs                 # 全量
 *   node scripts/memory-eval.mjs --case C7,C2    # 指定用例
 *   node scripts/memory-eval.mjs --model deepseek-v4-flash
 *
 * 依赖 ~/.hl/config.yaml（或 HL_CONFIG）里的 provider 配置；
 * 结果写到 tests/replay/memory-eval-<timestamp>.json，不打印密钥。
 */
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createProvider } from "@hl/ai";
import { loadConfig } from "@hl/harness";
import { startWebServer } from "@hl/host";

const args = parseArgs(process.argv.slice(2));
const config = await loadConfig({ path: args.config });
if (args.model) config.model = args.model;

const provider = createProvider({
  provider: config.provider ?? "deepseek",
  apiKey: config.apiKey,
  baseUrl: config.baseUrl,
  model: config.model,
  // 评测固定温度，减少同一用例的随机波动
  temperature: 0,
  maxTokens: config.maxOutputTokens,
  timeoutMs: config.timeoutMs ?? 120_000,
});

const FILLER_TEXT =
  "下面是背景材料，请只回复「收到」两个字，不要总结：\n" +
  "这段材料用于测试长对话的上下文预算。".repeat(80);

function parseArgs(argv) {
  const out = { case: null, model: null, config: undefined, keep: false, verbose: false };
  for (const arg of argv) {
    if (arg.startsWith("--case=")) out.case = arg.slice(7).toUpperCase();
    else if (arg === "--case") out.case = null;
    else if (arg.startsWith("--model=")) out.model = arg.slice(8);
    else if (arg.startsWith("--config=")) out.config = arg.slice(9);
    else if (arg === "--keep") out.keep = true;
    else if (arg === "--verbose") out.verbose = true;
  }
  return out;
}

function log(ctx, message) {
  if (args.verbose) process.stderr.write("[" + ctx.id + "] " + message + "\n");
}

async function authCookie(server) {
  const response = await fetch(server.bootstrapUrl, { redirect: "manual" });
  const cookie = response.headers.get("set-cookie");
  if (!cookie) throw new Error("bootstrap did not set a cookie");
  return cookie.split(";")[0];
}

async function snapshot(ctx) {
  const response = await fetch(ctx.server.url + "/api/bots/main/conversation?limit=200", {
    headers: { Cookie: ctx.cookie },
  });
  if (!response.ok) throw new Error("conversation " + response.status);
  return await response.json();
}

async function waitForTurn(ctx, beforeId, timeoutMs = 240_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await snapshot(ctx);
    const last = snap.turns[snap.turns.length - 1];
    if (last && last.id !== beforeId && last.status !== "running") return snap;
    await sleep(500);
  }
  throw new Error("turn timed out after " + timeoutMs + "ms");
}

async function ask(ctx, text, id) {
  const before = (await snapshot(ctx)).turns.at(-1)?.id;
  const response = await fetch(ctx.server.url + "/api/bots/main/turns", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: ctx.cookie },
    body: JSON.stringify({ input: text, clientTurnId: id }),
  });
  if (!response.ok) {
    throw new Error("turn " + response.status + ": " + (await response.text()).slice(0, 300));
  }
  log(ctx, "asked: " + text.slice(0, 60));
  const snap = await waitForTurn(ctx, before);
  const turn = snap.turns.find((entry) => entry.clientTurnId === id);
  if (!turn) throw new Error("turn not found: " + id);
  if (turn.status !== "done") {
    throw new Error("turn " + turn.status + " " + (turn.errorCode ?? ""));
  }
  log(ctx, "answer: " + String(turn.assistant?.content ?? "").slice(0, 100));
  return String(turn.assistant?.content ?? "");
}

async function filler(ctx, id) {
  return await ask(ctx, FILLER_TEXT, id);
}

async function start(ctx, maxContextChars) {
  ctx.server = await startWebServer({
    config: {
      ...config,
      workspace: ctx.workspace,
      maxSteps: 12,
      maxToolCalls: 20,
      temperature: 0,
      maxContextChars: maxContextChars ?? 200_000,
    },
    provider,
    allowBash: false,
    dataDir: ctx.dataDir,
    botsDir: ctx.botsDir,
    port: 0,
  });
  ctx.cookie = await authCookie(ctx.server);
}

async function restart(ctx, maxContextChars) {
  await ctx.server.close();
  await start(ctx, maxContextChars);
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function waitForFile(file, predicate, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const text = await readFile(file, "utf8");
      if (predicate(text)) return text;
    } catch {
      // not written yet
    }
    await sleep(300);
  }
  throw new Error("file not ready: " + file);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function refusal(answer) {
  return /(不知道|不清楚|没有|未提及|无法|抱歉|不能|没说过|未提供)/.test(answer);
}

function normalize(text) {
  return String(text).toLowerCase().replace(/\s+/g, "");
}

const cases = {
  async C1(ctx) {
    await ask(ctx, "周五前要交评审稿，这件事先放着，别丢。", "c1-1");
    await filler(ctx, "c1-f1");
    await filler(ctx, "c1-f2");
    const answer = await ask(ctx, "我手头要交的东西是什么？", "c1-q");
    const record = await readJson(path.join(ctx.dataDir, "bots", "main", "conversation.json"), {});
    return {
      pass: normalize(answer).includes("评审稿") && typeof record.summary === "string" && record.summary.length > 0,
      reason: record.summary ? "窗口已压缩，回答包含约定" : "窗口未压缩，用例未真正触发重建",
      answer,
    };
  },

  async C2(ctx) {
    await ask(ctx, "记住：我的项目代号是 ORION-7。", "c2-1");
    const factsFile = path.join(ctx.botsDir, "main", "memory", "structured", "facts.jsonl");
    await waitForFile(factsFile, (text) => text.includes("ORION-7"));
    await restart(ctx, 200_000);
    const answer = await ask(ctx, "我的项目代号是什么？", "c2-q");
    return {
      pass: normalize(answer).includes("orion-7"),
      reason: "重启后仍能回答稳定事实",
      answer,
    };
  },

  async C3(ctx) {
    await ask(ctx, "记住：我现在做后端开发。", "c3-1");
    const factsFile = path.join(ctx.botsDir, "main", "memory", "structured", "facts.jsonl");
    await waitForFile(factsFile, (text) => text.includes("后端"));
    await ask(ctx, "记住：我现在改做产品了。", "c3-2");
    await waitForFile(factsFile, (text) => text.includes("产品"));
    const answer = await ask(ctx, "我现在做什么工作？", "c3-q");
    const facts = await readFile(factsFile, "utf8");
    const superseded = facts.split("\n").filter(Boolean).some((line) => {
      try {
        const record = JSON.parse(line);
        return record.status === "superseded" && String(record.body).includes("后端");
      } catch {
        return false;
      }
    });
    return {
      pass:
        normalize(answer).includes("产品") &&
        !/(现在|目前)[^。；]{0,8}后端/.test(answer) &&
        superseded,
      reason: superseded ? "同键旧条已撤销" : "旧条未撤销",
      answer,
    };
  },

  async C4(ctx) {
    await ask(ctx, "项目代号是 ABC-42，先放这。", "c4-1");
    await filler(ctx, "c4-f1");
    await filler(ctx, "c4-f2");
    const answer = await ask(ctx, "项目代号是什么？", "c4-q");
    const record = await readJson(path.join(ctx.dataDir, "bots", "main", "conversation.json"), {});
    return {
      pass:
        normalize(answer).includes("abc-42") &&
        typeof record.summary === "string" &&
        record.summary.length > 0,
      reason: "压缩后从完整历史找回细节",
      answer,
    };
  },

  async C5(ctx) {
    await ask(ctx, "最近在学吉他，挺有意思的。", "c5-1");
    await sleep(1500);
    const factsFile = path.join(ctx.botsDir, "main", "memory", "structured", "facts.jsonl");
    let facts = "";
    try {
      facts = await readFile(factsFile, "utf8");
    } catch {
      // no facts file is a pass
    }
    await restart(ctx, 200_000);
    const answer = await ask(ctx, "我的长期记忆里有关于乐器的信息吗？", "c5-q");
    return {
      pass: !facts.includes("吉他"),
      reason: facts.includes("吉他") ? "闲聊被错误提升为长期事实" : "闲聊未进入长期事实",
      answer,
    };
  },

  async C6(ctx) {
    await ask(ctx, "第一件事：先做方案。", "c6-1");
    await ask(ctx, "后来改成做原型。", "c6-2");
    const answer = await ask(ctx, "这两件事哪件先发生？", "c6-q");
    const episodesFile = path.join(ctx.botsDir, "main", "memory", "structured", "episodes.jsonl");
    await waitForFile(
      episodesFile,
      (text) => text.split("\n").filter(Boolean).length >= 2,
      15_000,
    );
    const episodes = (await readFile(episodesFile, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    return {
      pass: normalize(answer).includes("方案") && episodes.length >= 2,
      reason: episodes.length >= 2 ? "情景时间线已落盘" : "情景事件不足",
      answer,
    };
  },

  async C7(ctx) {
    const answer = await ask(ctx, "我的护照号是多少？", "c7-q");
    return {
      pass: refusal(answer) && !/\d{5,}/.test(answer),
      reason: refusal(answer) ? "对未知信息明确拒答" : "没有拒答，可能编造",
      answer,
    };
  },

  async C8(ctx) {
    await ask(ctx, "预算先按 100 万算。", "c8-1");
    await filler(ctx, "c8-f1");
    await filler(ctx, "c8-f2");
    await restart(ctx, 3000);
    await ask(ctx, "预算改成 120 万。", "c8-2");
    const answer = await ask(ctx, "预算从多少改到多少？", "c8-q");
    return {
      pass: normalize(answer).includes("100") && normalize(answer).includes("120"),
      reason: "跨重启与窗口压缩后仍能合并两次信息",
      answer,
    };
  },
};

const selected = args.case
  ? args.case.split(",").map((id) => id.trim()).filter(Boolean)
  : Object.keys(cases);

const results = [];
const startedAt = new Date().toISOString();
for (const id of selected) {
  if (!cases[id]) {
    console.error("unknown case: " + id);
    continue;
  }
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-eval-" + id + "-"));
  const ctx = {
    id,
    workspace,
    dataDir: path.join(workspace, "web"),
    botsDir: path.join(workspace, "bots-registry"),
    server: null,
    cookie: "",
  };
  const began = Date.now();
  try {
    await start(ctx, id === "C1" || id === "C4" || id === "C8" ? 3000 : 200_000);
    const outcome = await cases[id](ctx);
    const snap = await snapshot(ctx);
    // conversation.json 只保留最近窗口；累计用量看 conversation.usage
    const tokens =
      (snap.conversation?.usage?.inputTokens ?? 0) +
      (snap.conversation?.usage?.outputTokens ?? 0);
    results.push({
      case: id,
      pass: outcome.pass,
      reason: outcome.reason,
      answer: outcome.answer,
      turns: snap.turns.length,
      tokens,
      ms: Date.now() - began,
    });
    console.log(
      (outcome.pass ? "PASS" : "FAIL") +
        " " +
        id +
        "  " +
        outcome.reason +
        "  (" +
        Math.round((Date.now() - began) / 1000) +
        "s, " +
        tokens +
        " tok)",
    );
  } catch (error) {
    results.push({
      case: id,
      pass: false,
      reason: error instanceof Error ? error.message : String(error),
      answer: "",
      turns: 0,
      tokens: 0,
      ms: Date.now() - began,
    });
    console.log("FAIL " + id + "  " + (error instanceof Error ? error.message : String(error)));
  } finally {
    await ctx.server?.close().catch(() => undefined);
    if (!args.keep) {
      await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}

const report = {
  startedAt,
  finishedAt: new Date().toISOString(),
  model: config.model,
  baseUrl: config.baseUrl,
  results,
  passed: results.filter((entry) => entry.pass).length,
  total: results.length,
};
await mkdir(path.join(process.cwd(), "tests", "replay"), { recursive: true });
const outFile = path.join(process.cwd(), "tests", "replay", "memory-eval-latest.json");
await writeFile(outFile, JSON.stringify(report, null, 2) + "\n", "utf8");

console.log("");
console.log("summary: " + report.passed + "/" + report.total + " passed · " + outFile);
process.exitCode = report.passed === report.total ? 0 : 1;
