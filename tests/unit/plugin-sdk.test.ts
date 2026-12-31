import { test } from "vitest";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import {
  PLUGIN_PROTOCOL_VERSION,
  createPluginServer,
  type PluginDefinition,
  type PluginToolResult,
} from "@hl/plugin-sdk";

interface Harness {
  input: PassThrough;
  output: PassThrough;
  send(message: unknown): void;
  nextLine(timeoutMs?: number): Promise<Record<string, unknown>>;
  exited: Promise<number>;
  close(): void;
}

function createHarness(definition: PluginDefinition): Harness {
  const input = new PassThrough();
  const output = new PassThrough();
  const errors = new PassThrough();
  let buffer = "";
  const lines: Record<string, unknown>[] = [];
  const waiters: Array<(line: Record<string, unknown>) => void> = [];
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim()) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        const waiter = waiters.shift();
        if (waiter) waiter(parsed);
        else lines.push(parsed);
      }
      index = buffer.indexOf("\n");
    }
  });
  errors.on("data", () => undefined);
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  const server = createPluginServer(definition, {
    input,
    output,
    error: errors,
    exit: (code) => resolveExit(code),
  });
  return {
    input,
    output,
    send: (message) => input.write(JSON.stringify(message) + "\n"),
    nextLine: (timeoutMs = 2000) => {
      const queued = lines.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timed out waiting for plugin output")), timeoutMs);
        waiters.push((line) => {
          clearTimeout(timer);
          resolve(line);
        });
      });
    },
    exited,
    close: () => server.close(),
  };
}

test("plugin-sdk: initialize / ping / tools / ui / events / exit", async () => {
  let initialized = "";
  const definition: PluginDefinition = {
    tools: {
      echo: (args, ctx): PluginToolResult => {
        ctx.emit("echoed", { text: String(args.text) });
        return { ok: true, content: "echo:" + String(args.text) };
      },
      boom: () => {
        throw new Error("kaboom");
      },
    },
    ui: {
      hello: (params) => ({ hello: (params as { name?: string })?.name ?? "world" }),
      broken: () => {
        throw new Error("ui failed");
      },
      coded: () => {
        throw Object.assign(new Error("x"), { code: "SMART_HOME_VERSION_CONFLICT" });
      },
    },
    onInitialize: (ctx) => {
      initialized = ctx.pluginId + "|" + ctx.dataDir;
    },
  };
  const harness = createHarness(definition);

  harness.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: 1, pluginId: "demo", dataDir: "/tmp/demo", config: {} },
  });
  const init = await harness.nextLine();
  assert.equal(init.id, 1);
  assert.deepEqual(init.result, {
    protocolVersion: PLUGIN_PROTOCOL_VERSION,
    tools: ["echo", "boom"],
    uiApi: ["hello", "broken", "coded"],
  });
  assert.equal(initialized, "demo|/tmp/demo");

  harness.send({ jsonrpc: "2.0", id: 2, method: "ping" });
  const ping = await harness.nextLine();
  assert.equal((ping.result as { ok: boolean }).ok, true);

  harness.send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "echo", args: { text: "hi" } } });
  const event = await harness.nextLine();
  assert.equal(event.method, "event");
  assert.deepEqual(event.params, { type: "echoed", payload: { text: "hi" } });
  const call = await harness.nextLine();
  assert.equal(call.id, 3);
  assert.deepEqual(call.result, { ok: true, content: "echo:hi" });

  harness.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "boom", args: {} } });
  const boom = await harness.nextLine();
  const boomResult = boom.result as PluginToolResult;
  assert.equal(boomResult.ok, false);
  assert.equal(boomResult.error?.code, "PLUGIN_TOOL_ERROR");
  assert.match(boomResult.content, /kaboom/);

  harness.send({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "missing", args: {} } });
  const missing = await harness.nextLine();
  assert.equal((missing.error as { code: number }).code, -32601);

  harness.send({ jsonrpc: "2.0", id: 6, method: "ui/call", params: { method: "hello", params: { name: "hl" } } });
  const ui = await harness.nextLine();
  assert.deepEqual(ui.result, { hello: "hl" });

  harness.send({ jsonrpc: "2.0", id: 7, method: "ui/call", params: { method: "broken", params: {} } });
  const broken = await harness.nextLine();
  assert.equal((broken.error as { code: number }).code, -32603);
  assert.match((broken.error as { message: string }).message, /ui failed/);
  assert.equal((broken.error as { data?: unknown }).data, undefined);

  // ui handler 抛出带 code 的错误 → error.data.code 透传
  harness.send({ jsonrpc: "2.0", id: 71, method: "ui/call", params: { method: "coded", params: {} } });
  const coded = await harness.nextLine();
  const codedError = coded.error as { code: number; message: string; data?: { code?: string } };
  assert.equal(codedError.code, -32603);
  assert.equal(codedError.message, "x");
  assert.equal(codedError.data?.code, "SMART_HOME_VERSION_CONFLICT");

  // 非 JSON 行被忽略，不影响后续请求
  harness.input.write("not json at all\n");
  harness.send({ jsonrpc: "2.0", id: 8, method: "ui/call", params: { method: "hello", params: {} } });
  const afterGarbage = await harness.nextLine();
  assert.equal(afterGarbage.id, 8);
  assert.deepEqual(afterGarbage.result, { hello: "world" });

  harness.input.end();
  const code = await harness.exited;
  assert.equal(code, 0);
});

test("plugin-sdk: shutdown 请求先响应再优雅退出，onShutdown 只调用一次", async () => {
  let shutdownCount = 0;
  let shutdownPluginId = "";
  const harness = createHarness({
    onShutdown: (ctx) => {
      shutdownCount += 1;
      shutdownPluginId = ctx.pluginId;
    },
  });

  harness.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: 1, pluginId: "demo-shutdown", dataDir: "/tmp/demo-shutdown", config: {} },
  });
  const init = await harness.nextLine();
  assert.equal(init.id, 1);

  harness.send({ jsonrpc: "2.0", id: 2, method: "shutdown" });
  const response = await harness.nextLine();
  assert.equal(response.id, 2);
  assert.deepEqual(response.result, { ok: true });

  const code = await harness.exited;
  assert.equal(code, 0);
  assert.equal(shutdownCount, 1);
  assert.equal(shutdownPluginId, "demo-shutdown");

  // stdin 关闭 / 再次 close 不应重复触发 onShutdown
  harness.input.end();
  harness.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(shutdownCount, 1);
});
