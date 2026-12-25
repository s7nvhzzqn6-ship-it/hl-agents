import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ToolContext } from "@hl/agent-core";
import { WebJobStore } from "../../packages/host/src/web-jobs.ts";
import { createWebJobTools } from "../../packages/host/src/manager/web-jobs-api.ts";

function context(): ToolContext {
  return {
    turnId: "turn-webjob",
    runId: "run-webjob",
    workspace: process.cwd(),
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-webjob",
  };
}

test("WebJobStore: 持久化任务检查点、重启恢复为 interrupted、站点手册复用", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-webjobs-"));
  try {
    const store = new WebJobStore(dir);
    await store.load();
    const job = await store.createJob({
      botId: "research",
      title: "查 OA 报销记录",
      goal: "登录 OA 并导出本月报销记录",
      domain: "https://oa.example.test/login",
      url: "https://oa.example.test/login",
      steps: [{ title: "登录 OA" }, { title: "进入报销列表" }],
    });
    assert.equal(job.domain, "oa.example.test");
    assert.equal(job.status, "queued");
    const running = await store.updateJob(job.id, {
      status: "running",
      currentStepId: job.steps[0]!.id,
      checkpoint: { url: "https://oa.example.test/login", spaceId: "s1", note: "等待验证码", at: Date.now() },
      steps: [{ id: job.steps[0]!.id, status: "running" }],
    });
    assert.equal(running.status, "running");
    assert.equal(running.checkpoint?.spaceId, "s1");

    const restarted = new WebJobStore(dir);
    await restarted.load();
    const recovered = restarted.getJob(job.id)!;
    assert.equal(recovered.status, "interrupted");
    assert.equal(recovered.checkpoint?.note, "等待验证码");

    const playbook = await restarted.savePlaybook({
      domain: "oa.example.test",
      name: "OA 报销查询",
      loginType: "sms",
      risk: "read",
      steps: [{ title: "使用站点账号登录", detail: "短信验证码交给用户输入", risk: "read" }],
    });
    assert.equal(restarted.listPlaybooks("oa.example.test").length, 1);
    assert.equal(playbook.loginType, "sms");
    assert.equal(await restarted.deletePlaybook(playbook.id), true);
    assert.equal(restarted.listPlaybooks().length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("WebJob tools: 创建任务、更新检查点、保存站点手册", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-webjob-tools-"));
  try {
    const store = new WebJobStore(dir);
    await store.load();
    const tools = new Map(createWebJobTools(store, "main").map((tool) => [tool.name, tool]));
    const created = await tools.get("web_job_create")!.run(
      {
        title: "预约体检",
        goal: "在体检预约网站预约周六上午",
        domain: "booking.example.test",
        steps: ["登录", "选择时间", "确认预约"],
      },
      context(),
    );
    assert.equal(created.ok, true);
    const jobId = String((created.meta as { jobId?: string }).jobId ?? "");
    assert.ok(jobId);
    const updated = await tools.get("web_job_update")!.run(
      {
        id: jobId,
        status: "waiting_human",
        handoffId: "ho-1",
        checkpoint: { url: "https://booking.example.test/captcha", note: "等待滑块接管" },
        steps: [{ id: "step-1", status: "done" }, { id: "step-2", status: "running" }],
      },
      context(),
    );
    assert.equal(updated.ok, true);
    const listed = await tools.get("web_job_list")!.run({}, context());
    assert.match(listed.content, /预约体检/);
    assert.match(listed.content, /waiting_human/);

    const saved = await tools.get("site_playbook_save")!.run(
      {
        domain: "booking.example.test",
        name: "体检预约",
        loginType: "password",
        steps: [{ title: "登录", risk: "write" }],
      },
      context(),
    );
    assert.equal(saved.ok, true);
    const playbooks = await tools.get("site_playbook_list")!.run({ domain: "booking.example.test" }, context());
    assert.match(playbooks.content, /体检预约/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
