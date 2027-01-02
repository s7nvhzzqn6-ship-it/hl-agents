import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProfileStore } from "@hl/host";

async function tempStore(): Promise<{ dir: string; store: ProfileStore }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-profile-store-"));
  const store = new ProfileStore(dir);
  await store.load();
  return { dir, store };
}

function proposalInput(title: string, content = "内容") {
  return { botId: "suoshi", botName: "所事", title, content, category: "家人" } as const;
}

test("profile decideProposal: proposal 在 local scope，以 user-a 决策 → 分区落到 user-a", async () => {
  const { dir, store } = await tempStore();
  try {
    const proposal = await store.createProposal("local", proposalInput("女儿：郝锦悦", "女儿叫郝锦悦"));
    assert.equal(proposal.status, "pending");

    const decided = await store.decideProposal("user-a", proposal.id, true);
    assert.equal(decided.status, "accepted");
    assert.equal(typeof decided.decidedAt, "number");

    const mine = store.get("user-a");
    assert.equal(mine.proposals.length, 0, "决策者 scope 不应残留该提案");
    assert.ok(
      mine.sections.some((section) => section.title === "女儿：郝锦悦" && section.content === "女儿叫郝锦悦"),
      "分区应写入决策者 scope",
    );

    const local = store.get("local");
    const stored = local.proposals.find((entry) => entry.id === proposal.id);
    assert.ok(stored, "提案仍留在原 scope");
    assert.equal(stored.status, "accepted");
    assert.equal(local.sections.length, 0, "不应写入 proposal 所在 scope 的档案");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("profile decideProposal: 跨 scope 决策且决策者已有同 title 分区时更新而非新增", async () => {
  const { dir, store } = await tempStore();
  try {
    await store.upsertSection("user-a", { title: "女儿：郝锦悦", content: "旧内容" }, "owner");
    const proposal = await store.createProposal("local", proposalInput("女儿：郝锦悦", "新内容"));

    const decided = await store.decideProposal("user-a", proposal.id, true, "user-a");
    assert.equal(decided.status, "accepted");

    const sections = store.get("user-a").sections.filter((section) => section.title === "女儿：郝锦悦");
    assert.equal(sections.length, 1, "同 title 分区应更新而不是重复新增");
    assert.equal(sections[0]?.content, "新内容");
    assert.equal(sections[0]?.updatedBy, "user-a");
    assert.equal(store.get("local").sections.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("profile decideProposal: 同 scope 接受与 decline 回归", async () => {
  const { dir, store } = await tempStore();
  try {
    const accepted = await store.createProposal("user-b", proposalInput("偏好：喝茶"));
    const declined = await store.createProposal("user-b", proposalInput("偏好：咖啡"));

    const acceptResult = await store.decideProposal("user-b", accepted.id, true, "user-b");
    assert.equal(acceptResult.status, "accepted");
    assert.equal(typeof acceptResult.decidedAt, "number");
    assert.ok(store.get("user-b").sections.some((section) => section.title === "偏好：喝茶"));

    const declineResult = await store.decideProposal("user-b", declined.id, false, "user-b");
    assert.equal(declineResult.status, "declined");
    assert.equal(typeof declineResult.decidedAt, "number");
    assert.ok(
      store.get("user-b").sections.every((section) => section.title !== "偏好：咖啡"),
      "decline 不应写入分区",
    );
    assert.equal(store.get("user-b").proposals.find((entry) => entry.id === declined.id)?.status, "declined");

    // 已决策的提案再次决策不改变状态（保持原有幂等语义）
    const again = await store.decideProposal("user-b", declined.id, true, "user-b");
    assert.equal(again.status, "declined");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("profile decideProposal: 不存在的 id 抛 404 PROFILE_PROPOSAL_NOT_FOUND", async () => {
  const { dir, store } = await tempStore();
  try {
    await store.createProposal("local", proposalInput("任意"));
    await assert.rejects(
      () => store.decideProposal("user-a", "profile-prop-does-not-exist", true),
      (error: unknown) => {
        const err = error as { status?: number; code?: string; message?: string };
        assert.equal(err.status, 404);
        assert.equal(err.code, "PROFILE_PROPOSAL_NOT_FOUND");
        assert.equal(err.message, "档案建议不存在");
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
