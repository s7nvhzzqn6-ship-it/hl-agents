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

export class FakeProvider implements Provider {
  readonly id = "fake";
  private readonly turns: ProviderEvent[][];
  private readonly scriptedMaintenance: boolean;

  constructor(turns: ProviderEvent[][], options: { scriptedMaintenance?: boolean } = {}) {
    this.turns = turns.map((turn) => [...turn]);
    this.scriptedMaintenance = options.scriptedMaintenance === true;
  }

  async *complete(request?: CompletionRequest): AsyncIterable<ProviderEvent> {
    // 跨 Bot 委托的结论浓缩调用：不消耗脚本 turn
    const system = request?.messages[0]?.role === "system" ? request.messages[0].content : "";
    if (system.includes("fact proposals")) {
      yield { type: "text", delta: '{"facts":[]}' };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (system.includes("跨 Bot 委托")) {
      yield { type: "text", delta: "委托结论：已完成" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    if (isBackgroundMaintenancePrompt(system) && !this.scriptedMaintenance) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const turn = this.turns.shift();
    if (!turn) throw new Error("FakeProvider: no scripted turn left");
    for (const event of turn) yield event;
  }
}
