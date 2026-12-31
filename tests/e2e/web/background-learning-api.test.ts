import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { FakeProvider } from "../../fixtures/fake-provider.ts";
import { createTestHost } from "../../fixtures/test-host.ts";

async function waitFor<T>(
  fn: () => Promise<T | undefined | false | null>,
  timeoutMs = 8_000,
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timeout");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("web: 后台任务 API 列出工作区 job 与子代理记录，并支持取消接口", async (testContext) => {
  const provider = new FakeProvider([
    [
      {
        type: "tool_call",
        call: {
          id: "call-job-start",
          name: "job_start",
          arguments: JSON.stringify({ command: "echo api-job-ok" }),
        },
      },
      { type: "done", stopReason: "tool_use" },
    ],
    [{ type: "text", delta: "已启动后台任务" }, { type: "done", stopReason: "end" }],
  ]);
  const host = await createTestHost({
    provider,
    allowBash: true,
    testContext,
  });
  const manager = host.server.manager as unknown as {
    recordBackgroundWorkerStart(
      botId: string,
      record: { workerId: string; mode: string; tier: string; model: string; task: string },
    ): Promise<void>;
  };
  await manager.recordBackgroundWorkerStart("main", {
    workerId: "w-api-demo",
    mode: "execute",
    tier: "fast",
    model: "flash",
    task: "后台测试子任务",
  });
  const sent = await host.request("/api/bots/main/turns", {
    method: "POST",
    body: JSON.stringify({ input: "启动后台任务", clientTurnId: "ct-job-api" }),
  });
  assert.equal(sent.status, 202);

  const view = await waitFor(async () => {
    const response = await host.request("/api/bots/main/background");
    assert.equal(response.status, 200);
    const data = (await response.json()) as {
      jobs: Array<{ jobId: string; command: string; status: string }>;
      workers: Array<{ workerId: string; status: string; task: string }>;
    };
    const job = data.jobs.find((item) => item.command.includes("api-job-ok"));
    const worker = data.workers.find((item) => item.workerId === "w-api-demo");
    return job && job.status === "done" && worker ? data : undefined;
  });
  const job = view.jobs.find((item) => item.command.includes("api-job-ok"));
  assert.ok(job);
  assert.equal(view.workers.find((item) => item.workerId === "w-api-demo")?.status, "running");

  // 已完成任务取消返回 stopped=false + 终态；子代理取消接口可标记 interrupted
  const cancelJob = await host.request(
    "/api/bots/main/background/jobs/" + encodeURIComponent(job!.jobId) + "/cancel",
    { method: "POST" },
  );
  assert.equal(cancelJob.status, 200);
  const cancelJobBody = (await cancelJob.json()) as {
    result: { stopped: boolean; status?: string };
  };
  assert.equal(cancelJobBody.result.stopped, false);
  assert.equal(cancelJobBody.result.status, "done");

  const cancelWorker = await host.request(
    "/api/bots/main/background/workers/w-api-demo/cancel",
    { method: "POST" },
  );
  assert.equal(cancelWorker.status, 200);
  const after = (await (await host.request("/api/bots/main/background")).json()) as {
    workers: Array<{ workerId: string; status: string }>;
  };
  assert.equal(
    after.workers.find((item) => item.workerId === "w-api-demo")?.status,
    "interrupted",
  );
  const invalid = await host.request("/api/bots/main/background/jobs/bad-id/cancel", {
    method: "POST",
  });
  assert.equal(invalid.status, 400);
});

test("web: 技能草稿可编辑、发布为自建技能或忽略", async (testContext) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-skill-draft-e2e-"));
  const host = await createTestHost({
    workspace: path.join(root, "workspace"),
    dataDir: path.join(root, "data"),
    skillsDir: path.join(root, "skills"),
    testContext,
    cleanupWorkspace: true,
  });
  try {
    const manager = host.server.manager as unknown as {
      learning: {
        upsertSkillDraft(
          botId: string,
          input: {
            gapId: string;
            name: string;
            description: string;
            triggers: string[];
            body: string;
          },
        ): Promise<{ id: string }>;
      };
    };
    const body = [
      "## 触发条件",
      "读取日志时反复临时写脚本。",
      "## 前置检查",
      "确认已有日志解析脚本与权限。",
      "## 步骤",
      "1. 读取日志路径与目标字段。",
      "2. 调用可复用脚本输出结果。",
      "## 验证",
      "运行最小验证命令，退出码为 0。",
      "## 已知坑",
      "不要忽略工具失败输出。",
    ].join("\n");
    const draft = await manager.learning.upsertSkillDraft("main", {
      gapId: "gap-demo",
      name: "log-parser-draft",
      description: "日志解析草稿",
      triggers: ["日志解析"],
      body,
    });
    const patch = await host.request(
      "/api/bots/main/learning/skill-drafts/" + draft.id,
      { method: "PATCH", body: JSON.stringify({ body: body + "\n补充：先检查编码。" }) },
    );
    assert.equal(patch.status, 200);
    const patched = (await patch.json()) as { result: { body: string; status: string } };
    assert.match(patched.result.body, /先检查编码/);
    assert.equal(patched.result.status, "pending");

    const approve = await host.request(
      "/api/bots/main/learning/skill-drafts/" + draft.id + "/approve",
      { method: "POST", body: JSON.stringify({}) },
    );
    assert.equal(approve.status, 200);
    const approved = (await approve.json()) as {
      result: { draft: { status: string; skill?: string }; skill: string };
    };
    assert.equal(approved.result.draft.status, "approved");
    assert.equal(approved.result.skill, "log-parser-draft");

    const learning = (await (await host.request("/api/bots/main/learning")).json()) as {
      skillDrafts: Array<{ id: string; status: string; skill?: string }>;
    };
    const listed = learning.skillDrafts.find((item) => item.id === draft.id);
    assert.equal(listed?.status, "approved");
    assert.equal(listed?.skill, "log-parser-draft");

    // 第二个草稿可忽略
    const draft2 = await manager.learning.upsertSkillDraft("main", {
      gapId: "gap-demo-2",
      name: "second-draft",
      description: "第二个草稿",
      triggers: ["测试"],
      body,
    });
    const dismiss = await host.request(
      "/api/bots/main/learning/skill-drafts/" + draft2.id + "/dismiss",
      { method: "POST" },
    );
    assert.equal(dismiss.status, 200);
    const dismissed = (await dismiss.json()) as { result: { status: string } };
    assert.equal(dismissed.result.status, "dismissed");
  } finally {
    await host.close().catch(() => undefined);
  }
});
