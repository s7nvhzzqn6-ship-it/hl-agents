import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";

/** 后台诊断、复盘、记忆整理与主动审核等维护调用默认返回空结果，不消耗脚本回合。 */
export function isBackgroundMaintenancePrompt(system: string): boolean {
  return (
    system.startsWith("你是 Agent 运行诊断员") ||
    system.startsWith("你是任务复盘员") ||
    system.includes("长期记忆整理器") ||
    system.includes("主动审核环节") ||
    system.includes("structured session state") ||
    system.includes("You maintain the long-term summary")
  );
}

/** 非后台维护调用（主 Bot / 私聊助手 / digest 等）都会消耗脚本回合。 */
export function isScriptedTurnPrompt(system: string): boolean {
  return system.trim().length > 0 && !isBackgroundMaintenancePrompt(system);
}

/** 普通文本回合事件（带 done）。 */
export function textReplyEvents(text: string): ProviderEvent[] {
  return [
    { type: "text", delta: text },
    { type: "done", stopReason: "end" },
  ];
}

/** 后台维护调用的默认空回复事件。 */
export function emptyMaintenanceEvents(): ProviderEvent[] {
  return textReplyEvents("{}");
}

export type ScriptedProviderReply = AsyncIterable<ProviderEvent> | Iterable<ProviderEvent>;

export interface ScriptedProviderContext {
  /** 本次请求的 system prompt（messages[0] 为 system 时）。 */
  system: string;
  /** 已消耗的脚本回合数（第一个脚本请求为 0）。 */
  turnIndex: number;
  /** 剩余脚本回合数。 */
  remainingTurns: number;
  /** 是否为会消耗脚本的正常回合（false 表示后台维护调用）。 */
  scripted: boolean;
}

export type ScriptedProviderHandler = (
  request: CompletionRequest,
  context: ScriptedProviderContext,
) =>
  | ScriptedProviderReply
  | null
  | undefined
  | Promise<ScriptedProviderReply | null | undefined>;

export interface ScriptedProviderOptions {
  id?: string;
  /** 脚本回合队列，每个元素对应一次模型调用要输出的事件序列。 */
  turns?: ProviderEvent[][];
  /** 覆盖所有请求的自定义 handler；返回 null/undefined 时回落到默认处理。 */
  handler?: ScriptedProviderHandler;
  /** 后台维护调用（非脚本回合）的自定义 handler；返回 null/undefined 时回落到默认空回复。 */
  maintenanceHandler?: ScriptedProviderHandler;
  /** 脚本回合的自定义 handler；返回 null/undefined 时消费下一段脚本。 */
  turnHandler?: ScriptedProviderHandler;
  /** 默认维护回复文本；函数返回 undefined 表示只输出 done（不带文本）。 */
  maintenanceText?: string | ((request: CompletionRequest, system: string) => string | undefined);
  /** 脚本耗尽时的错误文案，默认包含 provider id。 */
  emptyError?: (context: ScriptedProviderContext) => string;
  /** 每次请求进入时回调，便于断言是否误消耗维护调用。 */
  onRequest?: (request: CompletionRequest, context: ScriptedProviderContext) => void;
}

/**
 * 通用脚本 Provider：
 * - 后台维护提示自动判空（默认回复 "{}"，不消耗脚本回合）；
 * - 可通过 handler / maintenanceHandler / turnHandler 注入自定义处理；
 * - 保留每个脚本回合独立的事件序列。
 */
export class ScriptedProvider implements Provider {
  readonly id: string;
  private readonly turns: ProviderEvent[][];
  private readonly options: ScriptedProviderOptions;
  private consumed = 0;

  constructor(options: ScriptedProviderOptions = {}) {
    this.options = options;
    this.id = options.id ?? "scripted";
    this.turns = (options.turns ?? []).map((turn) => [...turn]);
  }

  get remainingTurns(): number {
    return this.turns.length;
  }

  get consumedTurns(): number {
    return this.consumed;
  }

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const first = request.messages[0];
    const system = first?.role === "system" ? String(first.content) : "";
    const scripted = isScriptedTurnPrompt(system);
    const context: ScriptedProviderContext = {
      system,
      turnIndex: this.consumed,
      remainingTurns: this.turns.length,
      scripted,
    };
    this.options.onRequest?.(request, context);

    const custom = await this.options.handler?.(request, context);
    if (custom != null) {
      yield* custom;
      return;
    }

    if (!scripted) {
      const maintenance = await this.options.maintenanceHandler?.(request, context);
      if (maintenance != null) {
        yield* maintenance;
        return;
      }
      const text =
        typeof this.options.maintenanceText === "function"
          ? this.options.maintenanceText(request, system)
          : (this.options.maintenanceText ?? "{}");
      if (text !== undefined) yield { type: "text", delta: text };
      yield { type: "done", stopReason: "end" };
      return;
    }

    const scriptedReply = await this.options.turnHandler?.(request, context);
    if (scriptedReply != null) {
      yield* scriptedReply;
      return;
    }

    const turn = this.turns.shift();
    if (!turn) {
      const message =
        this.options.emptyError?.(context) ??
        `ScriptedProvider(${this.id}): no scripted turn left`;
      throw new Error(message);
    }
    this.consumed += 1;
    for (const event of turn) yield event;
  }
}

/** 创建通用脚本 Provider 的工厂。 */
export function createScriptedProvider(options: ScriptedProviderOptions = {}): ScriptedProvider {
  return new ScriptedProvider(options);
}
