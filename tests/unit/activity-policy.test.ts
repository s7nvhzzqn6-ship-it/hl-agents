import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ActionPolicyStore, ActivityStore } from "../../packages/host/src/activity-log.ts";

test("ActivityStore: 追加记录、按类型/关键字查询", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-activity-"));
  try {
    const store = new ActivityStore(dir);
    await store.append({ kind: "document", action: "create", title: "保存周报", target: "周报.docx" });
    await store.append({ kind: "webjob", action: "create", title: "预约体检", target: "booking.example.test", botId: "main" });
    const list = await store.list();
    assert.equal(list.length, 2);
    assert.equal(list[0]!.title, "预约体检");
    const docs = await store.list({ kind: "document" });
    assert.equal(docs.length, 1);
    assert.match(docs[0]!.target ?? "", /周报/);
    const searched = await store.list({ query: "体检" });
    assert.equal(searched.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ActionPolicyStore: 普通操作默认放行、高风险默认确认，可按域名覆盖", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-policy-"));
  try {
    const store = new ActionPolicyStore(dir);
    assert.equal(store.decide({ action: "read" }), "allow");
    assert.equal(store.decide({ action: "write" }), "allow");
    assert.equal(store.decide({ action: "payment" }), "confirm");
    assert.equal(store.decide({ action: "delete" }), "confirm");
    await store.update({
      rules: [
        { action: "read", decision: "allow" },
        { action: "payment", decision: "confirm" },
        { action: "payment", domain: "oa.example.test", decision: "allow" },
        { action: "delete", decision: "deny" },
      ],
    });
    assert.equal(store.decide({ action: "payment", domain: "https://oa.example.test/submit" }), "allow");
    assert.equal(store.decide({ action: "payment", domain: "shop.example.test" }), "confirm");
    assert.equal(store.decide({ action: "delete", domain: "oa.example.test" }), "deny");
    await store.update({ mode: "confirm-all-writes" });
    assert.equal(store.decide({ action: "write" }), "confirm");
    assert.equal(store.decide({ action: "read" }), "allow");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
