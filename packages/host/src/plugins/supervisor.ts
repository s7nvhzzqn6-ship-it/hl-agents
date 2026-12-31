import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import {
  PLUGIN_METHODS,
  type PluginEvent,
  type PluginRuntimeStatus,
  type PluginToolResult,
} from "@hl/plugin-sdk";

export interface SupervisedPluginSpec {
  id: string;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  allowedTools?: string[];
  allowedUiApi?: string[];
  toolTimeoutMs?: number;
  uiTimeoutMs?: number;
}

export interface PluginSupervisorOptions {
  pluginDataRoot: string;
  logger?: (event: Record<string, unknown>) => void;
  onEvent?: (pluginId: string, event: PluginEvent) => void;
  onStatus?: (pluginId: string, status: PluginRuntimeStatus, error?: string) => void;
  startTimeoutMs?: number;
  toolTimeoutMs?: number;
  uiTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  crashWindowMs?: number;
  maxCrashes?: number;
  maxConcurrent?: number;
  maxQueue?: number;
  maxEventBytes?: number;
  maxEventRatePerSec?: number;
  restartBackoffMs?: number[];
  killGraceMs?: number;
  stableResetMs?: number;
  /** 空闲自动停止阈值（毫秒；0 关闭），默认 60_000 */
  idleTimeoutMs?: number;
  /** UI 会话租约 TTL（毫秒），默认 30_000 */
  leaseTtlMs?: number;
  config?: Record<string, unknown>;
}

export class PluginSupervisorError extends Error {
  readonly code: string;
  readonly retryable: boolean;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "PluginSupervisorError";
    this.code = code;
    this.retryable = retryable;
  }
}

const PROTOCOL_VERSION = 1;
const MAX_PROTOCOL_LINE_BYTES = 4 * 1024 * 1024;
const MAX_LOG_LINES = 500;
const MAX_LOG_BYTES = 256 * 1024;
const MAX_TOOL_TIMEOUT_MS = 120_000;
const MAX_UI_TIMEOUT_MS = 30_000;
const SHUTDOWN_WAIT_MS = 3_000;

type KillIntent = "none" | "stop" | "crash" | "failed" | "restart";

interface PendingRequest {
  id: number;
  kind: "initialize" | "ping" | "tool" | "ui" | "shutdown";
  cs: ChildState;
  timer: NodeJS.Timeout | null;
  settled: boolean;
  slot?: CallSlot;
  resolve: (value: unknown) => void;
  reject: (error: PluginSupervisorError) => void;
}

interface CallSlot {
  kind: "tool" | "ui";
  name: string;
  params: unknown;
  timeoutMs: number;
  state: "queued" | "sent" | "settled";
  done: boolean;
  timer: NodeJS.Timeout | null;
  pending: PendingRequest | null;
  resolve: (value: unknown) => void;
  reject: (error: PluginSupervisorError) => void;
}

interface ChildState {
  generation: number;
  child: ChildProcess;
  alive: boolean;
  gone: boolean;
  killIntent: KillIntent;
  killReason?: string;
  stdoutBuf: string;
  stderrBuf: string;
  pending: Map<number, PendingRequest>;
  nextId: number;
  heartbeatInterval: NodeJS.Timeout | null;
  heartbeatInFlight: boolean;
  forceKillTimer: NodeJS.Timeout | null;
  exited: Promise<void>;
  resolveExit: () => void;
}

interface LogRing {
  lines: string[];
  bytes: number;
}

interface Runtime {
  spec: SupervisedPluginSpec;
  dataDir: string;
  status: PluginRuntimeStatus;
  lastError?: string;
  logs: LogRing;
  childState: ChildState | null;
  generation: number;
  lifecycleToken: number;
  startInFlight: boolean;
  startPromise: Promise<void> | null;
  waiters: Set<() => void>;
  restartTimer: NodeJS.Timeout | null;
  stableTimer: NodeJS.Timeout | null;
  queue: CallSlot[];
  activeCount: number;
  stopping: boolean;
  removed: boolean;
  crashTimestamps: number[];
  consecutiveCrashes: number;
  eventTokens: number;
  eventRefillAt: number;
  leases: Map<string, NodeJS.Timeout>;
  stoppedReason?: "idle" | "manual";
  lastActivityAt?: number;
  idleTimer: NodeJS.Timeout | null;
  stopPromise: Promise<void> | null;
}

interface ResolvedOptions {
  pluginDataRoot: string;
  logger?: (event: Record<string, unknown>) => void;
  onEvent?: (pluginId: string, event: PluginEvent) => void;
  onStatus?: (pluginId: string, status: PluginRuntimeStatus, error?: string) => void;
  startTimeoutMs: number;
  toolTimeoutMs: number;
  uiTimeoutMs: number;
  heartbeatIntervalMs: number;
  heartbeatTimeoutMs: number;
  crashWindowMs: number;
  maxCrashes: number;
  maxConcurrent: number;
  maxQueue: number;
  maxEventBytes: number;
  maxEventRatePerSec: number;
  restartBackoffMs: number[];
  killGraceMs: number;
  stableResetMs: number;
  idleTimeoutMs: number;
  leaseTtlMs: number;
  config: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function positiveNumber(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
  return value;
}

function nonNegativeNumber(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function boundedTimeout(value: unknown, fallback: number, cap: number): number {
  const raw = positiveNumber(value, fallback);
  return Math.max(1, Math.min(raw, cap));
}

function nonNegativeInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function positiveInt(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.floor(value));
}

function sanitizeBackoff(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0) return [500, 1000, 2000, 5000];
  return value.map((item) =>
    typeof item === "number" && Number.isFinite(item) && item >= 0 ? Math.floor(item) : 500,
  );
}

function createLogRing(): LogRing {
  return { lines: [], bytes: 0 };
}

function pushLog(ring: LogRing, line: string): void {
  if (!line) return;
  ring.lines.push(line);
  ring.bytes += Buffer.byteLength(line, "utf8") + 1;
  while (ring.lines.length > MAX_LOG_LINES || ring.bytes > MAX_LOG_BYTES) {
    const removed = ring.lines.shift();
    if (removed === undefined) break;
    ring.bytes -= Buffer.byteLength(removed, "utf8") + 1;
    if (ring.bytes < 0) ring.bytes = 0;
  }
}

function validateInitializeResult(
  spec: SupervisedPluginSpec,
  raw: unknown,
): { ok: true } | { ok: false; message: string } {
  if (!isRecord(raw)) return { ok: false, message: "initialize 结果无效：result 不是对象" };
  if (raw.protocolVersion !== PROTOCOL_VERSION) {
    return {
      ok: false,
      message: `initialize 结果无效：protocolVersion 必须为 ${PROTOCOL_VERSION}，实际为 ${String(raw.protocolVersion)}`,
    };
  }
  if (!Array.isArray(raw.tools) || !raw.tools.every((item) => typeof item === "string")) {
    return { ok: false, message: "initialize 结果无效：tools 必须是字符串数组" };
  }
  if (!Array.isArray(raw.uiApi) || !raw.uiApi.every((item) => typeof item === "string")) {
    return { ok: false, message: "initialize 结果无效：uiApi 必须是字符串数组" };
  }
  if (spec.allowedTools) {
    const allowed = new Set(spec.allowedTools);
    const extra = raw.tools.filter((tool) => !allowed.has(tool as string));
    if (extra.length > 0) {
      return {
        ok: false,
        message: `initialize 结果无效：tools 包含未授权（not allowed）工具：${extra.join(", ")}`,
      };
    }
  }
  if (spec.allowedUiApi) {
    const allowed = new Set(spec.allowedUiApi);
    const extra = raw.uiApi.filter((method) => !allowed.has(method as string));
    if (extra.length > 0) {
      return {
        ok: false,
        message: `initialize 结果无效：uiApi 包含未授权（not allowed）UI 方法：${extra.join(", ")}`,
      };
    }
  }
  return { ok: true };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export class PluginSupervisor {
  private readonly options: ResolvedOptions;
  private readonly plugins = new Map<string, Runtime>();

  constructor(options: PluginSupervisorOptions) {
    this.options = {
      pluginDataRoot: options.pluginDataRoot,
      logger: options.logger,
      onEvent: options.onEvent,
      onStatus: options.onStatus,
      startTimeoutMs: positiveNumber(options.startTimeoutMs, 10_000),
      toolTimeoutMs: boundedTimeout(options.toolTimeoutMs, 30_000, MAX_TOOL_TIMEOUT_MS),
      uiTimeoutMs: boundedTimeout(options.uiTimeoutMs, 10_000, MAX_UI_TIMEOUT_MS),
      heartbeatIntervalMs: positiveNumber(options.heartbeatIntervalMs, 15_000),
      heartbeatTimeoutMs: positiveNumber(options.heartbeatTimeoutMs, 5_000),
      crashWindowMs: positiveNumber(options.crashWindowMs, 60_000),
      maxCrashes: positiveInt(options.maxCrashes, 3),
      maxConcurrent: positiveInt(options.maxConcurrent, 4),
      maxQueue: nonNegativeInt(options.maxQueue, 32),
      maxEventBytes: nonNegativeInt(options.maxEventBytes, 65_536),
      maxEventRatePerSec:
        typeof options.maxEventRatePerSec === "number" &&
        Number.isFinite(options.maxEventRatePerSec) &&
        options.maxEventRatePerSec >= 0
          ? options.maxEventRatePerSec
          : 100,
      restartBackoffMs: sanitizeBackoff(options.restartBackoffMs),
      killGraceMs: positiveNumber(options.killGraceMs, 2_000),
      stableResetMs: positiveNumber(options.stableResetMs, 60_000),
      idleTimeoutMs:
        options.idleTimeoutMs === undefined
          ? 60_000
          : nonNegativeNumber(options.idleTimeoutMs, 60_000),
      leaseTtlMs: positiveNumber(options.leaseTtlMs, 30_000),
      config: options.config ?? {},
    };
  }

  register(spec: SupervisedPluginSpec): void {
    if (this.plugins.has(spec.id)) {
      throw new Error(`plugin already registered: ${spec.id}`);
    }
    const cloned: SupervisedPluginSpec = {
      ...spec,
      args: spec.args ? [...spec.args] : undefined,
      env: spec.env ? { ...spec.env } : undefined,
      allowedTools: spec.allowedTools ? [...spec.allowedTools] : undefined,
      allowedUiApi: spec.allowedUiApi ? [...spec.allowedUiApi] : undefined,
    };
    const now = Date.now();
    const runtime: Runtime = {
      spec: cloned,
      dataDir: path.join(this.options.pluginDataRoot, spec.id),
      status: "stopped",
      lastError: undefined,
      logs: createLogRing(),
      childState: null,
      generation: 0,
      lifecycleToken: 0,
      startInFlight: false,
      startPromise: null,
      waiters: new Set(),
      restartTimer: null,
      stableTimer: null,
      queue: [],
      activeCount: 0,
      stopping: false,
      removed: false,
      crashTimestamps: [],
      consecutiveCrashes: 0,
      eventTokens: Math.max(1, this.options.maxEventRatePerSec),
      eventRefillAt: now,
      leases: new Map(),
      stoppedReason: undefined,
      lastActivityAt: undefined,
      idleTimer: null,
      stopPromise: null,
    };
    this.plugins.set(spec.id, runtime);
  }

  async unregister(id: string): Promise<void> {
    const rt = this.plugins.get(id);
    if (!rt) return;
    await this.stopRuntime(rt, undefined);
    rt.removed = true;
    this.plugins.delete(id);
    this.notifyState(rt);
  }

  has(id: string): boolean {
    return this.plugins.has(id);
  }

  status(id: string): PluginRuntimeStatus {
    return this.plugins.get(id)?.status ?? "stopped";
  }

  error(id: string): string | undefined {
    return this.plugins.get(id)?.lastError;
  }

  async stop(id: string, reason: "idle" | "manual"): Promise<void> {
    const rt = this.plugins.get(id);
    if (!rt) {
      throw new PluginSupervisorError("PLUGIN_UNKNOWN", `未知插件：${id}`, false);
    }
    if (rt.stopPromise) {
      await rt.stopPromise;
      return;
    }
    rt.stopPromise = this.stopRuntime(rt, reason).finally(() => {
      rt.stopPromise = null;
    });
    await rt.stopPromise;
  }

  acquireLease(id: string): { leaseId: string; ttlMs: number } {
    const rt = this.plugins.get(id);
    if (!rt) {
      throw new PluginSupervisorError("PLUGIN_UNKNOWN", `未知插件：${id}`, false);
    }
    const leaseId = randomUUID();
    this.armLeaseTimer(rt, leaseId);
    this.markActivityStart(rt);
    return { leaseId, ttlMs: this.options.leaseTtlMs };
  }

  renewLease(id: string, leaseId: string): boolean {
    const rt = this.plugins.get(id);
    if (!rt) return false;
    const existing = rt.leases.get(leaseId);
    if (!existing) return false;
    clearTimeout(existing);
    rt.leases.delete(leaseId);
    this.armLeaseTimer(rt, leaseId);
    this.markActivityStart(rt);
    return true;
  }

  releaseLease(id: string, leaseId: string): boolean {
    const rt = this.plugins.get(id);
    if (!rt) return false;
    const timer = rt.leases.get(leaseId);
    if (!timer) return false;
    clearTimeout(timer);
    rt.leases.delete(leaseId);
    rt.lastActivityAt = Date.now();
    this.scheduleIdleTimer(rt);
    return true;
  }

  leaseCount(id: string): number {
    return this.plugins.get(id)?.leases.size ?? 0;
  }

  stats(id: string): {
    status: PluginRuntimeStatus;
    error?: string;
    stoppedReason?: "idle" | "manual";
    pid?: number;
    lastActivityAt?: number;
    idleTimeoutMs: number;
  } {
    const rt = this.plugins.get(id);
    if (!rt) {
      throw new PluginSupervisorError("PLUGIN_UNKNOWN", `未知插件：${id}`, false);
    }
    const cs = rt.childState;
    const pid =
      cs &&
      !cs.gone &&
      cs.alive &&
      cs.child.pid !== undefined &&
      rt.status !== "stopped" &&
      rt.status !== "failed"
        ? cs.child.pid
        : undefined;
    return {
      status: rt.status,
      ...(rt.lastError ? { error: rt.lastError } : {}),
      ...(rt.stoppedReason ? { stoppedReason: rt.stoppedReason } : {}),
      ...(pid !== undefined ? { pid } : {}),
      ...(rt.lastActivityAt !== undefined ? { lastActivityAt: rt.lastActivityAt } : {}),
      idleTimeoutMs: this.options.idleTimeoutMs,
    };
  }

  async ensureStarted(id: string): Promise<void> {
    const rt = this.plugins.get(id);
    if (!rt) {
      throw new PluginSupervisorError("PLUGIN_UNKNOWN", `未知插件：${id}`, false);
    }
    await this.ensureStartedRuntime(rt);
    if (rt.status === "ready") {
      rt.lastActivityAt = Date.now();
      this.scheduleIdleTimer(rt);
    }
  }

  async callTool(
    id: string,
    tool: string,
    args: Record<string, unknown>,
  ): Promise<PluginToolResult> {
    const rt = this.plugins.get(id);
    if (!rt) {
      return this.toolFailure("PLUGIN_UNKNOWN", `未知插件：${id}`, false);
    }
    if (rt.spec.allowedTools && !rt.spec.allowedTools.includes(tool)) {
      return this.toolFailure(
        "PLUGIN_METHOD_NOT_ALLOWED",
        `插件 ${id} 未授权工具：${tool}`,
        false,
      );
    }
    this.markActivityStart(rt);
    try {
      const timeoutMs = this.timeoutFor(rt.spec.toolTimeoutMs, this.options.toolTimeoutMs, MAX_TOOL_TIMEOUT_MS);
      let raw: unknown;
      try {
        raw = await this.invoke(rt, "tool", tool, args ?? {}, timeoutMs);
      } catch (error) {
        const e = this.normalizeError(error);
        if (e.code === "PLUGIN_RPC_ERROR") {
          return this.toolFailure("PLUGIN_TOOL_ERROR", e.message, false);
        }
        return this.toolFailure(e.code, e.message, e.retryable);
      }
      if (!isRecord(raw) || typeof raw.content !== "string" || typeof raw.ok !== "boolean") {
        return this.toolFailure("PLUGIN_BAD_RESPONSE", `插件 ${id} 工具 ${tool} 返回了无效结果`, false);
      }
      if (raw.ok) {
        const result: PluginToolResult = { ok: true, content: raw.content };
        if (isRecord(raw.meta)) result.meta = raw.meta;
        return result;
      }
      const result: PluginToolResult = { ok: false, content: raw.content };
      if (isRecord(raw.meta)) result.meta = raw.meta;
      if (isRecord(raw.error) && typeof raw.error.code === "string" && typeof raw.error.message === "string") {
        result.error = {
          code: raw.error.code,
          message: raw.error.message,
          retryable: raw.error.retryable === true,
        };
      } else {
        result.error = { code: "PLUGIN_TOOL_ERROR", message: raw.content, retryable: false };
      }
      return result;
    } catch (error) {
      const e = this.normalizeError(error);
      return this.toolFailure(e.code, e.message, e.retryable);
    } finally {
      this.finishActivity(rt);
    }
  }

  async callUi(id: string, method: string, params: unknown): Promise<unknown> {
    const rt = this.plugins.get(id);
    if (!rt) {
      throw new PluginSupervisorError("PLUGIN_UNKNOWN", `未知插件：${id}`, false);
    }
    if (rt.spec.allowedUiApi && !rt.spec.allowedUiApi.includes(method)) {
      throw new PluginSupervisorError(
        "PLUGIN_METHOD_NOT_ALLOWED",
        `插件 ${id} 未授权 UI 方法：${method}`,
        false,
      );
    }
    this.markActivityStart(rt);
    try {
      if (rt.status === "failed") {
        throw new PluginSupervisorError(
          "PLUGIN_UNAVAILABLE",
          rt.lastError ?? `插件 ${id} 不可用`,
          true,
        );
      }
      try {
        const timeoutMs = this.timeoutFor(rt.spec.uiTimeoutMs, this.options.uiTimeoutMs, MAX_UI_TIMEOUT_MS);
        return await this.invoke(rt, "ui", method, params, timeoutMs);
      } catch (error) {
        const e = this.normalizeError(error);
        if ((rt.status as PluginRuntimeStatus) === "failed") {
          throw new PluginSupervisorError(
            "PLUGIN_UNAVAILABLE",
            rt.lastError ?? e.message,
            true,
          );
        }
        if (e.code === "PLUGIN_RPC_ERROR") {
          throw new PluginSupervisorError("PLUGIN_UI_ERROR", e.message, false);
        }
        throw e;
      }
    } finally {
      this.finishActivity(rt);
    }
  }

  async restart(id: string): Promise<void> {
    const rt = this.plugins.get(id);
    if (!rt) {
      throw new PluginSupervisorError("PLUGIN_UNKNOWN", `未知插件：${id}`, false);
    }
    rt.stopping = false;
    rt.lifecycleToken += 1;
    this.clearRestartTimer(rt);
    this.clearStableTimer(rt);
    rt.consecutiveCrashes = 0;
    rt.crashTimestamps = [];
    rt.lastError = undefined;
    rt.stoppedReason = undefined;
    this.clearIdleTimer(rt);

    const old = rt.childState;
    const oldStart = rt.startPromise;
    this.setStatus(rt, "restarting");
    if (old) {
      old.killIntent = "restart";
      old.killReason = "manual restart";
      old.alive = false;
      this.clearChildTimers(old);
      this.rejectAllWork(rt, old, () =>
        new PluginSupervisorError("PLUGIN_CRASHED", `插件 ${id} 正在重启`, true),
      );
      this.killProcess(old);
      await this.waitForChildExit(old, this.options.killGraceMs + 1_000);
    }
    if (oldStart) {
      try {
        await oldStart;
      } catch {
        // 旧启动已被取消；继续手动重启
      }
    }
    await this.beginStart(rt);
  }

  getLogs(id: string): string[] {
    const rt = this.plugins.get(id);
    if (!rt) return [];
    return [...rt.logs.lines];
  }

  async shutdownAll(): Promise<void> {
    const runtimes = [...this.plugins.values()];
    await Promise.allSettled(
      runtimes.map((rt) => this.stopRuntime(rt, undefined, SHUTDOWN_WAIT_MS)),
    );
    for (const rt of runtimes) {
      rt.stopping = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 停止 / 租约 / 空闲回收 / 统计
  // ---------------------------------------------------------------------------

  private async stopRuntime(
    rt: Runtime,
    reason: "idle" | "manual" | undefined,
    maxWaitMs?: number,
  ): Promise<void> {
    this.clearRestartTimer(rt);
    this.clearStableTimer(rt);
    this.clearIdleTimer(rt);
    this.clearLeases(rt);
    const cs = rt.childState;
    const busy =
      rt.status !== "stopped" ||
      rt.startInFlight ||
      rt.startPromise !== null ||
      cs !== null;
    if (!busy) {
      if (reason !== undefined && rt.stoppedReason === undefined) {
        rt.stoppedReason = reason;
      }
      return;
    }
    const deadline = maxWaitMs !== undefined ? Date.now() + maxWaitMs : undefined;
    const remainingMs = (): number | undefined =>
      deadline === undefined ? undefined : Math.max(0, deadline - Date.now());
    rt.lifecycleToken += 1;
    rt.stopping = true;
    if (reason !== undefined) rt.stoppedReason = reason;
    const oldStart = rt.startPromise;
    const wasReady =
      rt.status === "ready" &&
      cs !== null &&
      !cs.gone &&
      this.isChildUsable(rt);
    if (cs) {
      this.clearChildTimers(cs);
      this.rejectAllWork(rt, cs, () =>
        new PluginSupervisorError("PLUGIN_UNAVAILABLE", "插件正在停止", true),
      );
    }
    try {
      if (cs && !cs.gone) {
        let shutdownOk = false;
        if (wasReady) {
          const remaining = remainingMs();
          const timeoutMs = Math.max(
            1,
            Math.min(this.options.killGraceMs, 1500, remaining ?? Number.POSITIVE_INFINITY),
          );
          try {
            await this.sendRpc(rt, cs, PLUGIN_METHODS.shutdown, {}, timeoutMs, "shutdown");
            shutdownOk = true;
          } catch {
            shutdownOk = false;
          }
        }
        if (!cs.gone) {
          if (shutdownOk) {
            const remaining = remainingMs();
            const waitMs = Math.min(
              this.options.killGraceMs,
              remaining ?? this.options.killGraceMs,
            );
            if (waitMs > 0) await this.waitForChildExit(cs, waitMs);
          }
          if (!cs.gone) {
            cs.killIntent = "stop";
            cs.killReason = reason ?? "stop";
            cs.alive = false;
            this.killProcess(cs);
            const remaining = remainingMs();
            const killWait = Math.min(
              this.options.killGraceMs + 1_000,
              remaining ?? this.options.killGraceMs + 1_000,
            );
            if (killWait > 0) await this.waitForChildExit(cs, killWait);
          }
        }
      }
      if (oldStart) {
        try {
          await oldStart;
        } catch {
          // 启动已被停止取消
        }
      }
    } finally {
      rt.stopping = false;
      if (!rt.removed) {
        this.setStatus(rt, "stopped");
      }
    }
  }

  private markActivityStart(rt: Runtime): void {
    rt.lastActivityAt = Date.now();
    this.clearIdleTimer(rt);
  }

  private finishActivity(rt: Runtime): void {
    rt.lastActivityAt = Date.now();
    this.scheduleIdleTimer(rt);
  }

  private hasActiveWork(rt: Runtime): boolean {
    return (
      rt.startInFlight ||
      rt.startPromise !== null ||
      rt.activeCount > 0 ||
      rt.queue.length > 0
    );
  }

  private scheduleIdleTimer(rt: Runtime): void {
    this.clearIdleTimer(rt);
    if (rt.removed || rt.stopping || rt.stopPromise) return;
    if (this.options.idleTimeoutMs <= 0) return;
    if (rt.status !== "ready") return;
    if (rt.leases.size > 0) return;
    if (this.hasActiveWork(rt)) return;
    const last = rt.lastActivityAt;
    if (last === undefined) return;
    const delay = Math.max(0, last + this.options.idleTimeoutMs - Date.now());
    const timer = setTimeout(() => {
      rt.idleTimer = null;
      if (rt.removed || rt.stopping || rt.stopPromise) return;
      if (rt.status !== "ready" || !this.isIdle(rt)) {
        this.scheduleIdleTimer(rt);
        return;
      }
      void this.stop(rt.spec.id, "idle").catch((error) => {
        this.log(rt, `空闲停止失败：${errorMessage(error)}`);
      });
    }, delay);
    timer.unref?.();
    rt.idleTimer = timer;
  }

  private isIdle(rt: Runtime): boolean {
    if (this.options.idleTimeoutMs <= 0) return false;
    if (rt.status !== "ready") return false;
    if (rt.leases.size > 0) return false;
    if (this.hasActiveWork(rt)) return false;
    if (rt.lastActivityAt === undefined) return true;
    return Date.now() - rt.lastActivityAt >= this.options.idleTimeoutMs;
  }

  private clearIdleTimer(rt: Runtime): void {
    if (rt.idleTimer) {
      clearTimeout(rt.idleTimer);
      rt.idleTimer = null;
    }
  }

  private armLeaseTimer(rt: Runtime, leaseId: string): void {
    const timer = setTimeout(() => {
      if (!rt.leases.has(leaseId)) return;
      rt.leases.delete(leaseId);
      this.scheduleIdleTimer(rt);
    }, this.options.leaseTtlMs);
    timer.unref?.();
    rt.leases.set(leaseId, timer);
  }

  private clearLeases(rt: Runtime): void {
    for (const timer of rt.leases.values()) {
      clearTimeout(timer);
    }
    rt.leases.clear();
  }

  // ---------------------------------------------------------------------------
  // 生命周期 / 启动
  // ---------------------------------------------------------------------------

  private async ensureStartedRuntime(rt: Runtime): Promise<void> {
    for (;;) {
      if (rt.removed) {
        throw new PluginSupervisorError("PLUGIN_UNKNOWN", `未知插件：${rt.spec.id}`, false);
      }
      if (rt.stopping) {
        throw new PluginSupervisorError(
          "PLUGIN_UNAVAILABLE",
          `插件 ${rt.spec.id} 正在停止`,
          true,
        );
      }
      if (rt.status === "failed") {
        throw new PluginSupervisorError(
          "PLUGIN_UNAVAILABLE",
          rt.lastError ?? `插件 ${rt.spec.id} 不可用`,
          true,
        );
      }
      if (rt.status === "ready" && this.isChildUsable(rt)) return;
      if (rt.status === "stopped" && !rt.stopping && !rt.startInFlight && !rt.restartTimer) {
        try {
          await this.beginStart(rt);
        } catch (error) {
          throw this.normalizeError(error);
        }
        continue;
      }
      if (rt.status === "starting" && rt.startPromise) {
        try {
          await rt.startPromise;
        } catch (error) {
          throw this.normalizeError(error);
        }
        continue;
      }
      await this.waitForStateChange(rt);
    }
  }

  private beginStart(rt: Runtime): Promise<void> {
    if (rt.startPromise) return rt.startPromise;
    if (rt.stopping || rt.removed) {
      return Promise.reject(
        new PluginSupervisorError("PLUGIN_UNAVAILABLE", `插件 ${rt.spec.id} 已停止`, true),
      );
    }
    this.clearRestartTimer(rt);
    this.clearIdleTimer(rt);
    rt.stoppedReason = undefined;
    this.setStatus(rt, "starting");
    rt.startInFlight = true;
    let promise!: Promise<void>;
    promise = this.doStart(rt).finally(() => {
      if (rt.startPromise === promise) rt.startPromise = null;
      rt.startInFlight = false;
      this.notifyState(rt);
    });
    rt.startPromise = promise;
    return promise;
  }

  private async doStart(rt: Runtime): Promise<void> {
    const spec = rt.spec;
    const token = rt.lifecycleToken;
    try {
      await mkdir(rt.dataDir, { recursive: true });
    } catch (error) {
      const message = `无法创建插件数据目录：${errorMessage(error)}`;
      this.setStatus(rt, "failed", message);
      this.log(rt, message);
      throw new PluginSupervisorError("PLUGIN_UNAVAILABLE", message, true);
    }
    if (token !== rt.lifecycleToken || rt.stopping || rt.removed) {
      throw new PluginSupervisorError("PLUGIN_UNAVAILABLE", `插件 ${spec.id} 启动已取消`, true);
    }

    let child: ChildProcess;
    try {
      child = spawn(spec.command, spec.args ?? [], {
        cwd: spec.cwd,
        env: {
          ...process.env,
          ...(spec.env ?? {}),
          HL_PLUGIN_ID: spec.id,
          HL_PLUGIN_DATA_DIR: rt.dataDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      const message = `无法启动插件进程：${errorMessage(error)}`;
      this.setStatus(rt, "failed", message);
      this.log(rt, message);
      throw new PluginSupervisorError("PLUGIN_UNAVAILABLE", message, true);
    }

    const cs = this.createChildState(child, ++rt.generation);
    rt.childState = cs;
    this.attachChild(rt, cs);

    let raw: unknown;
    try {
      raw = await this.sendRpc(
        rt,
        cs,
        "initialize",
        {
          protocolVersion: PROTOCOL_VERSION,
          pluginId: spec.id,
          dataDir: rt.dataDir,
          config: this.options.config,
        },
        this.options.startTimeoutMs,
        "initialize",
      );
    } catch (error) {
      const e = this.normalizeError(error);
      if (e.code === "PLUGIN_TIMEOUT") {
        const message = `插件 ${spec.id} 初始化超时（initialize timeout，${this.options.startTimeoutMs}ms）`;
        const failure = new PluginSupervisorError("PLUGIN_TIMEOUT", message, true);
        await this.failChild(rt, cs, message, failure);
        throw failure;
      }
      if (e.code === "PLUGIN_RPC_ERROR") {
        const message = `插件 ${spec.id} 初始化失败：${e.message}`;
        const failure = new PluginSupervisorError("PLUGIN_BAD_RESPONSE", message, false);
        await this.failChild(rt, cs, message, failure);
        throw failure;
      }
      throw e;
    }
    if (
      token !== rt.lifecycleToken ||
      rt.stopping ||
      rt.removed ||
      rt.childState !== cs ||
      cs.gone ||
      cs.killIntent !== "none"
    ) {
      throw new PluginSupervisorError("PLUGIN_CRASHED", `插件 ${spec.id} 启动过程中被终止`, true);
    }

    const validation = validateInitializeResult(spec, raw);
    if (!validation.ok) {
      const failure = new PluginSupervisorError("PLUGIN_BAD_RESPONSE", validation.message, false);
      await this.failChild(rt, cs, validation.message, failure);
      throw failure;
    }

    rt.stoppedReason = undefined;
    rt.lastActivityAt = Date.now();
    this.setStatus(rt, "ready");
    this.startHeartbeat(rt, cs);
    this.scheduleStableReset(rt);
    this.scheduleIdleTimer(rt);
    this.notifyState(rt);
  }

  private async failChild(
    rt: Runtime,
    cs: ChildState,
    message: string,
    failure: PluginSupervisorError,
  ): Promise<void> {
    if (!cs.gone) {
      cs.killIntent = "failed";
      cs.killReason = message;
      cs.alive = false;
      this.clearChildTimers(cs);
      this.clearStableTimer(rt);
      this.setStatus(rt, "failed", message);
      this.log(rt, message);
      this.rejectAllWork(rt, cs, () => failure);
      this.killProcess(cs);
      await this.waitForChildExit(cs, this.options.killGraceMs + 1_000);
    } else {
      this.setStatus(rt, "failed", message);
    }
    this.notifyState(rt);
  }

  private isChildUsable(rt: Runtime): boolean {
    const cs = rt.childState;
    if (!cs) return false;
    if (!cs.alive || cs.gone || cs.killIntent !== "none") return false;
    if (cs.child.exitCode !== null || cs.child.signalCode !== null) return false;
    return true;
  }

  private createChildState(child: ChildProcess, generation: number): ChildState {
    let resolveExit!: () => void;
    const exited = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });
    return {
      generation,
      child,
      alive: true,
      gone: false,
      killIntent: "none",
      killReason: undefined,
      stdoutBuf: "",
      stderrBuf: "",
      pending: new Map(),
      nextId: 0,
      heartbeatInterval: null,
      heartbeatInFlight: false,
      forceKillTimer: null,
      exited,
      resolveExit,
    };
  }

  private attachChild(rt: Runtime, cs: ChildState): void {
    const child = cs.child;
    child.stdin?.on("error", () => {
      // 管道关闭/EPIPE：忽略，由 exit/error 事件统一处理
    });
    child.stdout?.on("error", () => {
      // 忽略流错误
    });
    child.stderr?.on("error", () => {
      // 忽略流错误
    });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (chunk: string) => {
      if (cs.gone) return;
      cs.stdoutBuf += chunk;
      if (
        cs.stdoutBuf.indexOf("\n") < 0 &&
        Buffer.byteLength(cs.stdoutBuf, "utf8") > MAX_PROTOCOL_LINE_BYTES
      ) {
        this.protocolViolation(rt, cs, "stdout line exceeds 4MB");
        cs.stdoutBuf = "";
        return;
      }
      let index = cs.stdoutBuf.indexOf("\n");
      while (index >= 0) {
        const line = cs.stdoutBuf.slice(0, index);
        cs.stdoutBuf = cs.stdoutBuf.slice(index + 1);
        if (cs.gone || cs.killIntent !== "none" || rt.childState !== cs) return;
        if (Buffer.byteLength(line, "utf8") > MAX_PROTOCOL_LINE_BYTES) {
          this.protocolViolation(rt, cs, "stdout line exceeds 4MB");
          return;
        }
        this.handleStdoutLine(rt, cs, line);
        if (cs.gone || cs.killIntent !== "none" || rt.childState !== cs) return;
        index = cs.stdoutBuf.indexOf("\n");
      }
      if (Buffer.byteLength(cs.stdoutBuf, "utf8") > MAX_PROTOCOL_LINE_BYTES) {
        this.protocolViolation(rt, cs, "stdout line exceeds 4MB");
        cs.stdoutBuf = "";
      }
    });

    child.stderr?.on("data", (chunk: string) => {
      cs.stderrBuf += chunk;
      let index = cs.stderrBuf.indexOf("\n");
      while (index >= 0) {
        let line = cs.stderrBuf.slice(0, index);
        cs.stderrBuf = cs.stderrBuf.slice(index + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line.length > 0) pushLog(rt.logs, line);
        index = cs.stderrBuf.indexOf("\n");
      }
      // 防止无换行超长 stderr 无限累积
      if (Buffer.byteLength(cs.stderrBuf, "utf8") > 64 * 1024) {
        pushLog(rt.logs, cs.stderrBuf);
        cs.stderrBuf = "";
      }
    });

    const onGone = (reason: string): void => {
      this.handleChildGone(rt, cs, reason);
    };
    child.once("error", (error) => onGone(`进程错误：${errorMessage(error)}`));
    child.once("exit", (code, signal) => {
      onGone(
        signal
          ? `进程被信号 ${signal} 终止`
          : `进程退出（code=${code === null ? "null" : String(code)}）`,
      );
    });
    child.once("close", (code, signal) => {
      onGone(
        signal
          ? `进程被信号 ${signal} 终止`
          : `进程退出（code=${code === null ? "null" : String(code)}）`,
      );
    });
  }

  // ---------------------------------------------------------------------------
  // 协议处理
  // ---------------------------------------------------------------------------

  private handleStdoutLine(rt: Runtime, cs: ChildState, line: string): void {
    const text = line.trim();
    if (!text) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      const preview = text.length > 500 ? `${text.slice(0, 500)}...` : text;
      this.log(rt, `non-JSON stdout: ${preview}`);
      return;
    }
    if (!isRecord(parsed) || parsed.jsonrpc !== "2.0") {
      this.protocolViolation(rt, cs, "invalid JSON-RPC message");
      return;
    }
    if ("method" in parsed) {
      if ("id" in parsed) {
        this.protocolViolation(rt, cs, "unexpected request from plugin");
        return;
      }
      if (parsed.method === "event") {
        this.handleEvent(rt, parsed.params);
        return;
      }
      this.protocolViolation(rt, cs, `unexpected notification method: ${String(parsed.method)}`);
      return;
    }
    if (!("id" in parsed) || !("result" in parsed || "error" in parsed)) {
      this.protocolViolation(rt, cs, "invalid JSON-RPC response");
      return;
    }
    const hasResult = "result" in parsed;
    const hasError = "error" in parsed;
    if (hasResult === hasError) {
      this.protocolViolation(rt, cs, "response contains both result and error");
      return;
    }
    const id = parsed.id;
    if (typeof id !== "number" && typeof id !== "string") {
      this.protocolViolation(rt, cs, "invalid response id");
      return;
    }
    const pending = typeof id === "number" ? cs.pending.get(id) : undefined;
    if (!pending) {
      this.protocolViolation(rt, cs, `unexpected response id: ${String(id)}`);
      return;
    }
    if (hasError) {
      const error = parsed.error;
      if (!isRecord(error) || typeof error.message !== "string") {
        this.protocolViolation(rt, cs, "invalid JSON-RPC error response");
        return;
      }
      let dataCode: string | undefined;
      if (isRecord(error.data)) {
        const rawCode = error.data.code;
        if (typeof rawCode === "string" && rawCode.trim().length > 0) dataCode = rawCode;
      }
      this.rejectPending(
        cs,
        pending,
        new PluginSupervisorError(dataCode ?? "PLUGIN_RPC_ERROR", error.message, false),
      );
      return;
    }
    this.resolvePending(cs, pending, parsed.result);
  }

  private handleEvent(rt: Runtime, params: unknown): void {
    if (!isRecord(params) || typeof params.type !== "string" || params.type.length === 0) {
      this.log(rt, "丢弃事件：缺少非空字符串 type");
      return;
    }
    const type = params.type;
    const payload = params.payload;
    let bytes = 0;
    try {
      const serialized = JSON.stringify(payload);
      bytes = serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
    } catch {
      this.log(rt, `丢弃事件 ${type}：payload 无法序列化`);
      return;
    }
    if (bytes > this.options.maxEventBytes) {
      this.log(rt, `丢弃事件 ${type}：payload 过大（${bytes} bytes）`);
      return;
    }
    const now = Date.now();
    const rate = this.options.maxEventRatePerSec;
    const capacity = Math.max(1, rate);
    const elapsedMs = Math.max(0, now - rt.eventRefillAt);
    rt.eventTokens = Math.min(capacity, rt.eventTokens + (elapsedMs / 1000) * rate);
    rt.eventRefillAt = now;
    if (rt.eventTokens < 1) {
      this.log(rt, `丢弃事件 ${type}：超过速率限制`);
      return;
    }
    rt.eventTokens -= 1;
    if (this.options.onEvent) {
      try {
        this.options.onEvent(rt.spec.id, { type, payload });
      } catch (error) {
        this.log(rt, `onEvent 回调异常：${errorMessage(error)}`);
      }
    }
  }

  private protocolViolation(rt: Runtime, cs: ChildState, reason: string): void {
    if (cs.gone || cs.killIntent !== "none" || rt.stopping) return;
    this.log(rt, `invalid protocol: ${reason}`);
    this.initiateCrashKill(rt, cs, reason);
  }

  private sendRpc(
    rt: Runtime,
    cs: ChildState,
    method: string,
    params: unknown,
    timeoutMs: number,
    kind: PendingRequest["kind"],
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (cs.gone || cs.killIntent !== "none") {
        reject(new PluginSupervisorError("PLUGIN_CRASHED", `插件 ${rt.spec.id} 进程不可用`, true));
        return;
      }
      const id = ++cs.nextId;
      const pending: PendingRequest = {
        id,
        kind,
        cs,
        timer: null,
        settled: false,
        resolve,
        reject,
      };
      pending.timer = setTimeout(() => {
        if (pending.settled) return;
        pending.settled = true;
        cs.pending.delete(id);
        pending.timer = null;
        reject(
          new PluginSupervisorError(
            "PLUGIN_TIMEOUT",
            `插件 ${rt.spec.id} 的 ${method} 请求超时（${timeoutMs}ms）`,
            true,
          ),
        );
      }, timeoutMs);
      cs.pending.set(id, pending);
      const ok = this.writeMessage(cs, { jsonrpc: "2.0", id, method, params });
      if (!ok) {
        if (!pending.settled) {
          pending.settled = true;
          cs.pending.delete(id);
          if (pending.timer) {
            clearTimeout(pending.timer);
            pending.timer = null;
          }
          reject(
            new PluginSupervisorError("PLUGIN_CRASHED", `插件 ${rt.spec.id} 无法接收 ${method}`, true),
          );
        }
        this.initiateCrashKill(rt, cs, "stdin 不可写");
      }
    });
  }

  private resolvePending(cs: ChildState, pending: PendingRequest, result: unknown): void {
    if (pending.settled) return;
    pending.settled = true;
    cs.pending.delete(pending.id);
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.resolve(result);
  }

  private rejectPending(cs: ChildState, pending: PendingRequest, error: PluginSupervisorError): void {
    if (pending.settled) return;
    pending.settled = true;
    cs.pending.delete(pending.id);
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.reject(error);
  }

  private writeMessage(cs: ChildState, message: unknown): boolean {
    const stdin = cs.child.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    let data: string;
    try {
      data = `${JSON.stringify(message)}\n`;
    } catch {
      return false;
    }
    try {
      stdin.write(data, () => {
        // 忽略写入回调中的管道错误
      });
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------------------
  // 调用 / 并发 / 超时
  // ---------------------------------------------------------------------------

  private async invoke(
    rt: Runtime,
    kind: "tool" | "ui",
    name: string,
    params: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    await this.ensureStartedRuntime(rt);
    const cs = rt.childState;
    if (!cs || rt.status !== "ready" || !this.isChildUsable(rt)) {
      throw new PluginSupervisorError("PLUGIN_CRASHED", `插件 ${rt.spec.id} 当前不可用`, true);
    }
    return await new Promise<unknown>((resolve, reject) => {
      const call: CallSlot = {
        kind,
        name,
        params,
        timeoutMs,
        state: "queued",
        done: false,
        timer: null,
        pending: null,
        resolve,
        reject,
      };
      call.timer = setTimeout(() => {
        this.onCallTimeout(rt, cs, call);
      }, timeoutMs);
      if (rt.activeCount < this.options.maxConcurrent) {
        this.dispatchCall(rt, cs, call);
      } else if (rt.queue.length < this.options.maxQueue) {
        rt.queue.push(call);
      } else {
        call.done = true;
        if (call.timer) {
          clearTimeout(call.timer);
          call.timer = null;
        }
        reject(
          new PluginSupervisorError("PLUGIN_QUEUE_FULL", `插件 ${rt.spec.id} 请求队列已满（queue full）`, true),
        );
      }
    });
  }

  private dispatchCall(rt: Runtime, cs: ChildState, call: CallSlot): void {
    if (call.done) return;
    if (cs.gone || !cs.alive || cs.killIntent !== "none" || rt.childState !== cs) {
      this.settleCall(rt, cs, call, {
        ok: false,
        error: new PluginSupervisorError("PLUGIN_CRASHED", `插件 ${rt.spec.id} 进程不可用`, true),
      });
      return;
    }
    const id = ++cs.nextId;
    const pending: PendingRequest = {
      id,
      kind: call.kind,
      cs,
      timer: null,
      settled: false,
      slot: call,
      resolve: (value) => {
        this.settleCall(rt, cs, call, { ok: true, value });
      },
      reject: (error) => {
        this.settleCall(rt, cs, call, { ok: false, error });
      },
    };
    call.pending = pending;
    call.state = "sent";
    rt.activeCount += 1;
    cs.pending.set(id, pending);
    const method = call.kind === "tool" ? "tools/call" : "ui/call";
    const params =
      call.kind === "tool"
        ? { name: call.name, args: call.params }
        : { method: call.name, params: call.params };
    const ok = this.writeMessage(cs, { jsonrpc: "2.0", id, method, params });
    if (!ok) {
      if (!pending.settled) {
        this.rejectPending(
          cs,
          pending,
          new PluginSupervisorError("PLUGIN_CRASHED", `插件 ${rt.spec.id} 无法接收请求`, true),
        );
      }
      this.initiateCrashKill(rt, cs, "stdin 不可写");
    }
  }

  private settleCall(
    rt: Runtime,
    cs: ChildState,
    call: CallSlot,
    outcome: { ok: true; value: unknown } | { ok: false; error: PluginSupervisorError },
    options: { pump?: boolean } = {},
  ): void {
    if (call.done) return;
    call.done = true;
    if (call.timer) {
      clearTimeout(call.timer);
      call.timer = null;
    }
    if (call.pending) {
      const pending = call.pending;
      call.pending = null;
      if (!pending.settled) {
        pending.settled = true;
        cs.pending.delete(pending.id);
        if (pending.timer) {
          clearTimeout(pending.timer);
          pending.timer = null;
        }
      }
    }
    if (call.state === "sent") {
      call.state = "settled";
      rt.activeCount = Math.max(0, rt.activeCount - 1);
    } else if (call.state === "queued") {
      call.state = "settled";
      const index = rt.queue.indexOf(call);
      if (index >= 0) rt.queue.splice(index, 1);
    }
    if (outcome.ok) {
      call.resolve(outcome.value);
    } else {
      call.reject(outcome.error);
    }
    if (options.pump !== false) this.pumpQueue(rt);
  }

  private pumpQueue(rt: Runtime): void {
    if (rt.status !== "ready") return;
    const cs = rt.childState;
    if (!cs || !this.isChildUsable(rt)) return;
    while (rt.activeCount < this.options.maxConcurrent && rt.queue.length > 0) {
      const next = rt.queue.shift();
      if (!next) break;
      if (next.done) continue;
      this.dispatchCall(rt, cs, next);
    }
  }

  private onCallTimeout(rt: Runtime, cs: ChildState, call: CallSlot): void {
    if (call.done) return;
    const label = call.kind === "tool" ? `工具 ${call.name}` : `UI 方法 ${call.name}`;
    const error = new PluginSupervisorError(
      "PLUGIN_TIMEOUT",
      `插件 ${rt.spec.id} 的 ${label} 调用超时（timeout，${call.timeoutMs}ms）`,
      true,
    );
    const shouldKill = rt.childState === cs && !cs.gone && cs.killIntent === "none";
    this.settleCall(rt, cs, call, { ok: false, error }, { pump: false });
    if (shouldKill) {
      this.log(rt, error.message);
      this.initiateCrashKill(rt, cs, "request timeout");
    }
  }

  private timeoutFor(
    specValue: number | undefined,
    optionValue: number,
    cap: number,
  ): number {
    const base =
      typeof specValue === "number" && Number.isFinite(specValue) && specValue > 0
        ? specValue
        : optionValue;
    return Math.max(1, Math.min(base, cap));
  }

  // ---------------------------------------------------------------------------
  // 心跳 / 崩溃 / 重启
  // ---------------------------------------------------------------------------

  private startHeartbeat(rt: Runtime, cs: ChildState): void {
    const intervalMs = Math.max(1, this.options.heartbeatIntervalMs);
    const timeoutMs = Math.max(1, this.options.heartbeatTimeoutMs);
    cs.heartbeatInterval = setInterval(() => {
      if (
        cs.gone ||
        !cs.alive ||
        cs.killIntent !== "none" ||
        rt.childState !== cs ||
        rt.status !== "ready"
      ) {
        return;
      }
      if (cs.heartbeatInFlight) return;
      cs.heartbeatInFlight = true;
      this.sendRpc(rt, cs, "ping", {}, timeoutMs, "ping")
        .then(() => {
          cs.heartbeatInFlight = false;
        })
        .catch((error: unknown) => {
          cs.heartbeatInFlight = false;
          if (rt.stopping || cs.gone || cs.killIntent !== "none" || rt.childState !== cs) return;
          const e = this.normalizeError(error);
          this.log(rt, `插件 ${rt.spec.id} 心跳失败（heartbeat）：${e.message}`);
          this.initiateCrashKill(rt, cs, "heartbeat failed");
        });
    }, intervalMs);
  }

  private scheduleStableReset(rt: Runtime): void {
    this.clearStableTimer(rt);
    rt.stableTimer = setTimeout(() => {
      rt.stableTimer = null;
      rt.crashTimestamps = [];
      rt.consecutiveCrashes = 0;
    }, this.options.stableResetMs);
  }

  private initiateCrashKill(rt: Runtime, cs: ChildState, reason: string): void {
    if (cs.gone) return;
    if (cs.killIntent !== "none") return;
    cs.killIntent = "crash";
    cs.killReason = reason;
    cs.alive = false;
    this.clearChildTimers(cs);
    this.clearStableTimer(rt);
    this.rejectAllWork(rt, cs, () =>
      new PluginSupervisorError("PLUGIN_CRASHED", `插件 ${rt.spec.id} 已中断：${reason}`, true),
    );
    this.killProcess(cs);
  }

  private rejectAllWork(
    rt: Runtime,
    cs: ChildState,
    makeError: () => PluginSupervisorError,
  ): void {
    for (const pending of [...cs.pending.values()]) {
      this.rejectPending(cs, pending, makeError());
    }
    for (const call of [...rt.queue]) {
      if (call.done) continue;
      this.settleCall(rt, cs, call, { ok: false, error: makeError() }, { pump: false });
    }
    rt.queue = [];
    rt.activeCount = 0;
  }

  private handleChildGone(rt: Runtime, cs: ChildState, reason: string): void {
    if (cs.gone) return;
    cs.gone = true;
    cs.alive = false;
    this.clearChildTimers(cs);
    if (cs.stderrBuf.trim().length > 0) {
      pushLog(rt.logs, cs.stderrBuf);
    }
    cs.stderrBuf = "";
    cs.stdoutBuf = "";
    const crashError = () =>
      new PluginSupervisorError("PLUGIN_CRASHED", `插件 ${rt.spec.id} 进程已退出`, true);

    if (rt.childState !== cs) {
      // 过期子进程事件（generation/新进程已接管）：只清理该子进程自身状态
      for (const pending of [...cs.pending.values()]) {
        this.rejectPending(cs, pending, crashError());
      }
      cs.resolveExit();
      return;
    }
    rt.childState = null;
    this.rejectAllWork(rt, cs, crashError);
    cs.resolveExit();

    if (cs.killIntent === "failed") {
      this.notifyState(rt);
      return;
    }
    if (cs.killIntent === "restart") {
      this.notifyState(rt);
      return;
    }
    if (cs.killIntent === "stop" || rt.stopping || rt.removed) {
      if (!rt.removed) this.setStatus(rt, "stopped");
      this.notifyState(rt);
      return;
    }

    // 崩溃路径
    this.clearStableTimer(rt);
    const now = Date.now();
    rt.crashTimestamps = rt.crashTimestamps.filter((ts) => now - ts < this.options.crashWindowMs);
    rt.crashTimestamps.push(now);
    rt.consecutiveCrashes += 1;
    const crashReason = cs.killReason ?? reason;
    this.log(rt, `插件 ${rt.spec.id} 崩溃（crash）：${crashReason}`);

    if (rt.crashTimestamps.length >= this.options.maxCrashes) {
      this.setStatus(
        rt,
        "failed",
        `插件连续崩溃 ${rt.crashTimestamps.length} 次，已停止自动重启`,
      );
      this.notifyState(rt);
      return;
    }

    this.setStatus(rt, "restarting", crashReason);
    const delays = this.options.restartBackoffMs;
    const index = Math.min(Math.max(0, rt.consecutiveCrashes - 1), delays.length - 1);
    const backoffMs = delays[index] ?? 500;
    this.clearRestartTimer(rt);
    rt.restartTimer = setTimeout(() => {
      rt.restartTimer = null;
      if (rt.stopping || rt.removed || rt.status === "failed") return;
      this.beginStart(rt).catch(() => {
        // 启动失败/再次崩溃已由状态机和退出处理反映
      });
    }, backoffMs);
    this.notifyState(rt);
  }

  private killProcess(cs: ChildState): void {
    if (cs.gone) return;
    if (cs.forceKillTimer) return;
    const child = cs.child;
    try {
      child.stdin?.end();
    } catch {
      // 忽略
    }
    if (process.platform === "win32") {
      try {
        child.kill();
      } catch {
        // 忽略
      }
    } else {
      const pid = child.pid;
      if (pid) {
        try {
          process.kill(-pid, "SIGTERM");
        } catch {
          try {
            child.kill("SIGTERM");
          } catch {
            // 忽略
          }
        }
      } else {
        try {
          child.kill("SIGTERM");
        } catch {
          // 忽略
        }
      }
    }
    cs.forceKillTimer = setTimeout(() => {
      cs.forceKillTimer = null;
      if (cs.gone) return;
      if (process.platform === "win32") {
        const pid = child.pid;
        if (pid) {
          try {
            const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            });
            killer.on("error", () => {
              // 忽略
            });
            killer.unref();
          } catch {
            // 忽略
          }
        }
        try {
          child.kill();
        } catch {
          // 忽略
        }
      } else {
        const pid = child.pid;
        if (pid) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // 忽略
            }
          }
        } else {
          try {
            child.kill("SIGKILL");
          } catch {
            // 忽略
          }
        }
      }
    }, this.options.killGraceMs);
  }

  // ---------------------------------------------------------------------------
  // 工具方法
  // ---------------------------------------------------------------------------

  private clearChildTimers(cs: ChildState): void {
    if (cs.heartbeatInterval) {
      clearInterval(cs.heartbeatInterval);
      cs.heartbeatInterval = null;
    }
    cs.heartbeatInFlight = false;
    if (cs.forceKillTimer) {
      clearTimeout(cs.forceKillTimer);
      cs.forceKillTimer = null;
    }
  }

  private clearRestartTimer(rt: Runtime): void {
    if (rt.restartTimer) {
      clearTimeout(rt.restartTimer);
      rt.restartTimer = null;
    }
  }

  private clearStableTimer(rt: Runtime): void {
    if (rt.stableTimer) {
      clearTimeout(rt.stableTimer);
      rt.stableTimer = null;
    }
  }

  private waitForChildExit(cs: ChildState, timeoutMs: number): Promise<void> {
    if (cs.gone) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, timeoutMs);
      cs.exited.then(finish).catch(finish);
    });
  }

  private waitForStateChange(rt: Runtime): Promise<void> {
    return new Promise<void>((resolve) => {
      rt.waiters.add(resolve);
    });
  }

  private notifyState(rt: Runtime): void {
    if (rt.waiters.size === 0) return;
    const waiters = [...rt.waiters];
    rt.waiters.clear();
    for (const resolve of waiters) resolve();
  }

  private setStatus(rt: Runtime, status: PluginRuntimeStatus, error?: string): void {
    const changed = rt.status !== status;
    rt.status = status;
    rt.lastError = error;
    if (status !== "ready") this.clearIdleTimer(rt);
    if (changed) {
      if (this.options.onStatus) {
        try {
          this.options.onStatus(rt.spec.id, status, error);
        } catch {
          // 忽略回调异常
        }
      }
      this.notifyState(rt);
    }
  }

  private log(rt: Runtime, message: string, extra: Record<string, unknown> = {}): void {
    pushLog(rt.logs, message);
    if (!this.options.logger) return;
    try {
      this.options.logger({
        component: "plugin-supervisor",
        pluginId: rt.spec.id,
        level: "warn",
        message,
        ...extra,
      });
    } catch {
      // 忽略 logger 异常
    }
  }

  private toolFailure(code: string, message: string, retryable: boolean): PluginToolResult {
    return {
      ok: false,
      content: message,
      error: { code, message, retryable },
    };
  }

  private normalizeError(error: unknown): PluginSupervisorError {
    if (error instanceof PluginSupervisorError) return error;
    return new PluginSupervisorError(
      "PLUGIN_UNAVAILABLE",
      error instanceof Error ? error.message : String(error),
      true,
    );
  }
}
