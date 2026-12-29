/**
 * Gateway 生命周期：命名 onStart/onStop 钩子、顺序启动/逆序停止、错误隔离与超时。
 */
import type { LogSink, StructuredLogger } from "./observability.ts";

export type LifecyclePhase = "idle" | "starting" | "ready" | "stopping" | "stopped" | "failed";
export type LifecycleHookPhase = "start" | "stop";
export type LifecycleHookFn = () => void | Promise<void>;

export interface LifecycleHookOptions {
  /** 单钩子超时毫秒数；0 表示不超时；未设置使用 Lifecycle 默认值 */
  timeoutMs?: number;
}

export interface LifecycleHook {
  readonly name: string;
  readonly fn: LifecycleHookFn;
  readonly timeoutMs?: number;
}

export interface LifecycleFailure {
  readonly hook: string;
  readonly phase: LifecycleHookPhase;
  readonly error: unknown;
  readonly timedOut: boolean;
}

export class LifecycleError extends Error {
  readonly phase: LifecycleHookPhase;
  readonly failures: readonly LifecycleFailure[];

  constructor(phase: LifecycleHookPhase, failures: readonly LifecycleFailure[]) {
    const detail = failures
      .map((failure) => `${failure.hook}: ${failure.error instanceof Error ? failure.error.message : String(failure.error)}`)
      .join("; ");
    super(`Lifecycle ${phase} failed (${failures.length} hook${failures.length === 1 ? "" : "s"}): ${detail}`);
    this.name = "LifecycleError";
    this.phase = phase;
    this.failures = failures;
  }
}

export interface LifecycleOptions {
  /** 钩子默认超时（毫秒）；默认 10s，0 表示默认不超时 */
  defaultTimeoutMs?: number;
  logger?: StructuredLogger | LogSink;
}

class HookTimeoutError extends Error {
  constructor(name: string, timeoutMs: number) {
    super(`Hook "${name}" timed out after ${timeoutMs}ms`);
    this.name = "HookTimeoutError";
  }
}

async function runWithTimeout(
  name: string,
  fn: LifecycleHookFn,
  timeoutMs: number,
): Promise<void> {
  if (timeoutMs <= 0) {
    await fn();
    return;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(fn),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new HookTimeoutError(name, timeoutMs)), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function emitLifecycleError(
  logger: StructuredLogger | LogSink | undefined,
  failure: LifecycleFailure,
): void {
  if (!logger) return;
  const message = failure.error instanceof Error ? failure.error.message : String(failure.error);
  const fields = {
    hook: failure.hook,
    phase: failure.phase,
    timedOut: failure.timedOut,
    error: message,
  };
  const maybeStructured = logger as Partial<StructuredLogger>;
  if (typeof maybeStructured.error === "function") {
    maybeStructured.error("gateway.lifecycle.hook_failed", fields);
  } else {
    logger({ event: "gateway.lifecycle.hook_failed", ...fields });
  }
}

export class Lifecycle {
  private readonly defaultTimeoutMs: number;
  private readonly logger?: StructuredLogger | LogSink;
  private readonly startHooks: LifecycleHook[] = [];
  private readonly stopHooks: LifecycleHook[] = [];
  private readonly startNames = new Set<string>();
  private readonly stopNames = new Set<string>();
  private unnamedStart = 0;
  private unnamedStop = 0;
  private currentPhase: LifecyclePhase = "idle";
  private currentFailures: LifecycleFailure[] = [];

  constructor(options: LifecycleOptions = {}) {
    this.defaultTimeoutMs = Math.max(0, options.defaultTimeoutMs ?? 10_000);
    this.logger = options.logger;
  }

  get phase(): LifecyclePhase {
    return this.currentPhase;
  }

  /** phase 的别名 */
  get state(): LifecyclePhase {
    return this.currentPhase;
  }

  /** 是否已就绪（启动完成且未停止/失败） */
  get ready(): boolean {
    return this.currentPhase === "ready";
  }

  isReady(): boolean {
    return this.ready;
  }

  /** 最近一次 start/stop 收集到的失败钩子（错误隔离后仍全部执行） */
  get failures(): readonly LifecycleFailure[] {
    return [...this.currentFailures];
  }

  recentFailures(): readonly LifecycleFailure[] {
    return this.failures;
  }

  hookNames(): { start: readonly string[]; stop: readonly string[] } {
    return {
      start: this.startHooks.map((hook) => hook.name),
      stop: this.stopHooks.map((hook) => hook.name),
    };
  }

  onStart(name: string, fn: LifecycleHookFn, options?: LifecycleHookOptions): this;
  onStart(fn: LifecycleHookFn, options?: LifecycleHookOptions & { name?: string }): this;
  onStart(
    nameOrFn: string | LifecycleHookFn,
    fnOrOptions?: LifecycleHookFn | (LifecycleHookOptions & { name?: string }),
    options?: LifecycleHookOptions,
  ): this {
    const { name, fn, hookOptions } = normalizeHookArgs(
      "start",
      nameOrFn,
      fnOrOptions,
      options,
      () => `start-${++this.unnamedStart}`,
    );
    if (this.startNames.has(name)) throw new Error(`Lifecycle start hook already registered: ${name}`);
    this.startNames.add(name);
    this.startHooks.push({ name, fn, ...(hookOptions.timeoutMs !== undefined ? { timeoutMs: hookOptions.timeoutMs } : {}) });
    return this;
  }

  onStop(name: string, fn: LifecycleHookFn, options?: LifecycleHookOptions): this;
  onStop(fn: LifecycleHookFn, options?: LifecycleHookOptions & { name?: string }): this;
  onStop(
    nameOrFn: string | LifecycleHookFn,
    fnOrOptions?: LifecycleHookFn | (LifecycleHookOptions & { name?: string }),
    options?: LifecycleHookOptions,
  ): this {
    const { name, fn, hookOptions } = normalizeHookArgs(
      "stop",
      nameOrFn,
      fnOrOptions,
      options,
      () => `stop-${++this.unnamedStop}`,
    );
    if (this.stopNames.has(name)) throw new Error(`Lifecycle stop hook already registered: ${name}`);
    this.stopNames.add(name);
    this.stopHooks.push({ name, fn, ...(hookOptions.timeoutMs !== undefined ? { timeoutMs: hookOptions.timeoutMs } : {}) });
    return this;
  }

  registerStart(name: string, fn: LifecycleHookFn, options?: LifecycleHookOptions): this {
    return this.onStart(name, fn, options);
  }

  registerStop(name: string, fn: LifecycleHookFn, options?: LifecycleHookOptions): this {
    return this.onStop(name, fn, options);
  }

  /** 按注册顺序执行全部 onStart 钩子；单个失败/超时不影响后续钩子，全部结束后抛出 LifecycleError。 */
  async start(): Promise<void> {
    if (this.currentPhase === "ready") return;
    if (this.currentPhase === "starting") throw new Error("Lifecycle is already starting");
    if (this.currentPhase === "stopping") throw new Error("Lifecycle is stopping");
    this.currentPhase = "starting";
    this.currentFailures = [];
    const failures: LifecycleFailure[] = [];
    for (const hook of this.startHooks) {
      const failure = await this.runHook("start", hook);
      if (failure) {
        failures.push(failure);
        emitLifecycleError(this.logger, failure);
      }
    }
    this.currentFailures = failures;
    if (failures.length > 0) {
      this.currentPhase = "failed";
      throw new LifecycleError("start", failures);
    }
    this.currentPhase = "ready";
  }

  /** 按注册逆序执行全部 onStop 钩子；单个失败/超时不影响后续钩子，全部结束后抛出 LifecycleError。 */
  async stop(): Promise<void> {
    if (this.currentPhase === "stopped") return;
    if (this.currentPhase === "stopping") throw new Error("Lifecycle is already stopping");
    if (this.currentPhase === "starting") throw new Error("Cannot stop while starting");
    this.currentPhase = "stopping";
    this.currentFailures = [];
    const failures: LifecycleFailure[] = [];
    for (let index = this.stopHooks.length - 1; index >= 0; index -= 1) {
      const hook = this.stopHooks[index]!;
      const failure = await this.runHook("stop", hook);
      if (failure) {
        failures.push(failure);
        emitLifecycleError(this.logger, failure);
      }
    }
    this.currentFailures = failures;
    this.currentPhase = "stopped";
    if (failures.length > 0) throw new LifecycleError("stop", failures);
  }

  private async runHook(
    phase: LifecycleHookPhase,
    hook: LifecycleHook,
  ): Promise<LifecycleFailure | null> {
    const timeoutMs = hook.timeoutMs ?? this.defaultTimeoutMs;
    try {
      await runWithTimeout(hook.name, hook.fn, timeoutMs);
      return null;
    } catch (error) {
      return {
        hook: hook.name,
        phase,
        error,
        timedOut: error instanceof HookTimeoutError,
      };
    }
  }
}

function normalizeHookArgs(
  phase: LifecycleHookPhase,
  nameOrFn: string | LifecycleHookFn,
  fnOrOptions: LifecycleHookFn | (LifecycleHookOptions & { name?: string }) | undefined,
  options: LifecycleHookOptions | undefined,
  nextUnnamed: () => string,
): { name: string; fn: LifecycleHookFn; hookOptions: LifecycleHookOptions } {
  if (typeof nameOrFn === "string") {
    if (typeof fnOrOptions !== "function") {
      throw new TypeError(`Lifecycle ${phase} hook "${nameOrFn}" requires a function`);
    }
    const name = nameOrFn.trim();
    if (!name) throw new TypeError("Lifecycle hook name must be non-empty");
    return { name, fn: fnOrOptions, hookOptions: options ?? {} };
  }
  if (typeof nameOrFn !== "function") {
    throw new TypeError("Lifecycle hook requires a function");
  }
  const extra = (fnOrOptions ?? {}) as LifecycleHookOptions & { name?: string };
  const name = typeof extra.name === "string" && extra.name.trim() ? extra.name.trim() : nextUnnamed();
  return {
    name,
    fn: nameOrFn,
    hookOptions: extra.timeoutMs !== undefined ? { timeoutMs: extra.timeoutMs } : {},
  };
}
