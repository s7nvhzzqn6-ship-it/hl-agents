import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";

/** 正常对话、运行诊断与任务复盘都会消耗脚本回合；其余后台维护调用不消耗脚本。 */
export function isScriptedTurnPrompt(system: string): boolean {
  return (
    system.startsWith("You are hl") ||
    system.startsWith("你是 Agent 运行诊断员") ||
    system.startsWith("你是任务复盘员")
  );
}

export class FakeProvider implements Provider {
  readonly id = "fake";
  private readonly turns: ProviderEvent[][];

  constructor(turns: ProviderEvent[][]) {
    this.turns = turns.map((turn) => [...turn]);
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
    // 后台记忆整理、事实抽取、主动审核等维护调用不消耗脚本 turn
    if (!isScriptedTurnPrompt(system)) {
      yield { type: "text", delta: "{}" };
      yield { type: "done", stopReason: "end" };
      return;
    }
    const turn = this.turns.shift();
    if (!turn) throw new Error("FakeProvider: no scripted turn left");
    for (const event of turn) yield event;
  }
}
