import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ComputerError,
  actionToPs,
  type ComputerAction,
  type ComputerBackend,
  type ComputerInputControl,
  type ComputerLiveConfig,
  type ComputerLiveStream,
  type ComputerLiveStreamHandlers,
  type ComputerScriptName,
  type PsResult,
  type RunPsOptions,
} from "./backend.ts";
import { LINUX_HELPER_PY } from "./linux-helper.ts";
import { SHOT_CACHE_SWIFT } from "./shot-cache-script.ts";
import { MAC_LIVE_SWIFT } from "./mac-live-script.ts";
import { createLiveProcessStream } from "./live-stream.ts";
import {
  USER_INPUT_TAG,
  createLinuxInputMonitor,
  createMacInputMonitor,
} from "./input-monitor.ts";
import {
  clearComputerStop, clearGuardFiles, defaultComputerStateDir, isComputerStopped,
  readComputerStopReason, readGuardState, requestComputerStop, type ComputerStopReason,
} from "./state.ts";

export interface LocalCommandResult { code: number | null; stdout: string; stderr: string; timedOut?: boolean }
export type LocalCommandRunner = (command: string, args: string[], options?: { timeoutMs?: number; signal?: AbortSignal }) => Promise<LocalCommandResult>;
export interface LocalBackendOptions {
  stateDir?: string;
  platform?: string;
  runCommand?: LocalCommandRunner;
  /** 宿主提供的键鼠注入器（如 Electron 主进程代理），返回 ok 表示已处理。用于绕开无 TCC 授权的子进程 CGEvent 限制。 */
  inputInjector?: ComputerInputControl["invoke"];
}

const defaultRunner: LocalCommandRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = ""; let stderr = ""; let settled = false;
    const timer = setTimeout(() => { if (!settled) { settled = true; child.kill(); resolve({ code: null, stdout, stderr, timedOut: true }); } }, options?.timeoutMs ?? 30000);
    const finish = (code: number | null): void => { if (!settled) { settled = true; clearTimeout(timer); resolve({ code, stdout, stderr }); } };
    options?.signal?.addEventListener("abort", () => { if (!settled) { settled = true; clearTimeout(timer); child.kill(); reject(new ComputerError("COMPUTER_FAILED", "电脑操作已取消")); } }, { once: true });
    child.stdout?.on("data", (c) => (stdout += String(c)));
    child.stderr?.on("data", (c) => (stderr += String(c)));
    child.on("error", (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(new ComputerError("COMPUTER_FAILED", "无法启动进程：" + e.message)); } });
    child.on("close", (code) => finish(code));
  });

function parseHelperResult(result: LocalCommandResult): PsResult {
  const lines = result.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed = JSON.parse(lines[i] ?? "") as PsResult;
      if (parsed && typeof parsed === "object" && typeof parsed.ok === "boolean") {
        if (parsed.ok) return parsed;
        const msg = typeof parsed.error === "string" && parsed.error ? parsed.error : "本机电脑操作失败";
        throw new ComputerError("COMPUTER_FAILED", "电脑操作执行失败：" + msg);
      }
    } catch (error) { if (error instanceof ComputerError) throw error; }
  }
  throw new ComputerError("COMPUTER_FAILED", "本机 helper 失败（退出码 " + String(result.code ?? "?") + "）" + (result.stderr.trim() ? "：" + result.stderr.trim().slice(0, 300) : ""));
}

function guardMethods(stateDir: string): Pick<ComputerBackend, "guardState" | "isStopped" | "stopReason" | "requestStop" | "clearStop"> {
  return {
    guardState: async () => ({ ...readGuardState(stateDir), stopped: isComputerStopped(stateDir) }),
    isStopped: async () => isComputerStopped(stateDir),
    stopReason: async (): Promise<ComputerStopReason | null> => readComputerStopReason(stateDir),
    requestStop: async (reason = "agent") => requestComputerStop(stateDir, reason),
    clearStop: async () => clearComputerStop(stateDir),
  };
}
const noLive = (_c: ComputerLiveConfig, _h: ComputerLiveStreamHandlers): Promise<ComputerLiveStream> =>
  Promise.reject(new ComputerError("COMPUTER_UNSUPPORTED", "本机后端暂不提供实时桌面流；请使用 computer_screenshot"));

// MARK: - macOS resident screenshot cache (fast computer_screenshot)

interface ShotCacheMeta {
  width: number;
  height: number;
  fullWidth: number;
  fullHeight: number;
  at: number;
}

interface ShotCache {
  bin: string;
  cacheDir: string;
  pid?: number;
}

const SHOT_STALE_MS = 15_000;      // 超过此时间未更新视为采集器卡死（静止屏幕也不该这么久没心跳）
const SHOT_START_TIMEOUT_MS = 8_000;
/** 批量截图的图片内联上限：与工具层保持一致，避免消息体过大 */
const MAX_INLINE_SHOT_BYTES = 7 * 1024 * 1024;

/** 解析采集器写入的 meta。纯函数，便于单测。 */
export function parseShotMeta(raw: string): ShotCacheMeta | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const width = Number(value.width) || 0;
    const height = Number(value.height) || 0;
    if (width <= 0 || height <= 0) return null;
    return {
      width,
      height,
      fullWidth: Number(value.fullWidth) || width,
      fullHeight: Number(value.fullHeight) || height,
      at: Number(value.at) || 0,
    };
  } catch {
    return null;
  }
}

/** 进程是否存活（pid 文件指向的采集器）。 */
function isAlive(pid: number | undefined): boolean {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

const shotCacheByState = new Map<string, ShotCache>();

function ensureShotCache(stateDir: string): ShotCache {
  const bin = join(stateDir, "hl-shot-cache");
  const src = join(stateDir, "hl-shot-cache.swift");
  const cacheDir = join(stateDir, "shot-cache");
  const pidPath = join(cacheDir, "worker.pid");

  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  // 源码变了就重写；二进制缺失或比源码旧就重编译。照搬注入器的版本对齐模式，
  // 否则升级代码后常驻 worker 仍跑旧二进制（旧协议缺 fullWidth/fullHeight 会导致坐标算错、反复重试）。
  if (!existsSync(src) || readFileSync(src, "utf8") !== SHOT_CACHE_SWIFT) {
    writeFileSync(src, SHOT_CACHE_SWIFT, "utf8");
  }
  if (!existsSync(bin) || statSync(src).mtimeMs > statSync(bin).mtimeMs) {
    const compiled = spawnSync("swiftc", ["-O", src, "-o", bin], { encoding: "utf8", timeout: 120_000 });
    if (compiled.error || compiled.status !== 0 || !existsSync(bin)) {
      const detail = (compiled.stderr || compiled.error?.message || "").trim().slice(0, 400);
      throw new ComputerError("COMPUTER_FAILED", "编译截图采集器失败（需要 swiftc）" + (detail ? "：" + detail : ""));
    }
    // 二进制刚更新：旧 worker 用的是旧协议，必须淘汰重启，否则 meta 结构不对。
    killShotWorker(pidPath);
  }

  let cache = shotCacheByState.get(stateDir);
  if (cache && !isAlive(cache.pid)) cache = undefined;
  // 用 pid 文件跨进程复用：读到仍存活的 pid 就不再重复拉起
  if (!cache) {
    try {
      const filePid = Number(readFileSync(pidPath, "utf8").trim());
      if (isAlive(filePid)) cache = { bin, cacheDir, pid: filePid };
    } catch { /* 无 pid 文件 */ }
  }
  if (cache) { shotCacheByState.set(stateDir, cache); return cache; }

  let pid: number | undefined;
  try {
    const child = spawn(bin, [cacheDir], { detached: true, stdio: "ignore" });
    child.unref();
    pid = child.pid;
    if (pid) writeFileSync(pidPath, String(pid), "utf8");
  } catch {
    throw new ComputerError("COMPUTER_FAILED", "无法启动截图采集器");
  }
  cache = { bin, cacheDir, pid };
  shotCacheByState.set(stateDir, cache);
  return cache;
}

/** 终止 pid 文件指向的常驻采集器（二进制更新时淘汰旧协议进程）。 */
function killShotWorker(pidPath: string): void {
  try {
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    if (pid > 0) process.kill(pid, "SIGTERM");
  } catch { /* 无 pid 文件或进程已退出 */ }
  try { rmSync(pidPath, { force: true }); } catch { /* 忽略 */ }
}

async function readCachedShot(stateDir: string, outPath: string): Promise<{ width: number; height: number; scale: number; screenWidth: number; screenHeight: number }> {
  let { cacheDir } = ensureShotCache(stateDir);
  const usePng = /\.png$/i.test(outPath);
  const source = join(cacheDir, usePng ? "latest.png" : "latest.jpg");
  const metaPath = join(cacheDir, "latest.json");
  let restarted = false;
  const deadline = Date.now() + SHOT_START_TIMEOUT_MS;
  let meta: ShotCacheMeta | null = null;
  while (Date.now() < deadline) {
    if (existsSync(source) && existsSync(metaPath)) {
      meta = parseShotMeta(readFileSync(metaPath, "utf8"));
      if (meta) {
        // 陈旧帧：采集器进程可能活着但 ScreenCaptureKit 流已静默停更（锁屏/休眠唤醒后常见）。
        // 第一次发现时淘汰并重启一次采集器（启动即抓基线帧），避免直接回退到慢速 screencapture。
        if (meta.at > 0 && Date.now() - meta.at * 1000 > SHOT_STALE_MS) {
          if (!restarted) {
            restarted = true;
            const pidPath = join(cacheDir, "worker.pid");
            killShotWorker(pidPath);
            shotCacheByState.delete(stateDir);
            try { rmSync(metaPath, { force: true }); } catch { /* 忽略 */ }
            ({ cacheDir } = ensureShotCache(stateDir));
            meta = null;
            continue;
          }
          throw new ComputerError("COMPUTER_FAILED", "截图缓存已过期（采集器重启后仍未更新）");
        }
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!meta) throw new ComputerError("COMPUTER_FAILED", "截图采集器超时（可能缺少屏幕录制权限）");
  copyFileSync(source, outPath);
  // 对齐 freefall Mapping 的思路：模型看到的就是图片，坐标就用图片像素；
  // 执行器再把图片像素映射回屏幕逻辑点（Retina 下物理像素 ≠ 逻辑点，不能让模型自己换算）。
  return { width: meta.width, height: meta.height, scale: 1, screenWidth: meta.fullWidth, screenHeight: meta.fullHeight };
}
interface ShotMap { imageWidth: number; imageHeight: number; screenWidth: number; screenHeight: number }

function shotMapPath(stateDir: string): string { return join(stateDir, "shot-map.json"); }

function writeShotMap(stateDir: string, map: ShotMap): void {
  try { mkdirSync(stateDir, { recursive: true }); writeFileSync(shotMapPath(stateDir), JSON.stringify(map), "utf8"); } catch { /* 忽略 */ }
}

function readShotMap(stateDir: string): ShotMap | null {
  try {
    const raw = JSON.parse(readFileSync(shotMapPath(stateDir), "utf8")) as Partial<ShotMap>;
    if (raw && Number(raw.imageWidth) > 0 && Number(raw.imageHeight) > 0 && Number(raw.screenWidth) > 0 && Number(raw.screenHeight) > 0) {
      return { imageWidth: Number(raw.imageWidth), imageHeight: Number(raw.imageHeight), screenWidth: Number(raw.screenWidth), screenHeight: Number(raw.screenHeight) };
    }
  } catch { /* 无映射时按屏幕点处理 */ }
  return null;
}

function shotPixelToScreen(stateDir: string, coordinate: [number, number]): [number, number] {
  const map = readShotMap(stateDir);
  if (!map) return coordinate;
  const x = Math.min(Math.max(0, coordinate[0]), map.imageWidth - 1) * map.screenWidth / map.imageWidth;
  const y = Math.min(Math.max(0, coordinate[1]), map.imageHeight - 1) * map.screenHeight / map.imageHeight;
  return [Math.round(x), Math.round(y)];
}

/** Freefall 式坐标映射：所有传入的坐标都是"最新截图图片像素"，执行前换算成屏幕逻辑点。 */
function mapActionToScreen(stateDir: string, action: ComputerAction): ComputerAction {
  const mapCoord = (value: unknown): unknown =>
    Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)
      ? shotPixelToScreen(stateDir, [Number(value[0]), Number(value[1])])
      : value;
  switch (action.kind) {
    case "click":
    case "scroll":
    case "moveMouse":
    case "mouseDown":
    case "mouseUp":
      return { ...action, coordinate: mapCoord(action.coordinate) as [number, number] };
    case "batch":
      return { ...action, actions: action.actions.map((inner) => mapActionToScreen(stateDir, inner)) };
    default:
      return action;
  }
}

/** 读取屏幕逻辑点尺寸（用于 screencapture 回退路径的坐标换算）；缓存 meta 存在即可复用。 */
function logicalScreenSize(stateDir: string): { width: number; height: number } | null {
  try {
    const meta = parseShotMeta(readFileSync(join(stateDir, "shot-cache", "latest.json"), "utf8"));
    if (meta && meta.fullWidth > 0 && meta.fullHeight > 0) return { width: meta.fullWidth, height: meta.fullHeight };
  } catch { /* 无缓存元信息 */ }
  return null;
}

const stopGuardLocal = async (stateDir: string, opts?: { hard?: boolean }) => {
  clearGuardFiles(stateDir);
  if (opts?.hard) requestComputerStop(stateDir, "tool"); else clearComputerStop(stateDir);
  return { killed: false, hard: opts?.hard === true };
};

/** 本机 Linux：复用远端 helper，把 SSH exec 换成本地 spawn */
export function createLinuxLocalBackend(options: LocalBackendOptions = {}): ComputerBackend {
  const stateDir = options.stateDir ?? defaultComputerStateDir();
  const platform = options.platform ?? "linux";
  const runCommand = options.runCommand ?? defaultRunner;
  const inputMonitor =
    platform === "linux"
      ? createLinuxInputMonitor({
          agentBusy: () => true,
          onKill: () => requestComputerStop(stateDir, "hotkey"),
        })
      : undefined;
  const helperPath = join(stateDir, "hl-computer-local.py");
  let ready: Promise<void> | undefined;
  const ensure = async (): Promise<void> => {
    if (!ready) ready = (async () => { mkdirSync(stateDir, { recursive: true }); writeFileSync(helperPath, LINUX_HELPER_PY, { mode: 0o755 }); })();
    await ready;
  };
  const encode = (p: Record<string, unknown>): string => Buffer.from(JSON.stringify(p ?? {}), "utf8").toString("base64");
  const call = async (args: string[], o?: RunPsOptions): Promise<PsResult> => {
    await ensure();
    const result = await runCommand("python3", [helperPath, ...args], { timeoutMs: (o?.timeoutMs ?? 30000) + 5000, signal: o?.signal });
    if (result.timedOut) throw new ComputerError("TIMEOUT", "本机 Linux 电脑操作超时");
    return parseHelperResult(result);
  };
  return {
    platform, supported: platform === "linux", target: "local", stateDir,
    async runPs(script: ComputerScriptName, payload: Record<string, unknown>, o) { return await call(["run", script, encode(payload)], o); },
    async execute(action: ComputerAction, o) { const { script, payload } = actionToPs(action); return await call(["run", script, encode(payload)], o); },
    openLiveStream: noLive,
    ensureGuard: async () => false,
    stopGuard: async (opts) => await stopGuardLocal(stateDir, opts),
    userInterrupt: inputMonitor ? async () => await inputMonitor.userInterrupt() : undefined,
    ...guardMethods(stateDir),
  };
}

const MAC_KEYCODES: Record<string, number> = { a:0,b:11,c:8,d:2,e:14,f:3,g:5,h:4,i:34,j:38,k:40,l:37,m:46,n:45,o:31,p:35,q:12,r:15,s:1,t:17,u:32,v:9,w:13,x:7,y:16,z:6,"0":29,"1":18,"2":19,"3":20,"4":21,"5":23,"6":22,"7":26,"8":28,"9":25,return:36,enter:36,tab:48,space:49,escape:53,esc:53,delete:51,command:55,cmd:55,shift:56,control:59,ctrl:59,option:61,alt:61,up:126,down:125,left:123,right:124,home:115,end:119 };

/** macOS v1：screencapture 截图 + CoreGraphics JXA 键鼠输入 */
function macJxa(action: ComputerAction): string | null {
  const head = "ObjC.import(\"CoreGraphics\");\nfunction post(e){$.CGEventSetIntegerValueField(e,$.kCGEventSourceUserData," + USER_INPUT_TAG + ");$.CGEventPost($.kCGHIDEventTap,e);}\n";
  const n = (v: unknown): number => { const x = Number(v); return Number.isFinite(x) ? Math.round(x) : 0; };
  switch (action.kind) {
    case "moveMouse": { const [x, y] = action.coordinate; return head + "var e=$.CGEventCreateMouseEvent(null,$.kCGEventMouseMoved,$.CGPointMake(" + n(x) + "," + n(y) + "),$.kCGMouseButtonLeft);post(e);JSON.stringify({ok:true});"; }
    case "click": {
      const [x, y] = action.coordinate;
      const right = action.action2 === "right_click";
      const down = right ? "$.kCGEventRightMouseDown" : "$.kCGEventLeftMouseDown";
      const up = right ? "$.kCGEventRightMouseUp" : "$.kCGEventLeftMouseUp";
      const button = right ? "$.kCGMouseButtonRight" : "$.kCGMouseButtonLeft";
      let code = head + "var p=$.CGPointMake(" + n(x) + "," + n(y) + ");";
      const repeat = action.action2 === "double_click" ? 2 : 1;
      for (let i = 0; i < repeat; i += 1) code += "var d=$.CGEventCreateMouseEvent(null," + down + ",p," + button + ");post(d);var u=$.CGEventCreateMouseEvent(null," + up + ",p," + button + ");post(u);";
      return code + "JSON.stringify({ok:true,cursor:[" + n(x) + "," + n(y) + "]});";
    }
    case "type": return head + "var s=" + JSON.stringify(action.text) + ";for(var i=0;i<s.length;i++){var e=$.CGEventCreateKeyboardEvent(null,0,true);$.CGEventKeyboardSetUnicodeString(e,1,s.charAt(i));post(e);e=$.CGEventCreateKeyboardEvent(null,0,false);$.CGEventKeyboardSetUnicodeString(e,1,s.charAt(i));post(e);}JSON.stringify({ok:true,chars:s.length});";
    case "keypress": {
      const codes = MAC_KEYCODES;
      const keys = action.keys.map((k) => k.toLowerCase());
      if (keys.some((k) => codes[k] === undefined)) return null;
      const mapped = keys.map((k) => codes[k] as number);
      return head + "var cs=[" + mapped.join(",") + "];cs.forEach(function(c){var e=$.CGEventCreateKeyboardEvent(null,c,true);post(e);});cs.slice().reverse().forEach(function(c){var e=$.CGEventCreateKeyboardEvent(null,c,false);post(e);});JSON.stringify({ok:true,keys:cs.join(\"+\")});";
    }
    case "keyDown":
    case "keyUp": {
      const keys = action.keys.map((k) => k.toLowerCase());
      if (keys.some((k) => MAC_KEYCODES[k] === undefined)) return null;
      const down = action.kind === "keyDown";
      let code = head + "var cs=[" + keys.map((k) => MAC_KEYCODES[k]).join(",") + "];";
      code += "cs.forEach(function(c){var e=$.CGEventCreateKeyboardEvent(null,c," + (down ? "true" : "false") + ");post(e);});";
      return code + "JSON.stringify({ok:true,keys:cs.join(\"+\")});";
    }
    case "mouseDown":
    case "mouseUp": {
      const [x, y] = action.coordinate;
      const button = action.button === "right" ? "$.kCGMouseButtonRight" : action.button === "middle" ? "$.kCGMouseButtonCenter" : "$.kCGMouseButtonLeft";
      const downType = action.button === "right" ? "$.kCGEventRightMouseDown" : action.button === "middle" ? "$.kCGEventOtherMouseDown" : "$.kCGEventLeftMouseDown";
      const upType = action.button === "right" ? "$.kCGEventRightMouseUp" : action.button === "middle" ? "$.kCGEventOtherMouseUp" : "$.kCGEventLeftMouseUp";
      const type = action.kind === "mouseDown" ? downType : upType;
      return head + "var p=$.CGPointMake(" + n(x) + "," + n(y) + ");var e=$.CGEventCreateMouseEvent(null," + type + ",p," + button + ");post(e);JSON.stringify({ok:true});";
    }
    case "scroll": {
      const [x, y] = action.coordinate;
      const delta = action.direction === "up" || action.direction === "left" ? -1 : 1;
      const axis = action.direction === "left" || action.direction === "right" ? 1 : 2;
      const amount = 120 * Math.max(1, Math.round(action.clicks));
      const dx = axis === 1 ? delta * amount : 0; const dy = axis === 2 ? delta * amount : 0;
      return head + "var p=$.CGPointMake(" + n(x) + "," + n(y) + ");$.CGEventPost($.kCGHIDEventTap,$.CGEventCreateMouseEvent(null,$.kCGEventMouseMoved,p,$.kCGMouseButtonLeft));var w=$.CGEventCreateScrollWheelEvent(null,$.kCGScrollEventUnitPixel,2," + dx + "," + dy + ");post(w);JSON.stringify({ok:true});";
    }
    default: return null;
  }
}

/** 准备 macOS 实时桌面 helper：源码变更或二进制缺失/过期时用 swiftc 重新编译。 */
function ensureMacLiveBinary(stateDir: string): string {
  const bin = join(stateDir, "hl-mac-live");
  const srcPath = join(stateDir, "hl-mac-live.swift");
  mkdirSync(stateDir, { recursive: true });
  if (!existsSync(srcPath) || readFileSync(srcPath, "utf8") !== MAC_LIVE_SWIFT) {
    writeFileSync(srcPath, MAC_LIVE_SWIFT, "utf8");
  }
  if (!existsSync(bin) || statSync(srcPath).mtimeMs > statSync(bin).mtimeMs) {
    const compiled = spawnSync("swiftc", ["-O", srcPath, "-o", bin], { encoding: "utf8", timeout: 120_000 });
    if (compiled.error || compiled.status !== 0 || !existsSync(bin)) {
      const detail = (compiled.stderr || compiled.error?.message || "").trim().slice(0, 400);
      throw new ComputerError("COMPUTER_FAILED", "编译实时桌面采集器失败（需要 swiftc）" + (detail ? "：" + detail : ""));
    }
  }
  return bin;
}

export function createMacLocalBackend(options: LocalBackendOptions = {}): ComputerBackend {
  const stateDir = options.stateDir ?? defaultComputerStateDir();
  const platform = options.platform ?? "darwin";
  // 注入了自定义 runCommand 意味着调用方要完全控制系统命令（如单测的 fake runner），
  // 此时不启用常驻截图缓存，避免测试环境触发真实的 swiftc/屏幕捕获。
  const useShotCache = options.runCommand === undefined && process.env.HL_MAC_SHOT_CACHE !== "0";
  const runCommand = options.runCommand ?? defaultRunner;
  const inputMonitor =
    platform === "darwin"
      ? createMacInputMonitor({
          agentBusy: () => true,
          onKill: () => requestComputerStop(stateDir, "hotkey"),
        })
      : undefined;
  const jxa = async (code: string, signal?: AbortSignal): Promise<PsResult> => {
    const result = await runCommand("osascript", ["-l", "JavaScript", "-e", code], { timeoutMs: 15000, signal });
    const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    try { const parsed = JSON.parse(line) as PsResult; if (parsed && typeof parsed.ok === "boolean") return parsed; } catch { /* ignore */ }
    throw new ComputerError("COMPUTER_FAILED", "macOS 输入执行失败" + (result.stderr.trim() ? "：" + result.stderr.trim().slice(0, 300) : ""));
  };
  // 键鼠/等待类动作交给宿主注入器；单动作与批量共用此判定。
  const injectable = (kind: string): boolean =>
    ["moveMouse", "click", "type", "keypress", "keyDown", "keyUp", "mouseDown", "mouseUp", "scroll", "wait"].includes(kind);
  const executeOne = async (action: ComputerAction, o?: RunPsOptions): Promise<PsResult> => {
      if (action.kind === "screenshot") {
        mkdirSync(dirname(action.outPath), { recursive: true });
        // 优先从常驻 ScreenCaptureKit 缓存读帧（~1ms），避免每次启 screencapture/sips 进程（~860ms）。
        // 缓存进程首次会 swiftc 编译并抓基线帧；失败时回退到原 screencapture 路径。
        // HL_MAC_SHOT_CACHE=0 可关闭缓存（测试环境用 fake runner 验证兼容路径）。
        let shot: ({ ok: true; width: number; height: number; virtual_offset: number[]; scale: number } & Record<string, unknown>) | undefined;
        try {
          if (!useShotCache) throw new ComputerError("COMPUTER_FAILED", "截图缓存已禁用");
          const cached = await readCachedShot(stateDir, action.outPath);
          if (cached.width > 0 && cached.height > 0) {
            writeShotMap(stateDir, { imageWidth: cached.width, imageHeight: cached.height, screenWidth: cached.screenWidth, screenHeight: cached.screenHeight });
            shot = { ok: true, width: cached.width, height: cached.height, virtual_offset: [0, 0], scale: 1, screenWidth: cached.screenWidth, screenHeight: cached.screenHeight };
          }
        } catch {
          // 回退到兼容路径
        }
        if (!shot) {
          const asJpeg = /\.jpe?g$/i.test(action.outPath);
          await runCommand("screencapture", ["-x", "-t", asJpeg ? "jpg" : "png", action.outPath], { timeoutMs: 15000, signal: o?.signal });
          const meta = (await runCommand("sips", ["-g", "pixelWidth", "-g", "pixelHeight", action.outPath], { timeoutMs: 10000 })).stdout;
          let pixelWidth = Number(/pixelWidth:\s*(\d+)/.exec(meta)?.[1] ?? 0);
          let pixelHeight = Number(/pixelHeight:\s*(\d+)/.exec(meta)?.[1] ?? 0);
          // 回退路径也要对齐常驻缓存的协议：图片缩到最长边 1280 控制体积，
          // 并记录「图片像素 → 屏幕逻辑点」映射，避免模型拿 2880x1800 物理像素坐标去点 1440x900 逻辑点。（Retina 下二者差 2 倍）
          const requestedScale = action.scale > 0 && action.scale < 1 ? action.scale : 1;
          const targetLongest = Math.max(320, Math.round(1280 * requestedScale));
          if (pixelWidth > 0 && pixelHeight > 0 && Math.max(pixelWidth, pixelHeight) > targetLongest) {
            await runCommand("sips", ["-Z", String(targetLongest), action.outPath], { timeoutMs: 10000 });
            const ratio = targetLongest / Math.max(pixelWidth, pixelHeight);
            pixelWidth = Math.max(2, Math.round(pixelWidth * ratio));
            pixelHeight = Math.max(2, Math.round(pixelHeight * ratio));
          }
          const logical = logicalScreenSize(stateDir) ?? { width: pixelWidth, height: pixelHeight };
          writeShotMap(stateDir, { imageWidth: pixelWidth, imageHeight: pixelHeight, screenWidth: logical.width, screenHeight: logical.height });
          shot = { ok: true, width: pixelWidth, height: pixelHeight, virtual_offset: [0, 0], scale: 1, screenWidth: logical.width, screenHeight: logical.height };
        }
        // 附带当前前台应用名：模型只用 computer_batch 时也能知道画面属于哪个 App（是否真的切过去了）
        let foreground: Record<string, unknown> | undefined;
        if (options.inputInjector) {
          try {
            const fg = await options.inputInjector({ kind: "foreground" } as ComputerAction, o);
            if (fg && fg.ok && fg.foreground) foreground = fg.foreground as Record<string, unknown>;
          } catch { /* 前台应用名不是必需 */ }
        }
        if (foreground) shot = { ...shot, foreground };
        // 批量执行不经过工具层的 computer_screenshot，需要在这里把刚生成的图片内联回传，
        // 否则 computer_batch 末尾的 screenshot 只返回 ok，模型看不到画面只能退回去用 bash screencapture。
        try {
          if (existsSync(action.outPath)) {
            const size = statSync(action.outPath).size;
            if (size > 0 && size <= MAX_INLINE_SHOT_BYTES) {
              const ext = action.outPath.toLowerCase().endsWith(".jpg") || action.outPath.toLowerCase().endsWith(".jpeg") ? "image/jpeg" : "image/png";
              return { ...shot, imageBase64: readFileSync(action.outPath).toString("base64"), imageMime: ext };
            }
          }
        } catch {
          // 内联失败不影响截图本身
        }
        return shot;
      }
      if (action.kind === "foreground") {
        // 优先走 Electron 注入进程里的 NSWorkspace.frontmostApplication（免启 osascript，快且不弹自动化授权）
        if (options.inputInjector) {
          try {
            const fg = await options.inputInjector({ kind: "foreground" } as ComputerAction, o);
            if (fg && fg.ok && fg.foreground) return fg;
          } catch { /* 回退 JXA */ }
        }
        return await jxa("var a=Application(\"System Events\");var p=a.processes.whose({frontmost:true})();JSON.stringify({ok:true,foreground:{handle:0,title:p.length?p[0].name():\"\"}});", o?.signal);
      }
      if (action.kind === "listWindows") return await jxa("var a=Application(\"System Events\");var out=[];a.processes().forEach(function(p){try{p.windows().forEach(function(w,i){out.push({handle:i+1,process:p.name(),title:w.name(),focused:p.frontmost()&&i===0});});}catch(e){}});JSON.stringify({ok:true,windows:out});", o?.signal);
      if (action.kind === "probe") {
        const foreground = await (async (): Promise<string> => {
          if (options.inputInjector) {
            try {
              const fg = await options.inputInjector({ kind: "foreground" } as ComputerAction);
              const title = (fg?.foreground as { title?: unknown } | undefined)?.title;
              if (typeof title === "string") return title;
            } catch { /* 回退 JXA */ }
          }
          try {
            const res = await executeOne({ kind: "foreground" } as ComputerAction, o);
            const title = (res.foreground as { title?: unknown } | undefined)?.title;
            if (typeof title === "string") return title;
          } catch { /* 忽略 */ }
          return "";
        })();
        return {
          ok: true,
          powershell: "",
          edition: "macOS",
          os: "macOS",
          uia: true,
          capture: true,
          input: true,
          tempWritable: true,
          tempDir: stateDir,
          foreground: { handle: 0, title: foreground },
        };
      }
      if (action.kind === "snapshot") return { ok: true, observation: { window: { title: "macOS 控件树（v1 仅列出窗口）" } }, elements: [], truncated: true };
      // 键鼠动作优先交给宿主注入器（有 TCC 授权的 Electron 主进程代理）；失败/未处理再走兼容路径。
      if (options.inputInjector && injectable(action.kind)) {
        const mapped = mapActionToScreen(stateDir, action);
        const injected = await options.inputInjector(mapped, o);
        if (injected) return injected;
      }
      // wait 无注入器时本地 sleep，避免落到 macJxa 报不支持。
      if (action.kind === "wait") {
        const ms = Math.min(600000, Math.max(0, Number((action as { condition?: { ms?: number } }).condition?.ms ?? (action as { ms?: number }).ms ?? 0)));
        await new Promise((res) => setTimeout(res, ms));
        return { ok: true, waitedMs: ms };
      }
      const code = macJxa(mapActionToScreen(stateDir, action));
      if (!code) throw new ComputerError("COMPUTER_UNSUPPORTED", "macOS 本机后端暂不支持该动作：" + action.kind + "；请改用截图坐标或键盘快捷键");
      return await jxa(code, o?.signal);
    };

    // 一次进程/一次 IPC 执行整批键鼠动作；截图等仍逐条走 executeOne（缓存读帧）。
    // 连续的可注入动作合并成一批，遇到其它动作先冲刷再单独处理，保持原顺序。
    const executeBatch = async (actions: ComputerAction[], o?: RunPsOptions): Promise<PsResult[]> => {
      if (actions.length === 0) return [];
      const out: PsResult[] = new Array(actions.length);
      let i = 0;
      while (i < actions.length) {
        if (actions[i]!.kind === "screenshot" && i > 0 && actions[i - 1]!.kind !== "wait") {
          // 给界面一点刷新时间再做截图，避免点击/输入后的截图读到旧帧被误判为"没有生效"
          await new Promise((res) => setTimeout(res, 250));
        }
        if (options.inputInjector && injectable(actions[i]!.kind)) {
          const start = i;
          while (i < actions.length && injectable(actions[i]!.kind)) i += 1;
          const segment = actions.slice(start, i).map((inner) => mapActionToScreen(stateDir, inner)) as Array<ComputerAction & Record<string, unknown>>;
          const injected = await options.inputInjector({ kind: "batch", actions: segment } as ComputerAction, o);
          const results = Array.isArray(injected?.results) ? (injected!.results as PsResult[]) : [];
          for (let k = 0; k < segment.length; k += 1) {
            out[start + k] = results[k] ?? { ok: false, error: "批量未返回结果" };
          }
          continue;
        }
        out[i] = await executeOne(actions[i]!, o);
        i += 1;
      }
      return out;
    };

    return {
    platform, supported: platform === "darwin", target: "local", stateDir,
    async runPs() { throw new ComputerError("COMPUTER_UNSUPPORTED", "macOS 本机后端请使用 execute 动作接口"); },
    execute: executeOne,
    executeBatch,
    async openLiveStream(liveConfig, handlers) {
      const bin = ensureMacLiveBinary(stateDir);
      const encoded = Buffer.from(JSON.stringify({ scale: liveConfig.scale, fps: liveConfig.fps, quality: liveConfig.quality }), "utf8").toString("base64");
      return createLiveProcessStream({ command: bin, args: [encoded], config: liveConfig, handlers });
    },
    ensureGuard: async () => false,
    stopGuard: async (opts) => await stopGuardLocal(stateDir, opts),
    userInterrupt: inputMonitor ? async () => await inputMonitor.userInterrupt() : undefined,
    ...guardMethods(stateDir),
  };
}