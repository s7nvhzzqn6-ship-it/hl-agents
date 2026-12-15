import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { LINUX_HELPER_PY } from "@hl/harness";

/** 找到可用的 Python 解释器；没有就跳过需要真实执行 Python 的用例 */
function pythonCommand(): string | null {
  for (const candidate of ["python3", "python"]) {
    const probe = spawnSync(candidate, ["--version"], { encoding: "utf8" });
    if (!probe.error && probe.status === 0) return candidate;
  }
  return null;
}

/** 取出一个顶层函数的源码（按缩进边界截断） */
function functionSource(source: string, name: string): string {
  const start = source.indexOf(`def ${name}(`);
  assert.ok(start >= 0, `helper 里应存在 ${name}`);
  const rest = source.slice(start);
  const lines = rest.split("\n");
  const body: string[] = [lines[0] ?? ""];
  for (const line of lines.slice(1)) {
    if (line.trim() === "") {
      body.push(line);
      continue;
    }
    if (!line.startsWith("    ")) break;
    body.push(line);
  }
  return body.join("\n");
}

test("remote linux: 相对移动一次写完，位移精确且不再逐格 sleep", async (t) => {
  const python = pythonCommand();
  if (!python) {
    t.skip("当前环境没有 Python 解释器，跳过内联脚本的行为用例");
    return;
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-helper-"));
  try {
    const helperPath = path.join(dir, "hl-computer.py");
    await writeFile(helperPath, LINUX_HELPER_PY, "utf8");
    const probe = spawnSync(
      python,
      [
        "-c",
        [
          "import json, struct, sys, types",
          "fcntl = types.ModuleType('fcntl'); fcntl.ioctl = lambda *a, **k: 0",
          "sys.modules['fcntl'] = fcntl",
          "pwd = types.ModuleType('pwd')",
          "sys.modules['pwd'] = pwd",
          "src = open(sys.argv[1], encoding='utf-8').read()",
          "ns = {'__name__': 'hl_helper_probe', '__file__': sys.argv[1]}",
          "exec(compile(src, sys.argv[1], 'exec'), ns)",
          "payload = ns['_rel_move_events'](500, -300)",
          "events = []",
          "size = struct.calcsize('llHHi')",
          "for offset in range(0, len(payload), size):",
          "    _, _, etype, code, value = struct.unpack('llHHi', payload[offset:offset+size])",
          "    events.append([etype, code, value])",
          "print(json.dumps({'events': events, 'bytes': len(payload)}))",
        ].join("\n"),
        helperPath,
      ],
      { encoding: "utf8" },
    );
    assert.equal(probe.status, 0, probe.stderr || probe.stdout);
    const parsed = JSON.parse(probe.stdout.trim()) as {
      events: number[][];
      bytes: number;
    };
    const relEvents = parsed.events.filter((event) => event[0] === 2);
    const synEvents = parsed.events.filter((event) => event[0] === 0);
    const totalX = relEvents
      .filter((event) => event[1] === 0)
      .reduce((sum, event) => sum + (event[2] ?? 0), 0);
    const totalY = relEvents
      .filter((event) => event[1] === 1)
      .reduce((sum, event) => sum + (event[2] ?? 0), 0);
    assert.equal(totalX, 500, "X 位移必须精确");
    assert.equal(totalY, -300, "Y 位移必须精确");
    assert.equal(synEvents.length, 1, "整段移动只应产生一次 SYN");
    assert.equal(parsed.events.at(-1)?.[0], 0, "最后一个事件应是 SYN");
    // 每步 2px：500px 走 250 步，与旧实现的粒度一致（落点精度不变）
    assert.equal(relEvents.filter((event) => event[1] === 0).length, 250);

    const source = functionSource(LINUX_HELPER_PY, "_rel_move_events");
    assert.doesNotMatch(source, /time\.sleep/, "移动路径里不允许再 sleep 逐格爬行");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("remote linux: 定位与按键合并为一次往返，输入服务不再串行阻塞", () => {
  // 按键分支必须先定位再按键，且定位与按键在同一条指令里
  assert.match(LINUX_HELPER_PY, /"type": "button"/);
  assert.match(
    LINUX_HELPER_PY,
    /if cmd\.get\("x"\) is not None and cmd\.get\("y"\) is not None:\s*\n\s*#?[^\n]*\n?\s*position\(cmd\.get\("x"\), cmd\.get\("y"\)\)/,
  );
  // 每条指令独立线程处理，accept 循环不会排队等待
  assert.match(
    LINUX_HELPER_PY,
    /threading\.Thread\(target=serve, args=\(conn,\), daemon=True\)\.start\(\)/,
  );
  // 旧实现：定位与按键分成两条指令，点击前还要先补一次移动
  assert.doesNotMatch(
    LINUX_HELPER_PY,
    /ensure_cursor\(x, y\)\s*\n\s*_input_send\(\{\s*"type": cmd, "button": parts\[1\]\}\)/,
  );
});

test("remote linux: 输入线程不再同步查锁屏，采集按占空比降载", () => {
  const handleLine = functionSource(LINUX_HELPER_PY, "handle_line");
  assert.doesNotMatch(handleLine, /refresh_locked/, "锁屏查询必须移出输入线程");
  assert.match(LINUX_HELPER_PY, /def lock_watch\(\):/);
  // 采集占空比上限：截图再慢也不能把 CPU 抢光
  assert.match(LINUX_HELPER_PY, /CAPTURE_DUTY/);
  assert.match(LINUX_HELPER_PY, /interval = max\(interval, cost \/ CAPTURE_DUTY\)/);
  // 截图进程降优先级，保证输入优先
  assert.match(LINUX_HELPER_PY, /nice, "-n", "10"/);
});

test("remote linux: 屏幕几何下发给输入服务，降级原因落日志", () => {
  assert.match(LINUX_HELPER_PY, /"type": "screen"/);
  assert.match(LINUX_HELPER_PY, /INPUT_LOG = STATE_DIR \/ "input-server\.log"/);
  assert.match(LINUX_HELPER_PY, /absolute pointer unavailable/);
  // 自检要能看到指针诊断
  assert.match(LINUX_HELPER_PY, /result\["pointer"\] = \{/);
});

test("remote linux: 输入服务的锁必须可重入，否则第一条指令就死锁", () => {
  // serve() 持锁执行 handle_command，handle_command 里的 position() 会再次取锁：
  // 用普通 Lock 会在第一次输入时直接挂死。
  assert.match(LINUX_HELPER_PY, /exec_lock = threading\.RLock\(\)/);
  assert.doesNotMatch(LINUX_HELPER_PY, /exec_lock = threading\.Lock\(\)/);
});

test("remote linux: 输入服务超时收紧，卡住时不拖死接管通道", () => {
  assert.match(LINUX_HELPER_PY, /def _input_send\(command, timeout=2\.0\):/);
});

test("remote linux: move 走无锁快速路径，打字时鼠标不被阻塞", () => {
  // move 无状态、不与键盘序列保序：serve 里必须绕过 exec_lock 直接处理
  assert.match(LINUX_HELPER_PY, /def position_fast\(x, y\):/);
  const serve = functionSource(LINUX_HELPER_PY, "_inputserver_main");
  assert.match(
    serve,
    /if cmd\.get\("type"\) in \("move", "absmove"\):[\s\S]*?position_fast\(/,
  );
  assert.match(LINUX_HELPER_PY, /position_fast\(cmd\.get\("x", 0\), cmd\.get\("y", 0\)\)/);
  // 按键保持 / 字符间隔调到在 GNOME Wayland + IBus 下稳定不丢修饰键的最小值
  assert.match(LINUX_HELPER_PY, /KEY_HOLD_MS = 8/);
  assert.match(LINUX_HELPER_PY, /KEY_GAP_MS = 8/);
});

test("remote linux: 截图超时清理卡死实例并只重试一次", () => {
  // 清理必须用 -x 精确匹配进程名；-f 会连执行 pkill 的 shell 一起杀掉
  assert.match(LINUX_HELPER_PY, /\[pkill, "-x", "gnome-screenshot"\]/);
  const killFn = functionSource(LINUX_HELPER_PY, "_kill_stuck_screenshots");
  assert.doesNotMatch(killFn, /"-f"/, "不允许用 -f 匹配整条命令行（会误杀自身）");

  // 恢复只在失败时触发，且最多重试一次（两次失败即报错，不无限循环）
  const captureFn = functionSource(LINUX_HELPER_PY, "_capture_file");
  assert.match(captureFn, /killed stuck gnome-screenshot/);
  // 首次 + 一条恢复路径，最多尝试两次
  assert.match(captureFn, /for attempt in range\(2\):/);
  assert.match(captureFn, /run_as_user\(sess, base, timeout=timeout\)/);
  assert.match(captureFn, /_capture_problem\(res, target\)/);
});

test("remote linux: 截图文件完整校验与跨进程串行，避免读到半截 PNG", () => {
  // gnome-screenshot 是单实例 GApplication，实时流和单次截图并发会互相干扰：
  // 用跨进程文件锁串行，并校验 PNG IEND / JPEG EOI 标记后再返回。
  assert.match(LINUX_HELPER_PY, /def _acquire_screenshot_lock/);
  assert.match(LINUX_HELPER_PY, /fcntl\.flock\(fh\.fileno\(\), fcntl\.LOCK_EX \| fcntl\.LOCK_NB\)/);
  assert.match(LINUX_HELPER_PY, /def _image_file_complete/);
  assert.match(LINUX_HELPER_PY, /b"IEND" in handle\.read\(16\)/);
  assert.match(LINUX_HELPER_PY, /远端截图文件不完整/);
  assert.match(LINUX_HELPER_PY, /_wait_screenshot_complete\(target\)/);
  // 实时流抢不到锁时跳过当帧，不要阻塞采帧主循环
  const loop = functionSource(LINUX_HELPER_PY, "capture_loop");
  assert.match(loop, /lock_timeout=0\.15/);
  assert.match(loop, /截图通道忙/);
});

test("remote linux: 单次截图与实时流都走带恢复的采集通道", () => {
  assert.match(LINUX_HELPER_PY, /_capture_file\(sess, tool, target, timeout=20\)/);
  assert.match(
    LINUX_HELPER_PY,
    /_capture_file\(\s*sess, tool, tmp, timeout=15, prefix=prefix, lock_timeout=0\.15\s*\)/,
  );
  // realtime 仍保留 nice 降优先级
  assert.match(LINUX_HELPER_PY, /prefix = \[nice, "-n", "10"\] if nice else \[\]/);
});

test("remote linux: 常驻 screencast 后端（Mutter ScreenCast + PipeWire）", () => {
  // worker 子命令存在，并经 Mutter ScreenCast 建流
  assert.match(LINUX_HELPER_PY, /cmd == "_screencast-worker"/);
  assert.match(LINUX_HELPER_PY, /org\.gnome\.Mutter\.ScreenCast/);
  assert.match(LINUX_HELPER_PY, /pipewiresrc/);
  // 帧格式与 _live 解码端一致：[uint32 w][uint32 h][uint32 长度][JPEG]
  const worker = functionSource(LINUX_HELPER_PY, "_screencast_worker");
  assert.match(worker, /struct\.pack\("<III", w, h, len\(data\)\)/);
  // 通过 PipeWireStreamAdded 信号拿 node id
  assert.match(worker, /PipeWireStreamAdded/);
  // worker 以桌面用户会话环境运行（Gio.bus_get_sync SESSION）
  assert.match(worker, /bus_get_sync\(Gio\.BusType\.SESSION/);
});

test("remote linux: 采集优先常驻后端，失败回退 gnome-screenshot", () => {
  // 主循环先尝试 screencast，拿到首帧才启用
  assert.match(LINUX_HELPER_PY, /ScreencastCapture\.available\(sess\)/);
  assert.match(LINUX_HELPER_PY, /candidate\.next_frame\(timeout=2\.5\)/);
  // 无首帧或异常都回退，且记录后端到日志
  assert.match(LINUX_HELPER_PY, /fallback to gnome-screenshot/);
  assert.match(LINUX_HELPER_PY, /state\["captureBackend"\]/);
  // 占空比钳制只在 gnome-screenshot 兜底路径生效
  const loop = functionSource(LINUX_HELPER_PY, "capture_loop");
  assert.match(loop, /if cost > 0:/);
  // 常驻后端无新帧（静止画面）直接跳过，不算错误
  assert.match(loop, /if frame is None:/);
  // worker 中途崩溃要能自动降级，而不是静默卡死在无帧状态
  assert.match(loop, /if not screencast\.alive\(\):/);
  assert.match(loop, /worker died; fallback to gnome-screenshot/);
  assert.match(LINUX_HELPER_PY, /nonlocal screencast/);
});

test("remote linux: screencast worker 的 stdout/stderr 资源安全释放", () => {
  const sc = LINUX_HELPER_PY.slice(LINUX_HELPER_PY.indexOf("class ScreencastCapture"));
  const scClose = sc.slice(sc.indexOf("def close(self):"), sc.indexOf("def close(self):") + 600);
  // stderr 用 DEVNULL（proc.stderr 为 None），close 必须判空再关，避免属性错误
  assert.match(scClose, /if self\.proc\.stdout:/);
  assert.match(scClose, /if self\.proc\.stderr:/);
});

test("remote linux: capability 接受 screencast 或 gnome-screenshot 作为采集后端", () => {
  const source = readFileSync(
    path.resolve(import.meta.dirname, "..", "..", "packages", "harness", "src", "computer", "tools.ts"),
    "utf8",
  );
  assert.match(
    source,
    /probeTools\.screencast === true \|\| probeTools\.gnomeScreenshot === true/,
  );
});

test("remote linux: linux-helper.ts 与 linux-helper.py 保持同步", () => {
  const script = path.resolve(import.meta.dirname, "..", "..", "scripts", "sync-linux-helper.mjs");
  const result = spawnSync(process.execPath, [script, "--check"], { encoding: "utf8" });
  assert.equal(
    result.status,
    0,
    result.stderr || result.stdout || "linux-helper.ts 已过期，请执行 pnpm helper:sync",
  );
});
