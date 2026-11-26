import type { Provider, ProviderEvent } from "@hl/ai";

export class FakeProvider implements Provider {
  readonly id = "fake";
  private readonly turns: ProviderEvent[][];

  constructor(turns: ProviderEvent[][]) {
    this.turns = turns.map((turn) => [...turn]);
  }

  async *complete(): AsyncIterable<ProviderEvent> {
    const turn = this.turns.shift();
    if (!turn) throw new Error("FakeProvider: no scripted turn left");
    for (const event of turn) yield event;
  }
}
