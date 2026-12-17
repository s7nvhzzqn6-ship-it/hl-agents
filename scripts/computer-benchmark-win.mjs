#!/usr/bin/env node
/**
 * Windows 本机电脑操作能力测评（computer-use benchmark for Windows）
 * 每个任务：给 bot 发一条真实对话，等 turn 结束，用系统状态（文件/进程/回答）自动判分。
 * 用法:
 *   node scripts/computer-benchmark-win.mjs list
 *   node scripts/computer-benchmark-win.mjs run <taskId>
 *   node scripts/computer-benchmark-win.mjs run-all
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BASE = process.env.HL_BASE || "http://127.0.0.1:8787";
const BOT = process.env.HL_BENCH_BOT || "main";
const OUT = process.env.HL_BENCH_OUT || path.join(os.tmpdir(), "hl-win-cu-bench-results.json");
const TURN_DEADLINE_MS = Number(process.env.HL_BENCH_TIMEOUT_MS || 180_000);
const HL_HOME = process.env.HL_HOME || path.join(os.homedir(), ".hl");
const admin = fs.readFileSync(path.join(HL_HOME, "web", "admin-token"), "utf8").trim();
const cookieVal = crypto.createHmac("sha256", admin).update("hl-web").digest("hex");
const HEADERS = {
  "Content-Type": "application/json",
  Cookie: "hl_web=" + cookieVal,
  Origin: BASE,
};

const TEST_DIR = path.join(os.tmpdir(), "hl-win-cu-test");
const NOTEPAD_FILE = path.join(TEST_DIR, "notepad.txt");
const NEW_FOLDER = path.join(TEST_DIR, "win-cu-folder-2026");

/** frames 视觉模式下只暴露 computer_batch，操作必须按行命令书写 */
const CMD_HINT =
  "本次只提供 computer_batch 工具（流式动作模式下其他 computer_* 工具不提供）：把多步操作写成行命令数组一次提交（每批最多 12 条命令，超了拆成两批），例如 " +
  '["press win+r","wait 800","type calc","press enter","wait 1500","screenshot"]。' +
  "可用命令：click x y / double_click x y / type 文本 / press ctrl+c / scroll x y down 3 / screenshot / snapshot / windows / cursor / activate <hwnd> / close_window <hwnd> / move_window <hwnd> x y w h / wait 1000 / done。" +
  "若截图结果提示 scale≠1，点击坐标必须按结果里给出的倍数从图片像素换算到点击坐标空间；结果会带前台应用名，先确认前台窗口对不对。" +
  "任务完成后在最后一批里加上 stop 关闭接管提示条。" +
  "禁止使用 bash/read/write/edit 等非电脑操作工具。";

function resetDir() {
  fs.rmSync(NOTEPAD_FILE, { force: true });
  fs.rmSync(NEW_FOLDER, { recursive: true, force: true });
  // 清掉上一次测试残留的急停标记，避免下一轮任务被 COMPUTER_STOPPED 挡住
  fs.rmSync(path.join(os.tmpdir(), "hl-computer", "stop.flag"), { force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
}

function powershell(command) {
  try {
    return execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      { encoding: "utf8", timeout: 8000, windowsHide: true },
    ).trim();
  } catch (error) {
    return String(error.stdout || error.message || "").trim();
  }
}

function readTextFile(file) {
  const buf = fs.readFileSync(file);
  const utf8 = buf.toString("utf8");
  if (utf8.includes("HL") || utf8.includes("HL ")) return utf8;
  return buf.toString("utf16le");
}

const TASKS = [
  {
    id: "calc-mouse",
    dim: "鼠标点击 / 打开应用 / 算术",
    prompt:
      CMD_HINT +
      ` 任务：用 Win+R 输入 calc 回车启动「计算器」；等窗口出现后，用 computer_batch 的 click 点击计算器按钮计算 128 × 32 + 7，并告诉我计算结果。` +
      `必须真的打开计算器并点击按钮，不要只回答文字。每次点击前先看最近一张 screenshot，按结果提示换算坐标。`,
    verify: (result) => ({ ok: /4[,，]?103/.test(result.answer), detail: "回答应包含计算结果 4103（可带千分位）" }),
    required: [/computer_batch/],
    forbidden: ["bash", "write", "edit", "code_task", "bot_delegate"],
  },
  {
    id: "notepad-type-save",
    dim: "键盘输入中文 / Ctrl+S 保存文件",
    prompt:
      CMD_HINT +
      ` 任务：用 Win+R 输入 notepad 回车打开「记事本」，用 type 输入这段文字：HL 测试 2026 Windows 电脑操作。` +
      `然后 press ctrl+s，等保存对话框出现后 type 完整路径 ${NOTEPAD_FILE} 再 press enter 保存；确认保存后用 press alt+f4 关闭记事本。完成后告诉我结果。`,
    verify: (result) => {
      const exists = fs.existsSync(NOTEPAD_FILE);
      if (!exists) return { ok: false, detail: "文件未生成：" + NOTEPAD_FILE };
      const text = readTextFile(NOTEPAD_FILE);
      const ok = text.includes("HL 测试 2026") && text.includes("Windows 电脑操作");
      return {
        ok,
        detail: ok ? "文件内容正确" : "文件内容缺少预期文字：" + JSON.stringify(text.slice(0, 120)),
      };
    },
    required: [/computer_batch/],
    forbidden: ["bash", "write", "edit", "code_task", "bot_delegate"],
  },
  {
    id: "explorer-mkdir",
    dim: "快捷键 / 文件资源管理器 / 资源管理器操作",
    prompt:
      CMD_HINT +
      ` 任务：用 press win+e 打开文件资源管理器，等窗口出现后用 press ctrl+l 聚焦地址栏，再 type ${TEST_DIR} 并 press enter 进入该目录；` +
      `然后用 press ctrl+shift+n 新建文件夹，type win-cu-folder-2026 并 press enter。完成后告诉我结果。`,
    verify: () => {
      const ok = fs.existsSync(NEW_FOLDER) && fs.statSync(NEW_FOLDER).isDirectory();
      return { ok, detail: ok ? "文件夹已创建" : "文件夹未创建：" + NEW_FOLDER };
    },
    required: [/computer_batch/],
    forbidden: ["bash", "write", "edit", "code_task", "bot_delegate"],
  },
  {
    id: "window-uia",
    dim: "UIA 控件树 / 窗口列表",
    prompt:
      CMD_HINT +
      ` 任务：用 Win+R 输入 calc 回车打开「计算器」，然后提交 ["windows","snapshot"] 列出可见窗口并读取控件树` +
      `（若前台不是计算器，先用 activate <hwnd> 切到计算器再 snapshot），告诉我计算器窗口标题（hwnd）以及控件树里按钮「7」对应的 id（id= 开头的字符串）。完成后关闭计算器。`,
    verify: (result) => {
      const used = result.tools.includes("computer_batch");
      const hasTitle = /(计算器|Calculator)/i.test(result.answer);
      const hasId = /num7Button|n=七/.test(result.answer);
      return {
        ok: used && hasTitle && hasId,
        detail: "需要用 windows+snapshot 行命令，且回答包含计算器标题与按钮 7 的控件 id（含 num7Button 或 n=七）",
      };
    },
    required: [/computer_batch/],
    forbidden: ["bash", "write", "edit", "code_task", "bot_delegate"],
  },
  {
    id: "window-close",
    dim: "窗口管理 / 关闭窗口",
    prompt:
      CMD_HINT +
      ` 任务：用 Win+R 输入 notepad 回车打开「记事本」，等窗口出现后先提交 ["windows"] 找到记事本窗口的 hwnd，` +
      `再提交 ["close_window <hwnd>","wait 800","windows"] 关闭它并确认窗口列表里没有记事本。完成后告诉我已关闭。`,
    verify: (result) => {
      const used = result.tools.includes("computer_batch");
      const left = powershell(
        "Get-Process | Where-Object { $_.MainWindowTitle -match '记事本|Notepad' } | Select-Object -First 1 -ExpandProperty MainWindowTitle",
      );
      const ok = used && !left;
      return {
        ok,
        detail: used ? (left ? "仍存在记事本窗口：" + left : "记事本窗口已关闭") : "未调用 computer_batch",
      };
    },
    required: [/computer_batch/],
    forbidden: ["bash", "write", "edit", "code_task", "bot_delegate"],
  },
  {
    id: "screenshot-cursor",
    dim: "截图 / 光标读取",
    prompt:
      CMD_HINT +
      ` 任务：提交 ["screenshot","cursor"] 截取当前屏幕并读取当前鼠标坐标；告诉我截图的宽高分辨率（结果里的坐标空间）以及当前前台窗口标题，再告诉我当前鼠标坐标。`,
    verify: (result) => {
      const used = result.tools.includes("computer_batch");
      const hasRes = /\d{3,4}\s*[×xX*]\s*\d{3,4}/.test(result.answer);
      const hasCursor = /\[\s*\d+\s*[,，]\s*\d+\s*\]/.test(result.answer);
      return {
        ok: used && hasRes && hasCursor,
        detail: "需提交 screenshot+cursor，回答包含宽高分辨率与鼠标坐标 [x, y]",
      };
    },
    required: [/computer_batch/],
    forbidden: ["bash", "write", "edit", "code_task", "bot_delegate"],
  },
];

async function api(urlPath, opts = {}) {
  const r = await fetch(BASE + urlPath, { headers: HEADERS, ...opts });
  const text = await r.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: r.status, body };
}

async function runTask(task) {
  resetDir();
  const t0 = Date.now();
  const { status, body } = await api(`/api/bots/${BOT}/turns`, {
    method: "POST",
    body: JSON.stringify({ input: task.prompt, clientTurnId: "winbench-" + task.id + "-" + Date.now() }),
  });
  if (status !== 202) return { id: task.id, dim: task.dim, error: "turn start failed " + status, body };
  const turnId = body.turnId;
  let end = null;
  const deadline = Date.now() + TURN_DEADLINE_MS;
  while (Date.now() < deadline) {
    const c = await api(`/api/bots/${BOT}/conversation`);
    const cur = (c.body.turns || []).find((x) => x.id === turnId);
    if (cur && cur.status !== "running" && cur.status !== "queued") {
      end = cur;
      break;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  const elapsed = Date.now() - t0;
  if (!end) return { id: task.id, dim: task.dim, elapsed, timeout: true };
  const answer = String(end.assistant?.content || "");
  const tools = (end.tools || []).map((x) => x.name);
  const result = {
    id: task.id,
    dim: task.dim,
    status: end.status,
    errorCode: end.errorCode,
    elapsed,
    tools,
    answer: answer.slice(0, 600),
  };
  if (end.status !== "done") {
    result.verified = false;
    result.verifyDetail = "turn status=" + end.status + (end.errorCode ? " " + end.errorCode : "");
    return result;
  }
  const usedForbidden = [...new Set(tools)].filter((name) => task.forbidden.includes(name));
  if (usedForbidden.length > 0) {
    result.verified = false;
    result.verifyDetail = "使用了被禁止的工具：" + usedForbidden.join(",");
    return result;
  }
  for (const re of task.required || []) {
    if (!tools.some((name) => re.test(name))) {
      result.verified = false;
      result.verifyDetail = "缺少必需工具调用：" + String(re);
      return result;
    }
  }
  const check = task.verify(result);
  result.verified = check.ok;
  result.verifyDetail = check.detail;
  return result;
}

const cmd = process.argv[2] || "list";
if (cmd === "list") {
  for (const t of TASKS) console.log(t.id.padEnd(22), t.dim);
} else {
  const targets = cmd === "run-all" ? TASKS : TASKS.filter((t) => t.id === process.argv[3]);
  if (targets.length === 0) {
    console.log("unknown task:", process.argv[3]);
    process.exit(1);
  }
  const results = [];
  for (const t of targets) {
    console.log("RUN", t.id, "-", t.dim);
    const r = await runTask(t);
    console.log(
      "  ",
      JSON.stringify({
        verified: r.verified,
        status: r.status,
        errorCode: r.errorCode,
        elapsed: r.elapsed,
        steps: r.tools ? r.tools.length : 0,
        tools: r.tools ? [...new Set(r.tools)].join(",") : undefined,
        detail: r.verifyDetail || r.error || (r.timeout ? "timeout" : undefined),
      }),
    );
    results.push(r);
    await new Promise((res) => setTimeout(res, 1500));
  }
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log("SAVED", OUT);
}
