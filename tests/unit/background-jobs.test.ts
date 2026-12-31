import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@hl/agent-core";
import {
  createJobTools,
  inspectWorkspaceJobs,
  JOB_LIST_TOOL_NAME,
  JOB_WAIT_TOOL_NAME,
  markWorkspaceJobNotified,
  type JobFinishedInfo,
} from "@hl/harness";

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

test("job_start：任务完成后自动回调 onJobFinished，并可从工作区扫描/标记已通知", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-jobs-"));
  try {
    let resolveFinished!: (info: JobFinishedInfo) => void;
    const finished = new Promise<JobFinishedInfo>((resolve) => {
      resolveFinished = resolve;
    });
    const tools = createJobTools({
      workspace,
      workspaceEnv: "windows",
      allowBash: true,
      onJobFinished: (info) => resolveFinished(info),
    });
    const start = tools.find((tool) => tool.name === "job_start");
    assert.ok(start);
    const started = await start.run({ command: "echo auto-notify-ok" }, ctxFor(workspace));
    assert.equal(started.ok, true, started.content);
    const jobId = (started.meta as { jobId?: string } | undefined)?.jobId;
    assert.ok(jobId);

    const info = await Promise.race([
      finished,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("onJobFinished timeout")), 10_000),
      ),
    ]);
    assert.equal(info.jobId, jobId);
    assert.equal(info.status, "done");
    assert.equal(info.exitCode, 0);
    assert.ok(info.output.includes("auto-notify-ok"));

    const jobs = await inspectWorkspaceJobs(workspace);
    const found = jobs.find((job) => job.jobId === jobId);
    assert.ok(found);
    assert.equal(found!.status, "done");
    assert.equal(found!.notified, true);

    await markWorkspaceJobNotified(workspace, jobId!);
    const after = await inspectWorkspaceJobs(workspace);
    assert.equal(after.find((job) => job.jobId === jobId)?.notified, true);
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  }
});

test("job_*：remote/节点工作区通过远端执行器启动并读取状态", async () => {
  const workspace = "/remote/workspace";
  const files = new Map<string, string>();
  const execRemote = async (command: string) => {
    // 模拟远端 shell 写入 meta/run 脚本，以及读取状态文件
    for (const match of command.matchAll(/printf '%s' '([^']+)' \| base64 -d > '([^']+)'/g)) {
      files.set(match[2]!, Buffer.from(match[1]!, "base64").toString("utf8"));
    }
    if (command.includes("nohup bash")) {
      const metaPath = [...files.keys()].find((file) => file.endsWith("/meta.json"));
      const meta = JSON.parse(files.get(metaPath!) ?? "{}") as { jobId: string; command: string; createdAt: number };
      const base = metaPath!.replace(/meta\.json$/, "");
      files.set(base + "output.log", "remote-job-ok\n");
      files.set(base + "exit.txt", "0\n");
      files.set(base + "meta.json", JSON.stringify(meta));
      return { code: 0, stdout: "started\n", stderr: "", timedOut: false };
    }
    const pathMatch = /(?:cat --|tail -c \d+ --) '([^']+)'/.exec(command);
    if (pathMatch && files.has(pathMatch[1]!)) {
      return { code: 0, stdout: files.get(pathMatch[1]!) ?? "", stderr: "", timedOut: false };
    }
    return { code: 1, stdout: "", stderr: "", timedOut: false };
  };
  const tools = createJobTools({
    workspace,
    workspaceEnv: "remote",
    allowBash: true,
    execRemote,
  });
  const byName = new Map(tools.map((tool) => [tool.name, tool]));
  const start = byName.get("job_start");
  const status = byName.get("job_status");
  assert.ok(start && status);
  const ctx = {
    turnId: "turn-remote",
    runId: "run-remote",
    workspace,
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 4, maxToolCalls: 8 },
    callId: "call-remote",
  };
  const started = await start.run({ command: "echo remote-job-ok" }, ctx);
  assert.equal(started.ok, true, started.content);
  const jobId = (started.meta as { jobId?: string } | undefined)?.jobId;
  assert.ok(jobId);
  const state = await status.run({ jobId }, ctx);
  assert.equal(state.ok, true, state.content);
  assert.ok(state.content.includes("已完成"), state.content);
  assert.ok(state.content.includes("remote-job-ok"), state.content);
});
