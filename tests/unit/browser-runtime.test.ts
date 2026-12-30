import { test } from "vitest";
import assert from "node:assert/strict";
import {
  browserAuditEvent,
  createBrowserRuntime,
  type BrowserRuntimeContext,
} from "@hl/harness";

const ctx: BrowserRuntimeContext = {
  botId: "bot-1",
  turnId: "turn-1",
  workspace: "/workspace",
  policy: {
    allowedHosts: ["example.com"],
    allowCdp: false,
  },
};

function callerOf(args: Record<string, unknown>): Record<string, unknown> {
  return args.caller as Record<string, unknown>;
}

test("browser runtime: invoke delegates to the underlying control", async () => {
  const seen: Array<{ method: string; args?: Record<string, unknown> }> = [];
  const runtime = createBrowserRuntime({
    async invoke(method: string, args?: Record<string, unknown>): Promise<unknown> {
      seen.push({ method, args });
      return "ok";
    },
  });

  assert.equal(await runtime.invoke("legacy.ping", { value: 1 }), "ok");
  assert.deepEqual(seen, [{ method: "legacy.ping", args: { value: 1 } }]);
});

test("browser runtime: typed calls carry caller identity and policy", async () => {
  const seen: Array<{ method: string; args: Record<string, unknown> }> = [];
  const runtime = createBrowserRuntime({
    async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
      seen.push({ method, args });
      if (method === "space.create") return { id: "s1" };
      if (method === "script.run") return { ok: true, content: "done" };
      return undefined;
    },
  });

  const space = await runtime.createSpace(ctx, { name: "login-task" });
  assert.equal(space.id, "s1");
  assert.equal(seen[0]?.method, "space.create");
  assert.equal(seen[0]?.args.name, "login-task");
  assert.deepEqual(callerOf(seen[0]?.args ?? {}), {
    botId: "bot-1",
    turnId: "turn-1",
    workspace: "/workspace",
    policy: ctx.policy,
  });

  const result = await runtime.runScript(ctx, {
    spaceId: "s1",
    script: "return 1",
    risk: "read",
  });
  assert.equal(result.ok, true);
  assert.equal(seen[1]?.method, "script.run");
  assert.equal(seen[1]?.args.script, "return 1");
  assert.equal(callerOf(seen[1]?.args ?? {}).botId, "bot-1");
});

test("browser runtime: typed methods map to the planned method names", async () => {
  const methods: string[] = [];
  const runtime = createBrowserRuntime({
    async invoke(method: string): Promise<unknown> {
      methods.push(method);
      return [];
    },
  });

  await runtime.listSpaces(ctx);
  await runtime.selectSpace(ctx, "s1");
  await runtime.events(ctx, "s1");
  await runtime.pause(ctx, "s1");
  await runtime.resume(ctx, "s1");
  await runtime.takeover(ctx, "s1");
  await runtime.closeSpace(ctx, "s1");
  await runtime.resolveHandoff(ctx, "h1");
  await runtime.cancelHandoff(ctx, "h1");
  await runtime.exportStorage(ctx, "s1");

  assert.deepEqual(methods, [
    "space.list",
    "space.select",
    "events.read",
    "space.pause",
    "space.resume",
    "space.takeover",
    "space.close",
    "handoff.resolve",
    "handoff.cancel",
    "storage.export",
  ]);
});

test("browser runtime: audit event carries caller identity", () => {
  const event = browserAuditEvent({
    ctx,
    action: "script.run",
    risk: "read",
    ok: true,
    spaceId: "s1",
    pageId: "p1",
    target: "https://example.com",
    detail: "completed",
  });

  assert.equal(event.botId, "bot-1");
  assert.equal(event.turnId, "turn-1");
  assert.equal(event.spaceId, "s1");
  assert.equal(event.pageId, "p1");
  assert.equal(event.action, "script.run");
  assert.equal(event.risk, "read");
  assert.equal(event.ok, true);
  assert.equal(event.target, "https://example.com");
  assert.equal(event.detail, "completed");
  assert.equal(typeof event.at, "number");
});
