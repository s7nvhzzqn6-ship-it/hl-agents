import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { KnowledgeStore, LearningStore, shareVerifiedKnowledge } from "@hl/host";

test("跨 Bot 共享：只扩散已验证的去证据经验，目标收到 draft 且不重复覆盖", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-knowledge-share-"));
  try {
    const knowledge = new KnowledgeStore(root);
    const learning = new LearningStore(root);
    const body = [
      "## 触发条件",
      "设备命令超时或跳板不可达时。",
      "## 前置检查",
      "先运行 `device_exec.py --mode shell 'date'` 确认通道。",
      "## 步骤",
      "1. 清理旧连接后再重试，工作区 /root/workspace/demo 下执行。",
      "## 验证",
      "确认退出码 0。",
      "## 已知坑",
      "不要用 ssh 命令行，host key 会变。",
      "## 证据",
      "- turn: turn-secret",
      "- /root/workspace/private/file",
    ].join("\n");
    const verified = await knowledge.write("source", {
      title: "跳板通道排查流程",
      type: "runbook",
      tags: ["auto", "learned", "runbook"],
      body,
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    const hit = {
      id: verified.id,
      title: verified.title,
      type: "runbook" as const,
      score: 9,
    };
    await learning.recordRecallOutcome("source", "t1", [hit], "success");
    await learning.recordRecallOutcome("source", "t2", [hit], "success");

    const unverified = await knowledge.write("source", {
      title: "只试过一次的流程",
      type: "pitfall",
      tags: ["auto", "learned", "pitfall"],
      body: "## 现象\n" + "现象说明 ".repeat(20) + "\n## 正确做法\n运行 `node test.js`",
      mode: "create",
      actor: "bot",
      status: "active",
      confidence: "high",
    });
    await learning.recordRecallOutcome(
      "source",
      "t3",
      [{ id: unverified.id, title: unverified.title, type: "pitfall", score: 8 }],
      "success",
    );

    const first = await shareVerifiedKnowledge({
      sourceBotId: "source",
      targetBotIds: ["target", "other"],
      knowledge,
      learning,
      sourceWorkspace: "/root/workspace",
    });
    assert.equal(first.shared.length, 2);
    for (const targetId of ["target", "other"]) {
      const view = await knowledge.view(targetId);
      const sharedDoc = view.docs.find((doc) => doc.title === "跳板通道排查流程");
      assert.ok(sharedDoc, targetId + " 应收到共享经验");
      assert.equal(sharedDoc?.status, "draft");
      assert.ok(sharedDoc?.tags.includes("shared"));
      assert.equal(sharedDoc?.userEdited, false);
      assert.doesNotMatch(sharedDoc?.body ?? "", /## 证据|turn-secret|\/root\/workspace\/private/);
      assert.match(sharedDoc?.body ?? "", /<workspace>/);
      assert.equal(
        view.docs.some((doc) => doc.title === "只试过一次的流程"),
        false,
        "未验证经验不应共享",
      );
    }

    const second = await shareVerifiedKnowledge({
      sourceBotId: "source",
      targetBotIds: ["target", "other"],
      knowledge,
      learning,
      sourceWorkspace: "/root/workspace",
    });
    assert.equal(second.shared.length, 0, "已存在的标题不应重复写入");
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
