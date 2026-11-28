import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  TaskError,
  TaskStore,
  buildTaskBrief,
  buildTaskResult,
  taskView,
  type TaskBriefInput,
} from "@hl/host";

function briefInput(over: Partial<TaskBriefInput> = {}): TaskBriefInput {
  return {
    assigneeId: "health",
    domain: "health",
    goal: "预约下周三的体检",
    acceptance: ["时间和院区确认", "预约成功凭证已保存"],
    materials: [{ kind: "text", label: "用户偏好", content: "工作日上午" }],
    ...over,
  };
}

async function tempStore(): Promise<{ dir: string; store: TaskStore }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-tasks-"));
  return { dir, store: new TaskStore(dir) };
}

test("task brief: defaults, boundary rules and identity", () => {
  const now = new Date("2026-11-27T08:00:00.000Z");
  const brief = buildTaskBrief(briefInput(), now);
  assert.match(brief.taskId, /^task-/);
  assert.equal(brief.priority, "normal");
  assert.equal(brief.createdAt, now.toISOString());
  assert.deepEqual(brief.memoryScope, { readKeys: [], writeKeys: [], privateNotes: true });
  assert.ok(brief.doNot.includes("不要直接联系用户；结果只回报主助手"));
  assert.ok(brief.doNot.includes("不要联络其他子 Bot；跨领域需求回报主助手"));
  assert.deepEqual(brief.materials, [
    { kind: "text", label: "用户偏好", content: "工作日上午" },
  ]);
});

test("task brief: rejects incomplete or unsafe briefs", () => {
  assert.throws(() => buildTaskBrief(briefInput({ goal: "  " })), (error: unknown) =>
    error instanceof TaskError && error.code === "TASK_INVALID",
  );
  assert.throws(() => buildTaskBrief(briefInput({ acceptance: [] })), /acceptance/);
  assert.throws(
    () => buildTaskBrief(briefInput({ materials: [{ kind: "text", label: "缺正文" }] })),
    /content is required/,
  );
  assert.throws(
    () =>
      buildTaskBrief(
        briefInput({ memoryScope: { readKeys: ["user.health"], writeKeys: ["user.calendar"] } }),
      ),
    /subset/,
  );
  assert.throws(() => buildTaskBrief(briefInput({ assigneeId: "../escape" })), /assigneeId/);
});

test("task result: needs_user must say what the user decides", () => {
  assert.throws(
    () =>
      buildTaskResult({
        taskId: "task-1",
        status: "needs_user",
        summary: "需要选择院区",
      }),
    /userDecisionsNeeded/,
  );
  const result = buildTaskResult({
    taskId: "task-1",
    status: "needs_user",
    summary: "需要选择院区",
    userDecisionsNeeded: ["选 A 院区还是 B 院区"],
    caveats: ["A 院区周三无号"],
  });
  assert.equal(result.status, "needs_user");
  assert.deepEqual(result.userDecisionsNeeded, ["选 A 院区还是 B 院区"]);
});

test("task store: create persists one file and survives reload", async () => {
  const { dir, store } = await tempStore();
  try {
    const record = await store.create(briefInput());
    assert.equal(record.status, "assigned");
    assert.equal(record.transitions[0]?.to, "assigned");
    const file = path.join(dir, "tasks", record.brief.taskId + ".json");
    const raw = JSON.parse(await readFile(file, "utf8")) as { status: string; brief: { goal: string } };
    assert.equal(raw.status, "assigned");
    assert.equal(raw.brief.goal, "预约下周三的体检");

    const reopened = new TaskStore(dir);
    assert.deepEqual(await reopened.get(record.brief.taskId), record);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: attempt and result follow the state machine", async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.create(briefInput());
    const id = created.brief.taskId;
    const running = await store.startAttempt(id, "turn-1");
    assert.equal(running.status, "running");
    assert.equal(running.attempts[0]?.turnId, "turn-1");
    assert.equal(running.attempts[0]?.status, "running");

    const finished = await store.finish(id, {
      taskId: id,
      status: "succeeded",
      summary: "已预约周三上午，凭证在附件",
      deliverables: [{ kind: "file", label: "预约凭证", ref: ".hl/uploads/appointment.pdf" }],
      caveats: ["体检前一天 22 点后禁食"],
    });
    assert.equal(finished.status, "succeeded");
    assert.equal(finished.result?.summary, "已预约周三上午，凭证在附件");
    assert.deepEqual(finished.result?.caveats, ["体检前一天 22 点后禁食"]);
    assert.equal(finished.attempts[0]?.status, "done");
    assert.deepEqual(
      finished.transitions.map((entry) => entry.to),
      ["assigned", "running", "succeeded"],
    );

    const view = taskView(finished);
    assert.equal(view.taskId, id);
    assert.equal(view.assigneeId, "health");
    assert.equal(view.status, "succeeded");
    assert.equal(view.result?.summary, "已预约周三上午，凭证在附件");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: rejects duplicate creates and concurrent attempts", async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.create(briefInput({ taskId: "task-fixed" }));
    await assert.rejects(
      () => store.create(briefInput({ taskId: "task-fixed" })),
      (error: unknown) => error instanceof TaskError && error.code === "TASK_EXISTS",
    );
    await store.startAttempt(created.brief.taskId, "turn-1");
    await assert.rejects(
      () => store.startAttempt(created.brief.taskId, "turn-2"),
      (error: unknown) => error instanceof TaskError && error.code === "TASK_BUSY",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: needs_user can resume with the same task id", async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.create(briefInput());
    const id = created.brief.taskId;
    await store.startAttempt(id, "turn-1");
    const waiting = await store.finish(id, {
      taskId: id,
      status: "needs_user",
      summary: "两个院区都能约，需要用户选",
      userDecisionsNeeded: ["选 A 院区还是 B 院区"],
    });
    assert.equal(waiting.status, "needs_user");

    const resumed = await store.startAttempt(id, "turn-2");
    assert.equal(resumed.status, "running");
    assert.equal(resumed.attempts.length, 2);

    const done = await store.finish(id, {
      taskId: id,
      status: "succeeded",
      summary: "已按用户选择约 A 院区",
    });
    assert.equal(done.status, "succeeded");
    assert.deepEqual(
      done.transitions.map((entry) => entry.to),
      ["assigned", "running", "needs_user", "running", "succeeded"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: appendBrief keeps task identity and appends the user's decision", async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.create(briefInput());
    const id = created.brief.taskId;
    await store.startAttempt(id, "turn-1");
    await store.finish(id, {
      taskId: id,
      status: "needs_user",
      summary: "两个院区都能约",
      userDecisionsNeeded: ["选 A 院区还是 B 院区"],
    });

    const resumed = await store.appendBrief(id, {
      note: "选 A 院区",
      materials: [{ kind: "text", label: "补充", content: "周三上午" }],
      constraints: ["不要改到下午"],
    });
    assert.equal(resumed.brief.taskId, id);
    assert.equal(resumed.brief.createdAt, created.brief.createdAt);
    assert.equal(resumed.status, "needs_user");
    assert.deepEqual(resumed.brief.materials.at(-2), {
      kind: "text",
      label: "补充",
      content: "周三上午",
    });
    assert.deepEqual(resumed.brief.materials.at(-1), {
      kind: "text",
      label: "用户决定",
      content: "选 A 院区",
    });
    assert.ok(resumed.brief.constraints.includes("不要改到下午"));
    assert.deepEqual(
      resumed.brief.doNot,
      created.brief.doNot,
      "boundary rules should not duplicate on resume",
    );

    await store.startAttempt(id, "turn-2");
    const done = await store.finish(id, {
      taskId: id,
      status: "succeeded",
      summary: "已按 A 院区预约",
    });
    assert.equal(done.status, "succeeded");
    assert.equal(done.attempts.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: appendBrief only accepts needs_user tasks", async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.create(briefInput());
    await assert.rejects(
      () => store.appendBrief(created.brief.taskId, { note: "太早" }),
      (error: unknown) => error instanceof TaskError && error.code === "TASK_INVALID_STATE",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: running follow-up is queued and surfaced in the result", async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.create(briefInput());
    const id = created.brief.taskId;
    await store.startAttempt(id, "turn-1");

    const queued = await store.queueFollowUp(id, {
      note: "补充：周三上午",
      materials: [{ kind: "text", label: "补充", content: "A 院区有号" }],
    });
    assert.equal(queued.status, "running");
    assert.equal(taskView(queued).followUpPending, true);
    assert.ok(
      queued.brief.materials.some(
        (item) => item.label === "用户决定" && item.content === "补充：周三上午",
      ),
    );

    const done = await store.finish(id, {
      taskId: id,
      status: "succeeded",
      summary: "已完成",
      caveats: ["原有保留"],
    });
    assert.equal(done.pendingFollowUp, undefined);
    assert.equal(taskView(done).followUpPending, undefined);
    assert.deepEqual(done.result?.caveats, [
      "原有保留",
      "执行中收到补充材料，本 attempt 未使用；材料已保留在简报中",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: queueFollowUp allows open tasks and rejects terminal ones", async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.create(briefInput());
    const id = created.brief.taskId;
    const assigned = await store.queueFollowUp(id, {
      materials: [{ kind: "text", label: "补充", content: "补充材料" }],
    });
    assert.equal(assigned.status, "assigned");
    assert.equal(taskView(assigned).followUpPending, undefined);

    await store.startAttempt(id, "turn-1");
    await store.finish(id, {
      taskId: id,
      status: "succeeded",
      summary: "完成",
    });
    await assert.rejects(
      () => store.queueFollowUp(id, { note: "太晚" }),
      (error: unknown) => error instanceof TaskError && error.code === "TASK_INVALID_STATE",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task result: factsToRemember is limited to memoryScope.writeKeys", async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.create(
      briefInput({
        memoryScope: {
          readKeys: ["user.health"],
          writeKeys: ["user.health"],
          privateNotes: true,
        },
      }),
    );
    const id = created.brief.taskId;
    await store.startAttempt(id, "turn-1");
    const done = await store.finish(id, {
      taskId: id,
      status: "succeeded",
      summary: "完成",
      factsToRemember: [
        {
          key: "user.health.allergy",
          value: "青霉素过敏",
          evidence: "用户说过",
          confidence: "high",
        },
        {
          key: "user.calendar.meeting",
          value: "周三有周会",
          evidence: "用户说过",
          confidence: "medium",
        },
      ],
    });
    assert.deepEqual(
      done.result?.factsToRemember?.map((fact) => fact.key),
      ["user.health.allergy"],
    );
    assert.ok(
      done.result?.caveats.some((item) => item.includes("memoryScope.writeKeys")),
      "dropped facts must be reported as a caveat",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: cancel closes an open task and blocks results", async () => {
  const { dir, store } = await tempStore();
  try {
    const created = await store.create(briefInput());
    const id = created.brief.taskId;
    await store.startAttempt(id, "turn-1");
    const cancelled = await store.cancel(id, "用户改主意");
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.attempts[0]?.status, "interrupted");
    await assert.rejects(
      () =>
        store.finish(id, {
          taskId: id,
          status: "succeeded",
          summary: "不应写入",
        }),
      (error: unknown) => error instanceof TaskError && error.code === "TASK_INVALID_STATE",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: result task id must match and lists filter by assignee", async () => {
  const { dir, store } = await tempStore();
  try {
    const health = await store.create(briefInput());
    await store.create(
      briefInput({ assigneeId: "calendar", domain: "calendar", goal: "安排周会" }),
    );
    await store.startAttempt(health.brief.taskId, "turn-1");
    await assert.rejects(
      () =>
        store.finish(health.brief.taskId, {
          taskId: "task-other",
          status: "succeeded",
          summary: "错配",
        }),
      /taskId does not match/,
    );

    const all = await store.list();
    assert.equal(all.length, 2);
    const onlyHealth = await store.list({ assigneeId: "health" });
    assert.equal(onlyHealth.length, 1);
    assert.equal(onlyHealth[0]?.brief.assigneeId, "health");
    const open = await store.listOpen();
    assert.equal(open.length, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("task store: corrupt record is surfaced and not overwritten", async () => {
  const { dir, store } = await tempStore();
  try {
    await mkdir(path.join(dir, "tasks"), { recursive: true });
    const file = path.join(dir, "tasks", "task-broken.json");
    await writeFile(file, "{ not json", "utf8");
    await assert.rejects(
      () => store.get("task-broken"),
      (error: unknown) => error instanceof TaskError && error.code === "TASK_CORRUPT",
    );
    assert.equal(await readFile(file, "utf8"), "{ not json");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
