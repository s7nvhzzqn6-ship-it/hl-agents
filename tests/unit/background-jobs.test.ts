import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@hl/agent-core";
import { createJobTools, JOB_LIST_TOOL_NAME, JOB_WAIT_TOOL_NAME } from "@hl/harness";

function ctxFor(workspace: string): ToolContext {
  return {
    turnId: "turn-job",
    runId: "run-job",
    workspace,
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 16 },
    callId: "call-job",
  };
}

test("job_start / job_wait：后台命令异步运行，完成后返回退出码与输出", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-jobs-"));
  try {
    const tools = createJobTools({ workspace, workspaceEnv: "windows", allowBash: true });
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const start = byName.get("job_start");
    const wait = byName.get(JOB_WAIT_TOOL_NAME);
    const list = byName.get(JOB_LIST_TOOL_NAME);
    assert.ok(start && wait && list);
    const ctx = ctxFor(workspace);

    const started = await start.run({ command: "echo start; sleep 1; echo done-ok" }, ctx);
    assert.equal(started.ok, true, started.content);
    const jobId = (started.meta as { jobId?: string } | undefined)?.jobId;
    assert.ok(jobId, "job_start returns jobId");
    assert.ok(started.content.includes(jobId));

    // 立即查询应仍在运行（命令至少 sleep 1s）
    const statusTool = byName.get("job_status");
    assert.ok(statusTool);
    const immediate = await statusTool.run({ jobId }, ctx);
    assert.equal(immediate.ok, true);
    assert.ok(immediate.content.includes("运行中") || immediate.content.includes("已完成"));

    const waited = await wait.run({ jobId, timeout_ms: 15_000 }, ctx);
    assert.equal(waited.ok, true, waited.content);
    assert.equal((waited.meta as { exitCode?: number } | undefined)?.exitCode, 0);
    assert.equal(waited.content.includes("done-ok"), true);
    assert.equal(waited.content.includes("start"), true);

    const listed = await list.run({}, ctx);
    assert.equal(listed.ok, true);
    assert.ok(listed.content.includes(jobId));
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("job_wait：失败命令返回非零退出码和错误", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-jobs-"));
  try {
    const tools = createJobTools({ workspace, workspaceEnv: "windows", allowBash: true });
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const start = byName.get("job_start");
    const wait = byName.get(JOB_WAIT_TOOL_NAME);
    assert.ok(start && wait);
    const ctx = ctxFor(workspace);

    const started = await start.run({ command: "echo boom; exit 3" }, ctx);
    assert.equal(started.ok, true, started.content);
    const jobId = (started.meta as { jobId?: string } | undefined)?.jobId;
    assert.ok(jobId);
    const waited = await wait.run({ jobId, timeout_ms: 15_000 }, ctx);
    assert.equal(waited.ok, false);
    assert.equal((waited.meta as { exitCode?: number } | undefined)?.exitCode, 3);
    assert.equal(waited.error?.code, "EXIT_3");
    assert.ok(waited.content.includes("boom"));
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});
