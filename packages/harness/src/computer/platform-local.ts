import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ComputerError,
  actionToPs,
  type ComputerAction,
  type ComputerBackend,
  type ComputerLiveConfig,
  type ComputerLiveStream,
  type ComputerLiveStreamHandlers,
  type ComputerScriptName,
  type PsResult,
  type RunPsOptions,
} from "./backend.ts";
import { LINUX_HELPER_PY } from "./linux-helper.ts";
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
export interface LocalBackendOptions { stateDir?: string; platform?: string; runCommand?: LocalCommandRunner }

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

export function createMacLocalBackend(options: LocalBackendOptions = {}): ComputerBackend {
  const stateDir = options.stateDir ?? defaultComputerStateDir();
  const platform = options.platform ?? "darwin";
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
  return {
    platform, supported: platform === "darwin", target: "local", stateDir,
    async runPs() { throw new ComputerError("COMPUTER_UNSUPPORTED", "macOS 本机后端请使用 execute 动作接口"); },
    async execute(action: ComputerAction, o) {
      if (action.kind === "screenshot") {
        await runCommand("screencapture", ["-x", "-t", "png", action.outPath], { timeoutMs: 15000, signal: o?.signal });
        const meta = (await runCommand("sips", ["-g", "pixelWidth", "-g", "pixelHeight", action.outPath], { timeoutMs: 10000 })).stdout;
        const width = Number(/pixelWidth:\s*(\d+)/.exec(meta)?.[1] ?? 0);
        const height = Number(/pixelHeight:\s*(\d+)/.exec(meta)?.[1] ?? 0);
        if (action.scale > 0 && action.scale < 1 && width > 0) await runCommand("sips", ["-Z", String(Math.max(320, Math.round(width * action.scale))), action.outPath], { timeoutMs: 10000 });
        return { ok: true, width, height, virtual_offset: [0, 0], scale: action.scale };
      }
      if (action.kind === "foreground") return await jxa("var a=Application(\"System Events\");var p=a.processes.whose({frontmost:true})();JSON.stringify({ok:true,foreground:{handle:0,title:p.length?p[0].name():\"\"}});", o?.signal);
      if (action.kind === "listWindows") return await jxa("var a=Application(\"System Events\");var out=[];a.processes().forEach(function(p){try{p.windows().forEach(function(w,i){out.push({handle:i+1,process:p.name(),title:w.name(),focused:p.frontmost()&&i===0});});}catch(e){}});JSON.stringify({ok:true,windows:out});", o?.signal);
      if (action.kind === "probe") return await jxa("var a=Application(\"System Events\");JSON.stringify({ok:true,powershell:\"\",edition:\"macOS\",uia:true,capture:true,input:true,foreground:{handle:0,title:a.processes.whose({frontmost:true})().length?a.processes.whose({frontmost:true})()[0].name():\"\"}});", o?.signal);
      if (action.kind === "snapshot") return { ok: true, observation: { window: { title: "macOS 控件树（v1 仅列出窗口）" } }, elements: [], truncated: true };
      const code = macJxa(action);
      if (!code) throw new ComputerError("COMPUTER_UNSUPPORTED", "macOS 本机后端暂不支持该动作：" + action.kind + "；请改用截图坐标或键盘快捷键");
      return await jxa(code, o?.signal);
    },
    openLiveStream: noLive,
    ensureGuard: async () => false,
    stopGuard: async (opts) => await stopGuardLocal(stateDir, opts),
    userInterrupt: inputMonitor ? async () => await inputMonitor.userInterrupt() : undefined,
    ...guardMethods(stateDir),
  };
}