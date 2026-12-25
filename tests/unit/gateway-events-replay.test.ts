import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { test } from "node:test";
import { GatewayEvents } from "../../packages/gateway/src/events.ts";

function fakeResponse(): ServerResponse & { chunks: string[]; emitClose: () => void } {
  const chunks: string[] = [];
  const handlers: Record<string, Array<() => void>> = {};
  const res = {
    chunks,
    writableEnded: false,
    destroyed: false,
    writeHead() {
      return res;
    },
    write(chunk: string) {
      chunks.push(String(chunk));
      return true;
    },
    on(event: string, fn: () => void) {
      (handlers[event] ??= []).push(fn);
      return res;
    },
    end() {
      res.writableEnded = true;
      return res;
    },
    emitClose() {
      for (const fn of handlers.close ?? []) fn();
    },
  };
  return res as unknown as ServerResponse & { chunks: string[]; emitClose: () => void };
}

test("GatewayEvents: 全局补发缓存超限时按 LRU 淘汰最久未活跃用户的旧事件", () => {
  const prevSize = process.env.HL_GATEWAY_SSE_REPLAY_SIZE;
  const prevTotal = process.env.HL_GATEWAY_SSE_REPLAY_TOTAL;
  process.env.HL_GATEWAY_SSE_REPLAY_SIZE = "2";
  process.env.HL_GATEWAY_SSE_REPLAY_TOTAL = "3";
  try {
    const events = new GatewayEvents();
    events.publish("alice", { type: "dm.message", conversationId: "c1", message: {} as never });
    events.publish("alice", { type: "dm.message", conversationId: "c1", message: {} as never });
    events.publish("bob", { type: "dm.message", conversationId: "c2", message: {} as never });
    events.publish("bob", { type: "dm.message", conversationId: "c2", message: {} as never });
    // 总缓存 4 > 3：alice 最早的事件（id=1）被淘汰，alice 的缓存从 id=2 开始
    const aliceRes = fakeResponse();
    events.subscribe("alice", aliceRes, 0);
    const aliceText = aliceRes.chunks.join("");
    assert.match(aliceText, /gateway\.resync/);
    assert.match(aliceText, /"reason":"history_unavailable"/);
    assert.match(aliceText, /id: 2\n/);
    assert.doesNotMatch(aliceText, /id: 1\n/);
    aliceRes.emitClose();

    // bob 的缓存完整，从 id=2 之后补发 id=3、4
    const bobRes = fakeResponse();
    events.subscribe("bob", bobRes, 2);
    const bobText = bobRes.chunks.join("");
    assert.doesNotMatch(bobText, /gateway\.resync/);
    assert.match(bobText, /id: 3\n/);
    assert.match(bobText, /id: 4\n/);
    bobRes.emitClose();
  } finally {
    if (prevSize === undefined) delete process.env.HL_GATEWAY_SSE_REPLAY_SIZE;
    else process.env.HL_GATEWAY_SSE_REPLAY_SIZE = prevSize;
    if (prevTotal === undefined) delete process.env.HL_GATEWAY_SSE_REPLAY_TOTAL;
    else process.env.HL_GATEWAY_SSE_REPLAY_TOTAL = prevTotal;
  }
});
