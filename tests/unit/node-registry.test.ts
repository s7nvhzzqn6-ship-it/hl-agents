import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NodeRegistry } from "../../packages/host/src/node-registry.ts";

test("NodeRegistry: 签发凭证、校验、部署信息、撤销；旧协议接口已移除", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-"));
  try {
    const reg = new NodeRegistry(dir);
    await reg.load();
    const token = await reg.issueToken("node-1");
    assert.equal(reg.verifyToken("node-1", token), true);
    assert.equal(reg.verifyToken("node-1", "wrong"), false);
    assert.equal(reg.hasInstance("node-1"), true);
    await reg.setDeployment("node-1", {
      endpoint: "http://1.2.3.4:18789",
      port: 18789,
      remoteHost: "1.2.3.4",
      remoteHome: "/home/u/.hl/node",
      invokeCredential: token,
    });
    assert.equal(reg.hasActiveToken("node-1"), true);
    assert.equal(reg.getDeployment("node-1").endpoint, "http://1.2.3.4:18789");
    assert.equal(reg.getDeployment("node-1").invokeCredential, token);
    const onDisk = await readFile(path.join(dir, "node-tokens.json"), "utf8");
    assert.ok(!onDisk.includes(token), "node-tokens.json must not contain plaintext invoke credential");
    assert.ok(onDisk.includes("invokeCredentialEnc"));
    assert.equal(reg.listInstances().find((i) => i.instanceId === "node-1")?.endpoint, "http://1.2.3.4:18789");
    await reg.revokeToken("node-1");
    assert.equal(reg.verifyToken("node-1", token), false);
    assert.equal(reg.hasActiveToken("node-1"), false);
    assert.equal(reg.hasInstance("node-1"), false);
    // 撤销后不再保留远端地址与明文凭证
    assert.deepEqual(reg.getDeployment("node-1"), {});
  } finally { await rm(dir, { recursive: true, force: true }); }
});
