import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ComputerFrameMeta, ComputerInputEvent, ComputerLiveCodec } from "@hl/contracts";
import { CAPTURE_PS1, GUARD_PS1, INPUT_PS1, OBSERVE_PS1, WIN_WORKER_PS1 } from "./scripts.ts";
import { createWindowsInputMonitor } from "./input-monitor.ts";
import { LIVE_PS1 } from "./live-script.ts";
import { createLiveProcessStream } from "./live-stream.ts";
import {
  clearComputerStop,
  clearGuardFiles,
  computerPaths,
  defaultComputerStateDir,
  GUARD_LOCK_MS,
  isComputerStopped,
  readComputerStopReason,
  readGuardState,
  requestComputerStop,
  type ComputerStopReason,
} from "./state.ts";

export type ComputerScriptName = "capture.ps1" | "input.ps1" | "observe.ps1";

const SCRIPTS: Record<
  "capture.ps1" | "input.ps1" | "observe.ps1" | "guard.ps1" | "live.ps1" | "worker.ps1",
  string
> = {
  "capture.ps1": CAPTURE_PS1,
  "input.ps1": INPUT_PS1,
  "observe.ps1": OBSERVE_PS1,
  "guard.ps1": GUARD_PS1,
  "live.ps1": LIVE_PS1,
  "worker.ps1": WIN_WORKER_PS1,
};

/** 带错误码的电脑操作异常：工具层把它转换成 ToolResult.error.code */
export class ComputerError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ComputerError";
    this.code = code;
  }
}

export interface RunPsOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 本机键鼠拟人化速度倍数（仅 Windows worker 消费；1 = 常速，默认 2） */
  inputSpeed?: number;
}

export type PsResult = Record<string, unknown> & { ok: boolean };

/** 模型视觉输入方式：优先连续视频流，模型不支持时回退离散截图 + 流式动作 */
export type ComputerVisualMode = "video-stream" | "frames" | "text-only";

/** 根据模型能力选择视觉输入方式；未知模型按图片能力回退到 frames */
export function resolveComputerVisualMode(input: {
  providerId?: string;
  model?: string;
  supportsImages?: boolean;
  videoStream?: boolean;
}): ComputerVisualMode {
  if (input.videoStream === false) return input.supportsImages ? "frames" : "text-only";
  if (input.videoStream === true) return "video-stream";
  const model = (input.model ?? "").toLowerCase();
  if (/realtime|live|gemini-live|computer-use/.test(model)) return "video-stream";
  return input.supportsImages ? "frames" : "text-only";
}

/** 平台无关动作描述：工具层只构造动作，由后端决定如何落到具体平台 */
export type ComputerAction =
  | { kind: "foreground" }
  | { kind: "screenshot"; outPath: string; region?: number[]; scale: number; maxEdge?: number }
  | { kind: "snapshot"; maxDepth: number; maxNodes: number; handle?: number }
  | { kind: "listWindows" }
  | { kind: "cursor" }
  | { kind: "wait"; condition: Record<string, unknown>; timeoutMs: number; ms?: number }
  | { kind: "click"; coordinate: [number, number]; action2: string }
  | { kind: "type"; text: string; sendEnter: boolean; typingIntervalMs: number }
  | { kind: "keypress"; keys: string[] }
  | { kind: "keyDown"; keys: string[] }
  | { kind: "keyUp"; keys: string[] }
  | { kind: "mouseDown"; coordinate: [number, number]; button: string }
  | { kind: "mouseUp"; coordinate: [number, number]; button: string }
  | { kind: "scroll"; coordinate: [number, number]; direction: string; clicks: number }
  | { kind: "drag"; from: [number, number]; to: [number, number]; holdKeys: string[] }
  | { kind: "moveMouse"; coordinate: [number, number] }
  | {
      kind: "control";
      op: "invoke" | "set_value" | "focus";
      locator: string;
      requireForeground: boolean;
      value?: string;
    }
  | {
      kind: "window";
      op: "activate" | "move" | "close";
      handle: number;
      rect?: { x: number; y: number; w: number; h: number };
    }
  | { kind: "probe"; stateDir: string; lightweight?: boolean }
  /** 键鼠批量动作：宿主注入器在一次进程/一次 IPC 内顺序执行，省去逐条 spawn 开销 */
  | { kind: "batch"; actions: ComputerAction[] };

/** 把动作翻译成现有 PowerShell / SSH helper 调用（兼容层） */
export function actionToPs(
  action: ComputerAction,
): { script: ComputerScriptName; payload: Record<string, unknown> } {
  switch (action.kind) {
    case "foreground":
      return { script: "observe.ps1", payload: { action: "foreground" } };
    case "screenshot":
      return {
        script: "capture.ps1",
        payload: {
          outPath: action.outPath,
          ...(action.region ? { region: action.region } : {}),
          scale: action.scale,
          ...(action.maxEdge !== undefined ? { maxEdge: action.maxEdge } : {}),
        },
      };
    case "snapshot":
      return {
        script: "observe.ps1",
        payload: {
          action: "snapshot",
          maxDepth: action.maxDepth,
          maxNodes: action.maxNodes,
          ...(action.handle !== undefined ? { handle: action.handle } : {}),
        },
      };
    case "listWindows":
      return { script: "observe.ps1", payload: { action: "windows" } };
    case "cursor":
      return { script: "input.ps1", payload: { action: "getpos" } };
    case "wait":
      return {
        script: "observe.ps1",
        payload: { action: "wait", ...action.condition, timeoutMs: action.timeoutMs },
      };
    case "click":
      return {
        script: "input.ps1",
        payload: { action: "click", coordinate: action.coordinate, action2: action.action2 },
      };
    case "type":
      return {
        script: "input.ps1",
        payload: {
          action: "type",
          text: action.text,
          sendEnter: action.sendEnter,
          typingIntervalMs: action.typingIntervalMs,
        },
      };
    case "keypress":
      return { script: "input.ps1", payload: { action: "keypress", keys: action.keys } };
    case "keyDown":
      return { script: "input.ps1", payload: { action: "keydown", keys: action.keys } };
    case "keyUp":
      return { script: "input.ps1", payload: { action: "keyup", keys: action.keys } };
    case "mouseDown":
      return {
        script: "input.ps1",
        payload: { action: "mousedown", coordinate: action.coordinate, button: action.button },
      };
    case "mouseUp":
      return {
        script: "input.ps1",
        payload: { action: "mouseup", coordinate: action.coordinate, button: action.button },
      };
    case "scroll":
      return {
        script: "input.ps1",
        payload: {
          action: "scroll",
          coordinate: action.coordinate,
          direction: action.direction,
          clicks: action.clicks,
        },
      };
    case "drag":
      return {
        script: "input.ps1",
        payload: { action: "drag", from: action.from, to: action.to, holdKeys: action.holdKeys },
      };
    case "moveMouse":
      return { script: "input.ps1", payload: { action: "move", coordinate: action.coordinate } };
    case "control":
      return {
        script: "observe.ps1",
        payload: {
          action: "act",
          kind: action.op,
          locator: action.locator,
          requireForeground: action.requireForeground,
          ...(action.value !== undefined ? { value: action.value } : {}),
        },
      };
    case "window":
      return {
        script: "observe.ps1",
        payload: {
          action: "window",
          kind: action.op,
          handle: action.handle,
          ...(action.rect ? { rect: action.rect } : {}),
        },
      };
    case "probe":
      return {
        script: "observe.ps1",
        payload: {
          action: "probe",
          stateDir: action.stateDir,
          ...(action.lightweight ? { lightweight: true } : {}),
        },
      };
    case "batch":
      // batch 由宿主注入器直接消费，不走 PowerShell/SSH 兼容层。
      throw new Error("batch 动作不能经 actionToPs 执行");
  }
}

/** 新后端可原生实现 execute；旧后端回落到 runPs，保持现有行为 */
export async function executeComputerAction(
  backend: ComputerBackend,
  action: ComputerAction,
  options?: RunPsOptions,
): Promise<PsResult> {
  if (backend.execute) return await backend.execute(action, options);
  const { script, payload } = actionToPs(action);
  return await backend.runPs(script, payload, options);
}

export interface GuardPayload {
  hotkey?: string;
  message?: string;
  hint?: string;
  timeoutMs?: number;
  /** 是否显示可见提示条；false 时仅保留热键/超时守护窗口 */
  visible?: boolean;
}

/**
 * 宿主提供的键鼠注入入口。桌面端由 Electron 主进程（有 TCC 辅助功能授权）代理执行，
 * 绕开 utilityProcess 子进程 CGEvent 被系统静默丢弃 / osascript 报 1002 的限制。
 * 返回 null 表示未处理，后端回退到兼容路径。
 */
export interface ComputerInputControl {
  invoke(action: ComputerAction, options?: RunPsOptions): Promise<PsResult | null>;
}

/** 远程桌面实时流的参数 */
export interface ComputerLiveConfig {
  scale: number;
  fps: number;
  quality: number;
  /** 编码方式；缺省 jpeg（图像帧），h264/vp8 为 WebCodecs 视频流 */
  codec?: ComputerLiveCodec;
}

export interface ComputerLiveFrame {
  data: Buffer;
  meta: ComputerFrameMeta;
}

export interface ComputerLiveStreamHandlers {
  onFrame(frame: ComputerLiveFrame): void;
  onError(error: Error): void;
  onClose(): void;
}

/**
 * 常驻的实时桌面流：后端进程持续采集画面并对输入立即生效。
 * 输入事件已由 live-stream 映射层校验并编码，后端实现只负责与工作进程交互。
 */
export interface ComputerLiveStream {
  sendInput(event: ComputerInputEvent): void;
  /** 把本机剪贴板文本同步到远端（仅远端 Linux 后端实现） */
  setClipboard?(text: string): void;
  configure(config: Partial<ComputerLiveConfig>): void;
  close(): void;
}

export interface ComputerBackend {
  readonly platform: string;
  readonly supported: boolean;
  /** 本地（Windows 后端）或远端 SSH 主机上的 Linux 桌面 */
  readonly target?: "local" | "remote";
  readonly stateDir: string;
  runPs(
    script: ComputerScriptName,
    payload: Record<string, unknown>,
    options?: RunPsOptions,
  ): Promise<PsResult>;
  /** 平台无关动作入口；新平台后端实现此方法 */
  execute?(action: ComputerAction, options?: RunPsOptions): Promise<PsResult>;
  /** 一次连接执行多条动作（远端 SSH 后端用 batch 子命令省往返）
   *  结果里的 imageBase64/imageMime 由工具层直接构造视觉输入，不经过本地文件 */
  executeBatch?(actions: ComputerAction[], options?: RunPsOptions): Promise<PsResult[]>;
  /** 打开常驻实时流；不支持或平台不可用时抛错 */
  openLiveStream?(
    config: ComputerLiveConfig,
    handlers: ComputerLiveStreamHandlers,
  ): Promise<ComputerLiveStream>;
  ensureGuard(payload?: GuardPayload): Promise<boolean>;
  stopGuard(options?: { hard?: boolean }): Promise<{ killed: boolean; hard: boolean }>;
  guardState(): Promise<{
    running: boolean;
    pid?: number;
    stopped: boolean;
    stateDir: string;
    /** 远端 Linux 桌面当前是否锁屏（仅远端目标查询成功时提供） */
    sessionLocked?: boolean;
  }>;
  isStopped(): Promise<boolean>;
  stopReason(): Promise<ComputerStopReason | null>;
  requestStop(reason?: string): Promise<void>;
  clearStop(): Promise<void>;
  /** 用户真实键鼠接管检测；返回 true 时 runtime 丢弃在途动作 */
  userInterrupt?(): Promise<boolean>;
}

/**
 * 把内联脚本写到状态目录后再执行。
 * Windows PowerShell 5.1 对无 BOM 的文件按 ANSI 解码，脚本里的中文会乱码，因此补 UTF-8 BOM。
 */
function scriptPathFor(
  stateDir: string,
  name: keyof typeof SCRIPTS,
): string {
  const source = SCRIPTS[name];
  const dir = computerPaths(stateDir).scripts;
  mkdirSync(dir, { recursive: true });
  const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);
  const file = join(dir, `${name.replace(/\.ps1$/, "")}-${hash}.ps1`);
  if (!existsSync(file)) writeFileSync(file, "\ufeff" + source, "utf8");
  return file;
}

/** 把某个内联脚本写到状态目录并返回路径（live 常驻进程与 guard 共用） */
export function prepareComputerScript(
  stateDir: string,
  name: "live.ps1" | "guard.ps1",
): string {
  return scriptPathFor(stateDir, name);
}

function runPsFor(platform: string, stateDir: string) {
  return (
    scriptName: ComputerScriptName,
    payload: Record<string, unknown>,
    { timeoutMs = 25000, signal }: RunPsOptions = {},
  ): Promise<PsResult> =>
    new Promise<PsResult>((resolve, reject) => {
      if (platform !== "win32") {
        reject(
          new ComputerError(
            "COMPUTER_UNSUPPORTED",
            `本机电脑操作仅支持 Windows（当前平台 ${platform}）；远端 Linux 桌面需将 Bot 工作区设为 SSH 远端连接`,
          ),
        );
        return;
      }
      if (signal?.aborted) {
        reject(new ComputerError("COMPUTER_FAILED", "电脑操作已取消"));
        return;
      }
      let scriptPath: string;
      try {
        scriptPath = scriptPathFor(stateDir, scriptName);
      } catch (error) {
        reject(
          new ComputerError(
            "COMPUTER_FAILED",
            `无法准备电脑操作脚本：${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }
      const encoded = Buffer.from(JSON.stringify(payload ?? {}), "utf8").toString("base64");
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(
          "powershell.exe",
          ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Json", encoded],
          { windowsHide: true },
        );
      } catch (error) {
        reject(
          new ComputerError(
            "COMPUTER_FAILED",
            `无法启动 PowerShell：${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        return;
      }

      let out = "";
      let err = "";
      let settled = false;
      let timer: NodeJS.Timeout | undefined;

      const settleOk = (value: PsResult): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      const settleErr = (error: ComputerError): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        reject(error);
      };
      const killChild = (): void => {
        try {
          child.kill();
        } catch {
          // 进程可能已退出
        }
      };

      timer = setTimeout(() => {
        killChild();
        settleErr(new ComputerError("TIMEOUT", `电脑操作执行超时（${timeoutMs}ms）`));
      }, timeoutMs);
      signal?.addEventListener(
        "abort",
        () => {
          killChild();
          settleErr(new ComputerError("COMPUTER_FAILED", "电脑操作已取消"));
        },
        { once: true },
      );

      child.stdout?.on("data", (chunk) => {
        out += String(chunk);
      });
      child.stderr?.on("data", (chunk) => {
        err += String(chunk);
      });
      child.on("error", (error) => {
        settleErr(new ComputerError("COMPUTER_FAILED", `无法启动 PowerShell：${error.message}`));
      });
      child.on("close", (code) => {
        if (settled) return;
        const lines = out
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        for (let index = lines.length - 1; index >= 0; index -= 1) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(lines[index] ?? "");
          } catch {
            continue;
          }
          if (
            parsed &&
            typeof parsed === "object" &&
            typeof (parsed as { ok?: unknown }).ok === "boolean"
          ) {
            const result = parsed as PsResult;
            if (result.ok) {
              settleOk(result);
              return;
            }
            const message =
              typeof result.error === "string" && result.error
                ? result.error
                : "PowerShell 执行失败";
            settleErr(new ComputerError("COMPUTER_FAILED", `电脑操作执行失败：${message}`));
            return;
          }
        }
        const detail = err.trim();
        settleErr(
          new ComputerError(
            "COMPUTER_FAILED",
            `电脑操作脚本 ${scriptName} 失败（退出码 ${code ?? "?"}）` +
              (detail ? `：${detail.slice(0, 300)}` : "（无输出）"),
          ),
        );
      });
      try {
        child.stdin?.end();
      } catch {
        // 忽略
      }
    });
}

function ensureGuardFor(platform: string, stateDir: string, payload: GuardPayload = {}): boolean {
  if (platform !== "win32") return false;
  const state = readGuardState(stateDir);
  // 已急停时不重启：用户要求结束，下次接管需要重新批准
  if (state.stopped) return false;
  if (state.running) return true;
  // WPF 启动需要一点时间，连续两次调用通过短锁只拉起一个提示条进程
  try {
    const paths = computerPaths(stateDir);
    const startedAt = existsSync(paths.lock) ? statSync(paths.lock).mtimeMs : 0;
    if (Date.now() - startedAt < GUARD_LOCK_MS) return true;
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(paths.lock, String(Date.now()), "utf8");
  } catch {
    // 抢锁失败也继续尝试启动，提示条本身是可选的
  }
  clearComputerStop(stateDir);
  let scriptPath: string;
  try {
    scriptPath = scriptPathFor(stateDir, "guard.ps1");
  } catch {
    return false;
  }
  const encoded = Buffer.from(JSON.stringify({ ...payload, stateDir }), "utf8").toString(
    "base64",
  );
  try {
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath, "-Json", encoded],
      // detached 在 Windows 上是 DETACHED_PROCESS，会导致 PowerShell 立即退出；保持 attached
      { windowsHide: true, detached: false, stdio: "ignore" },
    );
    child.on("error", () => undefined);
    child.unref();
  } catch {
    return false;
  }
  return true;
}

function stopGuardFor(
  stateDir: string,
  { hard = false }: { hard?: boolean } = {},
): { killed: boolean; hard: boolean } {
  let killed = false;
  try {
    const raw = readFileSync(computerPaths(stateDir).pidFile, "utf8").trim();
    const pid = Number(raw);
    // SIGTERM 在 Windows 上由 Node 映射为终止该进程
    if (Number.isFinite(pid) && pid > 0) {
      try {
        process.kill(pid);
        killed = true;
      } catch {
        // 提示条进程已经退出
      }
    }
  } catch {
    // 没有 pid 文件
  }
  clearGuardFiles(stateDir);
  // hard 写急停标记：后续调用拒绝，直到 /computer 恢复；否则只收提示条、保留批准
  if (hard) requestComputerStop(stateDir, "tool");
  else clearComputerStop(stateDir);
  return { killed, hard };
}

/** 输入动作完成后到截图的最短间隔：常驻进程把「点击→截图」压到几毫秒，需留出界面重绘时间避免读到旧帧 */
const INPUT_SETTLE_MS = 150;
const WIN_WORKER_IDLE_MS = 300_000;
const WIN_WORKER_INPUT_KINDS = new Set<ComputerAction["kind"]>([
  "click",
  "type",
  "keypress",
  "keyDown",
  "keyUp",
  "mouseDown",
  "mouseUp",
  "scroll",
  "drag",
  "control",
  "window",
]);
/** 这些观测动作依赖界面刷新：刚执行过输入动作时先让 UI 短暂 settle 再读，避免拿到旧画面/旧控件树 */
const WIN_WORKER_SETTLE_KINDS = new Set<ComputerAction["kind"]>([
  "screenshot",
  "snapshot",
  "listWindows",
  "foreground",
]);
/** 需要把拟人化速度倍数下发给 Windows worker 的键鼠动作 */
const WIN_WORKER_SPEED_KINDS = new Set<ComputerAction["kind"]>([
  "click",
  "type",
  "keypress",
  "keyDown",
  "keyUp",
  "mouseDown",
  "mouseUp",
  "scroll",
  "drag",
  "moveMouse",
]);

interface WinWorkerJob {
  payload: Record<string, unknown>;
  resolve: (value: PsResult) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
  settled: boolean;
  sent: boolean;
}

/**
 * Windows 常驻 PowerShell 工作进程：启动一次、编译一次 Win32 桥接，之后逐条复用。
 * 之前每个键鼠/截图动作都要独立 spawn powershell.exe（~0.8s 启动）+ Add-Type（~0.2s），
 * 常驻后单动作降到几十毫秒；空闲超时自动退出，硬停止时整批打断。
 */
function createWinWorker(getScriptPath: () => string) {
  let child: ReturnType<typeof spawn> | undefined;
  let stdoutBuf = "";
  let stderrTail = "";
  let queue: WinWorkerJob[] = [];
  let inflight: WinWorkerJob | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  let disposed = false;

  const clearIdle = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };
  const cleanupJob = (job: WinWorkerJob): void => {
    if (job.timer) {
      clearTimeout(job.timer);
      job.timer = undefined;
    }
    if (job.signal && job.onAbort) {
      job.signal.removeEventListener("abort", job.onAbort);
      job.onAbort = undefined;
    }
  };
  const settle = (job: WinWorkerJob, error: Error | null, value?: PsResult): void => {
    if (job.settled) return;
    job.settled = true;
    cleanupJob(job);
    if (error) job.reject(error);
    else job.resolve(value as PsResult);
  };
  const stopProcess = (): void => {
    clearIdle();
    const current = child;
    child = undefined;
    stdoutBuf = "";
    if (!current) return;
    try {
      current.stdin?.end();
    } catch {
      // 进程可能已退出
    }
    try {
      current.kill();
    } catch {
      // 进程可能已退出
    }
  };
  const scheduleIdle = (): void => {
    clearIdle();
    if (!child || disposed || inflight || queue.length > 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = undefined;
      if (!inflight && queue.length === 0) stopProcess();
    }, WIN_WORKER_IDLE_MS);
    idleTimer.unref?.();
  };
  const handleResponse = (line: string): void => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { ok?: unknown }).ok !== "boolean") {
      return;
    }
    const result = parsed as PsResult;
    const job = inflight;
    inflight = undefined;
    if (job) {
      if (result.ok) settle(job, null, result);
      else {
        const detail = typeof result.error === "string" && result.error ? result.error : "未知错误";
        settle(job, new ComputerError("COMPUTER_FAILED", `电脑操作执行失败：${detail}`));
      }
    }
    pump();
    scheduleIdle();
  };
  const startProcess = (): void => {
    const scriptPath = getScriptPath();
    stderrTail = "";
    stdoutBuf = "";
    const proc = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
      { windowsHide: true },
    );
    child = proc;
    proc.stdout?.setEncoding("utf8");
    proc.stderr?.setEncoding("utf8");
    // stdio 管道默认保持事件循环活跃；unref 后没有在途请求时宿主/测试进程可正常退出，
    // 在途请求仍由各自的超时定时器保持存活。stdin 关闭后 worker 读到 EOF 自行退出。
    const unrefStream = (stream: { unref?: () => void } | null | undefined): void => {
      try {
        stream?.unref?.();
      } catch {
        // 某些平台/版本没有 unref
      }
    };
    unrefStream(proc.stdin as unknown as { unref?: () => void } | null);
    unrefStream(proc.stdout as unknown as { unref?: () => void } | null);
    unrefStream(proc.stderr as unknown as { unref?: () => void } | null);
    proc.stdin?.on("error", () => undefined);
    proc.stdout?.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      for (;;) {
        const index = stdoutBuf.indexOf("\n");
        if (index < 0) break;
        const line = stdoutBuf.slice(0, index).trim();
        stdoutBuf = stdoutBuf.slice(index + 1);
        if (line) handleResponse(line);
      }
    });
    proc.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    const die = (message: string): void => {
      if (child !== proc) return;
      child = undefined;
      stdoutBuf = "";
      const job = inflight;
      inflight = undefined;
      if (job) settle(job, new ComputerError("COMPUTER_FAILED", message));
      pump();
    };
    proc.on("error", (error) => die(`无法启动 PowerShell 工作进程：${error.message}`));
    proc.on("close", (code) => {
      const detail = stderrTail.trim();
      die(
        `PowerShell 工作进程已退出（退出码 ${code ?? "?"}）` +
          (detail ? `：${detail.slice(0, 300)}` : ""),
      );
    });
    // 不阻止宿主进程退出；stdin 关闭后 worker 读到 EOF 自行结束
    proc.unref();
  };
  function pump(): void {
    if (disposed || inflight) return;
    while (queue.length > 0) {
      const job = queue[0]!;
      if (job.settled) {
        queue.shift();
        continue;
      }
      if (!child) {
        try {
          startProcess();
        } catch (error) {
          queue.shift();
          settle(
            job,
            new ComputerError(
              "COMPUTER_FAILED",
              `无法准备 PowerShell 工作进程：${error instanceof Error ? error.message : String(error)}`,
            ),
          );
          continue;
        }
      }
      queue.shift();
      inflight = job;
      job.sent = true;
      const line = Buffer.from(JSON.stringify(job.payload), "utf8").toString("base64") + "\n";
      try {
        child!.stdin?.write(line);
      } catch (error) {
        inflight = undefined;
        settle(
          job,
          new ComputerError(
            "COMPUTER_FAILED",
            `写入工作进程失败：${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        stopProcess();
        continue;
      }
      return;
    }
    scheduleIdle();
  }
  const request = (payload: Record<string, unknown>, options?: RunPsOptions): Promise<PsResult> =>
    new Promise<PsResult>((resolve, reject) => {
      if (disposed) {
        reject(new ComputerError("COMPUTER_FAILED", "电脑操作工作进程已关闭"));
        return;
      }
      if (options?.signal?.aborted) {
        reject(new ComputerError("COMPUTER_FAILED", "电脑操作已取消"));
        return;
      }
      const timeoutMs = options?.timeoutMs ?? 25000;
      const job: WinWorkerJob = {
        payload,
        resolve,
        reject,
        signal: options?.signal,
        settled: false,
        sent: false,
      };
      job.timer = setTimeout(() => {
        if (job.settled) return;
        const timeoutError = new ComputerError("TIMEOUT", `电脑操作执行超时（${timeoutMs}ms）`);
        if (inflight === job) {
          settle(job, timeoutError);
          inflight = undefined;
          stopProcess();
          pump();
        } else {
          const index = queue.indexOf(job);
          if (index >= 0) queue.splice(index, 1);
          settle(job, timeoutError);
        }
      }, timeoutMs);
      if (options?.signal) {
        job.onAbort = () => {
          if (job.settled) return;
          const cancelError = new ComputerError("COMPUTER_FAILED", "电脑操作已取消");
          if (inflight === job) {
            settle(job, cancelError);
            inflight = undefined;
            stopProcess();
            pump();
          } else {
            const index = queue.indexOf(job);
            if (index >= 0) queue.splice(index, 1);
            settle(job, cancelError);
          }
        };
        options.signal.addEventListener("abort", job.onAbort, { once: true });
      }
      queue.push(job);
      pump();
    });
  /** 打断在途与排队动作并杀掉工作进程；后续请求仍会按需重新启动新进程 */
  const terminate = (reason = "电脑操作已停止"): void => {
    clearIdle();
    const error = new ComputerError("COMPUTER_FAILED", reason);
    const job = inflight;
    inflight = undefined;
    if (job) settle(job, error);
    for (const queued of queue) settle(queued, error);
    queue = [];
    stopProcess();
  };
  const dispose = (): void => {
    disposed = true;
    terminate("电脑操作工作进程已关闭");
  };
  return { request, terminate, dispose };
}

export function createComputerBackend(
  options: { stateDir?: string; platform?: string } = {},
): ComputerBackend {
  const stateDir = options.stateDir ?? defaultComputerStateDir();
  const platform = options.platform ?? process.platform;
  const runPs = runPsFor(platform, stateDir);
  const worker =
    platform === "win32" ? createWinWorker(() => scriptPathFor(stateDir, "worker.ps1")) : undefined;
  let lastInputAt = 0;
  const waitWithSignal = (ms: number, signal?: AbortSignal): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ComputerError("COMPUTER_FAILED", "电脑操作已取消"));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = (): void => {
        clearTimeout(timer);
        reject(new ComputerError("COMPUTER_FAILED", "电脑操作已取消"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  const workerPayload = (action: ComputerAction): Record<string, unknown> | null => {
    switch (action.kind) {
      case "foreground":
        return { action: "foreground" };
      case "cursor":
        return { action: "getpos" };
      case "listWindows":
        return { action: "windows" };
      case "snapshot":
        return {
          action: "snapshot",
          maxDepth: action.maxDepth,
          maxNodes: action.maxNodes,
          ...(action.handle !== undefined ? { handle: action.handle } : {}),
        };
      case "control":
        return {
          action: "act",
          kind: action.op,
          locator: action.locator,
          requireForeground: action.requireForeground,
          ...(action.value !== undefined ? { value: action.value } : {}),
        };
      case "wait":
        return { action: "wait", ...action.condition, timeoutMs: action.timeoutMs };
      case "screenshot":
        return {
          action: "screenshot",
          outPath: action.outPath,
          scale: action.scale,
          ...(action.region ? { region: action.region } : {}),
          ...(action.maxEdge !== undefined ? { maxEdge: action.maxEdge } : {}),
        };
      case "click":
        return { action: "click", coordinate: action.coordinate, action2: action.action2 };
      case "type":
        return {
          action: "type",
          text: action.text,
          sendEnter: action.sendEnter,
          typingIntervalMs: action.typingIntervalMs,
        };
      case "keypress":
        return { action: "keypress", keys: action.keys };
      case "keyDown":
        return { action: "keydown", keys: action.keys };
      case "keyUp":
        return { action: "keyup", keys: action.keys };
      case "mouseDown":
        return { action: "mousedown", coordinate: action.coordinate, button: action.button };
      case "mouseUp":
        return { action: "mouseup", coordinate: action.coordinate, button: action.button };
      case "scroll":
        return {
          action: "scroll",
          coordinate: action.coordinate,
          direction: action.direction,
          clicks: action.clicks,
        };
      case "drag":
        return { action: "drag", from: action.from, to: action.to, holdKeys: action.holdKeys };
      case "moveMouse":
        return { action: "move", coordinate: action.coordinate };
      case "window":
        return {
          action: "window",
          kind: action.op,
          handle: action.handle,
          ...(action.rect ? { rect: action.rect } : {}),
        };
      default:
        return null;
    }
  };
  const execute = async (action: ComputerAction, o?: RunPsOptions): Promise<PsResult> => {
    if (worker) {
      const payload = workerPayload(action);
      if (payload) {
        if (WIN_WORKER_SETTLE_KINDS.has(action.kind) && lastInputAt > 0) {
          const remaining = INPUT_SETTLE_MS - (Date.now() - lastInputAt);
          if (remaining > 0) await waitWithSignal(remaining, o?.signal);
        }
        const speed =
          WIN_WORKER_SPEED_KINDS.has(action.kind) &&
          typeof o?.inputSpeed === "number" &&
          Number.isFinite(o.inputSpeed)
            ? { inputSpeed: o.inputSpeed }
            : {};
        const result = await worker.request({ ...payload, ...speed }, o);
        if (WIN_WORKER_INPUT_KINDS.has(action.kind)) lastInputAt = Date.now();
        return result;
      }
    }
    const translated = actionToPs(action);
    return await runPs(translated.script, translated.payload, o);
  };
  const inputMonitor =
    platform === "win32"
      ? createWindowsInputMonitor({
          agentBusy: () => true,
          onKill: () => requestComputerStop(stateDir, "hotkey"),
        })
      : undefined;
  return {
    platform,
    supported: platform === "win32",
    target: "local",
    stateDir,
    runPs,
    execute,
    async openLiveStream(config, handlers) {
      if (platform !== "win32") {
        throw new ComputerError(
          "COMPUTER_UNSUPPORTED",
          `本机实时桌面仅支持 Windows（当前平台 ${platform}）；远端 Linux 桌面需将 Bot 工作区设为 SSH 远端连接`,
        );
      }
      let scriptPath: string;
      try {
        scriptPath = prepareComputerScript(stateDir, "live.ps1");
      } catch (error) {
        throw new ComputerError(
          "COMPUTER_FAILED",
          `无法准备实时桌面脚本：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      const encoded = Buffer.from(JSON.stringify(config), "utf8").toString("base64");
      return createLiveProcessStream({
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
          scriptPath,
          "-Config",
          encoded,
        ],
        config,
        handlers,
      });
    },
    ensureGuard: async (payload) => ensureGuardFor(platform, stateDir, payload),
    stopGuard: async (opts) => {
      if (opts?.hard) worker?.terminate("电脑操作已硬停止");
      return stopGuardFor(stateDir, opts);
    },
    guardState: async () => readGuardState(stateDir),
    isStopped: async () => isComputerStopped(stateDir),
    stopReason: async () => readComputerStopReason(stateDir),
    requestStop: async (reason = "agent") => requestComputerStop(stateDir, reason),
    clearStop: async () => clearComputerStop(stateDir),
    userInterrupt: inputMonitor ? async () => await inputMonitor.userInterrupt() : undefined,
  };
}

let sharedBackend: ComputerBackend | undefined;

/** 宿主进程共享的后端（状态目录取默认值） */
export function getComputerBackend(): ComputerBackend {
  if (!sharedBackend) sharedBackend = createComputerBackend();
  return sharedBackend;
}

/** 仅供测试：重置共享后端，使下一次调用按当前环境变量与平台重新创建 */
export function resetComputerBackendForTest(): void {
  sharedBackend = undefined;
}
