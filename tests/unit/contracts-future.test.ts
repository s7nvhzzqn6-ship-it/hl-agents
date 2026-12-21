import assert from "node:assert/strict";
import { test } from "node:test";
import type { BotDeployment, Envelope, HostCapabilities, InstanceIdentity, Principal, Session, User } from "@hl/contracts";

test("contracts: 身份契约可序列化且字段向前兼容", () => {
  const user: User = { id: "u1", name: "张三", role: "owner" };
  const session: Session = { id: "s1", userId: "u1", expiresAt: 1_700_000_000_000 };
  const principal: Principal = { kind: "user", userId: "u1" };
  const instance: InstanceIdentity = { instanceId: "00000000-0000-0000-0000-000000000001" };
  for (const value of [user, session, principal, instance]) {
    assert.deepEqual(JSON.parse(JSON.stringify(value)), value);
  }
});

test("contracts: 线协议信封携带身份与序号", () => {
  const envelope: Envelope<{ text: string }> = {
    v: 1,
    from: "host-a",
    to: "node-b",
    type: "node.task",
    ts: 1_700_000_000_000,
    seq: 42,
    payload: { text: "hello" },
  };
  const parsed = JSON.parse(JSON.stringify(envelope)) as Envelope<{ text: string }>;
  assert.equal(parsed.v, 1);
  assert.equal(parsed.from, "host-a");
  assert.equal(parsed.seq, 42);
  assert.equal(parsed.payload.text, "hello");
});

test("contracts: 能力声明结构可序列化", () => {
  const caps: HostCapabilities = {
    version: 1,
    capabilities: [{ id: "computer", kind: "computer", names: ["computer_use"], fingerprint: "fp-1" }],
    transports: ["sse", "long-poll"],
    features: { streaming: true },
  };
  assert.deepEqual(JSON.parse(JSON.stringify(caps)), caps);
});

test("contracts: Bot 部署声明容忍旧数据（缺省字段）", () => {
  const empty: BotDeployment = {};
  const full: BotDeployment = { ownerNodeId: "node-1", env: "remote", connectionId: "conn-1" };
  assert.deepEqual(JSON.parse(JSON.stringify(empty)), {});
  assert.equal(JSON.parse(JSON.stringify(full)).ownerNodeId, "node-1");
});
