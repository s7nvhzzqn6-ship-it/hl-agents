import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { emptyMaintenanceEvents, isBackgroundMaintenancePrompt, textReplyEvents } from "./scripted-provider.ts";

export { isBackgroundMaintenancePrompt, isScriptedTurnPrompt } from "./scripted-provider.ts";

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
      yield* textReplyEvents('{"facts":[]}');
      return;
    }
    if (system.includes("跨 Bot 委托")) {
      yield* textReplyEvents("委托结论：已完成");
      return;
    }
    if (isBackgroundMaintenancePrompt(system) && !this.scriptedMaintenance) {
      yield* emptyMaintenanceEvents();
      return;
    }
    const turn = this.turns.shift();
    if (!turn) throw new Error("FakeProvider: no scripted turn left");
    for (const event of turn) yield event;
  }
}
