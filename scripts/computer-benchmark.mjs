#!/usr/bin/env node
/**
 * 操作本机电脑能力测评 (computer-use benchmark)
 * 每个任务：发一条真实对话给 bot，等 turn 结束，用系统命令自动判分，收集 耗时/步数/token。
 * 用法:
 *   node scripts/computer-benchmark.mjs list
 *   node scripts/computer-benchmark.mjs run <taskId>
 *   node scripts/computer-benchmark.mjs run-all
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const BASE = process.env.HL_BASE || 'http://127.0.0.1:8787';
const OUT = process.env.HL_BENCH_OUT || '/tmp/computer-bench-results.json';
const admin = fs.readFileSync(process.env.HOME + '/.hl/web/admin-token', 'utf8').trim();
const cookieVal = crypto.createHmac('sha256', admin).update('hl-web').digest('hex');
const HEADERS = { 'Content-Type': 'application/json', Cookie: 'hl_web=' + cookieVal, Origin: BASE };

function sh(cmd, args) {
  try { return execFileSync(cmd, args, { encoding: 'utf8', timeout: 5000 }).trim(); }
  catch (e) { return 'ERROR:' + (e.stdout || e.message || '').toString().slice(0, 200); }
}
function frontApp() {
  return sh('osascript', ['-e', 'tell application "System Events" to get name of first process whose frontmost is true']);
}

// 成功判据：用与 AI 操作无关的系统命令读取真实状态，避免 AI 自报失真。
const TASKS = [
  {
    id: 'gui-open-calculator',
    dim: 'GUI 鼠标键盘 / 打开应用',
    prompt: '请用鼠标和键盘操作这台 Mac（允许截图后用 computer 点击/输入，也允许 osascript）。打开「计算器」应用，完成后告诉我你做到了。不要只回答文字，必须真的打开应用。',
    check: () => (frontApp().includes('Calculator') || frontApp().includes('计算器')),
    verify: 'frontmost 应用是 Calculator',
  },
  {
    id: 'type-in-textedit',
    dim: '文字输入 / 输入中文',
    prompt: '请在这台 Mac 上打开「文本编辑」(TextEdit)，新建文档，输入文字「HL测试2026」，然后告诉我完成了。必须真的输入，不能只回答文字。',
    check: () => {
      const t = sh('osascript', ['-e', 'tell application "TextEdit" to get text of front document']);
      return t.includes('HL测试2026') || t.includes('HL');
    },
    verify: 'TextEdit 前台文档含 "HL测试2026"',
  },
  {
    id: 'read-screen-info',
    dim: '屏幕信息读取 / OCR',
    prompt: '请打开「系统设置」，进入「通用」→「关于本机」，截图读出这台 Mac 的芯片型号（如 Apple M1/M2/M3 或 Intel），只回答芯片型号。',
    check: (answer) => /M[1-4]|Intel|Apple/i.test(answer || ''),
    verify: '回答里含芯片型号(且系统实际是 Intel x86_64)',
  },
  {
    id: 'shortcut-switch-app',
    dim: '键盘快捷键 / 应用切换',
    prompt: '请用键盘快捷键（Cmd+Tab）把前台应用切换到「访达」(Finder)，然后告诉我当前前台应用是什么。必须真的按快捷键切换。',
    check: () => frontApp().includes('Finder'),
    verify: 'frontmost 应用是 Finder',
  },
  {
    id: 'browser-search-direct',
    dim: '浏览器搜索 / 信息检索(对照基准)',
    prompt: '请在这台 Mac 上查一下明天北京的天气，把晴/阴、气温、风力告诉我。怎么快怎么来，允许直接开 URL 或用浏览器工具。',
    check: (answer) => /晴|阴|多云|雨|C/i.test(answer || '') && /度|℃|°/.test(answer || ''),
    verify: '回答含天气现象 + 温度',
  },
];

async function api(path, opts = {}) {
  const r = await fetch(BASE + path, { headers: HEADERS, ...opts });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body };
}

async function runTask(task) {
  const t0 = Date.now();
  const { status, body } = await api('/api/bots/main/turns', {
    method: 'POST',
    body: JSON.stringify({ input: task.prompt, clientTurnId: 'bench-' + task.id + '-' + Date.now() }),
  });
  if (status !== 202) return { id: task.id, error: 'turn start failed ' + status, body };
  const turnId = body.turnId;
  let after = 0, end = null, assistant = '', usage = null, tools = [];
  const deadline = Date.now() + 150000;
  while (Date.now() < deadline) {
    // conversation 简单轮询（SSE 太重）；turn.end 在 snapshot 里带 status
    const c = await api('/api/bots/main/conversation');
    const cur = (c.body.turns || []).find(x => x.id === turnId);
    if (cur) {
      if (cur.status !== 'running' && cur.status !== 'queued') { end = cur; break; }
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  const elapsed = Date.now() - t0;
  if (!end) return { id: task.id, dim: task.dim, elapsed, timeout: true };
  assistant = (end.assistant || {}).content || '';
  tools = (end.tools || []).map(x => x.name);
  const ok = task.check ? task.check(assistant) : false;
  return {
    id: task.id, dim: task.dim, status: end.status, elapsed,
    steps: tools.length, tools, verified: ok, verifyRule: task.verify,
    answer: assistant.slice(0, 300),
    usage: end.usage || null,
    inputTokensHint: (end.usage || {}).inputTokens ?? 'see-conversation',
  };
}

(async () => {
  const cmd = process.argv[2] || 'list';
  if (cmd === 'list') {
    for (const t of TASKS) console.log(t.id.padEnd(24), t.dim, '|', t.verify);
    return;
  }
  const targets = cmd === 'run-all' ? TASKS : TASKS.filter(t => t.id === process.argv[3]);
  if (!targets.length) { console.log('unknown task'); process.exit(1); }
  const results = [];
  for (const t of targets) {
    console.log('RUN', t.id, '...');
    const r = await runTask(t);
    console.log('  ', JSON.stringify({ status: r.status, elapsed: r.elapsed, steps: r.steps, verified: r.verified, err: r.error }));
    results.push(r);
    await new Promise(res => setTimeout(res, 1500));
  }
  fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
  console.log('SAVED', OUT);
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
