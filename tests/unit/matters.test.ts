import { test, type TestContext } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MatterStore, matterScopeKey } from "@hl/host";

const owner = { kind: "owner" as const };
const bot = (botId: string) => ({ kind: "bot" as const, botId });

async function tempStore(t: Pick<TestContext, "onTestFinished">): Promise<MatterStore> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-matters-"));
  t.onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const store = new MatterStore(dir);
  await store.load();
  return store;
}

test("matters: 创建、列表隐藏后台/已关闭、编号递增、重启持久化", async (t) => {
  const store = await tempStore(t);
  const listed = await store.create({ title: "换护照", ownerBotId: "main", actor: owner, origin: "user" });
  const background = await store.create({
    title: "帮查天气",
    ownerBotId: "main",
    actor: { kind: "bot", botId: "main" },
    visibility: "background",
    origin: "assistant",
  });
  assert.equal(listed.number, 1);
  assert.equal(background.number, 2);
  const list = await store.list();
  assert.deepEqual(list.matters.map((item) => item.id), [listed.id]);
  assert.equal(list.counts.following, 1);

  // 后台事项 needs_you 时浮出
  await store.ask(background.id, { questions: [{ prompt: "要带伞吗？", options: [{ label: "要" }, { label: "不要" }] }] }, bot("main"));
  const withNeeds = await store.list();
  assert.ok(withNeeds.matters.some((item) => item.id === background.id));

  // 重启后编号继续递增
  const reloaded = new MatterStore(store.dir);
  await reloaded.load();
  const next = await reloaded.create({ title: "体检复查", ownerBotId: "main", actor: owner, origin: "user" });
  assert.equal(next.number, 3);
  assert.ok(await reloaded.get(listed.id));
});

test("matters: 提问/部分回答/答完进入 working，重复 answerId 幂等", async (t) => {
  const store = await tempStore(t);
  const item = await store.create({ title: "订周末行程", ownerBotId: "main", actor: owner, origin: "user" });
  const asked = await store.ask(
    item.id,
    {
      context: "需要你定两件事",
      questions: [
        { prompt: "去哪？", options: [{ label: "杭州", recommended: true }, { label: "苏州" }] },
        { prompt: "预算多少？", options: [{ label: "1000 内" }, { label: "2000 内" }] },
      ],
    },
    bot("travel"),
  );
  assert.equal(asked.status, "needs_you");
  const q = asked.question!;
  const partial = await store.answer(item.id, { answers: { [q.questions[0]!.id]: { picks: [0] } }, answerId: "a-1" }, owner);
  assert.equal(partial.completed, false);
  assert.equal(partial.newlyCompleted, false);
  assert.equal((await store.get(item.id))?.status, "needs_you");

  const done = await store.answer(
    item.id,
    { answers: { [q.questions[1]!.id]: { picks: [1] } }, answerId: "a-2" },
    owner,
  );
  assert.equal(done.completed, true);
  assert.equal(done.newlyCompleted, true);
  assert.equal(done.matter.status, "working");
  assert.ok(done.matter.question?.answeredAt);

  const duplicate = await store.answer(item.id, { answers: { [q.questions[1]!.id]: { picks: [0] } }, answerId: "a-2" }, owner);
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.newlyCompleted, false);
  // 已回答的答案不能被重复请求覆盖
  assert.deepEqual(duplicate.matter.question?.answers?.[q.questions[1]!.id]?.picks, [1]);
});

test("matters: 状态机守卫、版本冲突、等待原因与停滞派生", async (t) => {
  const store = await tempStore(t);
  const item = await store.create({ title: "跟进体检报告", ownerBotId: "main", actor: owner, origin: "user", now: Date.now() - 10 * 24 * 60 * 60 * 1000 });
  // 必须通过 matter_ask 进入 needs_you
  await assert.rejects(() => store.update(item.id, { status: "needs_you" }, owner), /matter_ask/);
  // waiting 必须有原因
  await assert.rejects(() => store.update(item.id, { status: "waiting" }, owner), /等待原因/);
  const waiting = await store.update(item.id, { status: "waiting", waitReason: "等医院出报告" }, owner);
  assert.equal(waiting.status, "waiting");
  assert.equal(waiting.wait?.reason, "等医院出报告");
  assert.equal(waiting.version, item.version + 1);

  // 版本冲突
  await assert.rejects(
    () => store.update(item.id, { title: "新标题", expectedVersion: item.version }, owner),
    /已被其他操作更新/,
  );

  // 有未答问题时不能直接关闭；force 可强制撤回
  const asked = await store.ask(item.id, { questions: [{ prompt: "要去哪家医院？" }] }, bot("main"));
  await assert.rejects(() => store.update(item.id, { status: "done" }, owner), /force/);
  const closed = await store.update(
    item.id,
    { status: "done", force: true, reason: "用户不需要了", expectedVersion: asked.version },
    owner,
  );
  assert.equal(closed.status, "done");
  assert.ok(closed.closedAt);
  assert.equal(closed.question, undefined);

  // 重新打开
  const reopened = await store.update(item.id, { status: "planned" }, owner);
  assert.equal(reopened.status, "planned");
  assert.equal(reopened.closedAt, undefined);

  // 派生的停滞天数（不改变状态）
  const old = await store.create({
    title: "久未跟进的事",
    ownerBotId: "main",
    actor: owner,
    origin: "user",
    now: Date.now() - 9 * 24 * 60 * 60 * 1000,
  });
  const listed = await store.list({ now: Date.now() });
  const found = listed.matters.find((entry) => entry.id === old.id);
  assert.ok((found?.staleDays ?? 0) >= 8);
  assert.equal(found?.status, "planned");
});

test("matters: owner scope key 对同一 owner 稳定、不同 owner 隔离", () => {
  assert.equal(matterScopeKey(undefined), "local");
  assert.equal(matterScopeKey("__owner__"), "local");
  assert.equal(matterScopeKey("user-a"), matterScopeKey("user-a"));
  assert.notEqual(matterScopeKey("user-a"), matterScopeKey("user-b"));
  assert.match(matterScopeKey("user/a b"), /^[a-z0-9-]+$/);
});

