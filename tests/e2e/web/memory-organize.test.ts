import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import type { RunningWebServer } from "@hl/host";
import { BOT, conversation, waitForTurns } from "../../fixtures/web-harness.ts";
import { createTestHost, type TestHost } from "../../fixtures/test-host.ts";

class OrganizeProvider implements Provider {
  readonly id = "organize-fake";

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    const system = String(request.messages[0]?.content ?? "");
    if (system.includes("长期记忆整理器")) {
      const user = String(request.messages[1]?.content ?? "");
      const data = JSON.parse(user.slice(user.indexOf("\n") + 1)) as {
        pendingEpisodes?: Array<{ id: string; text: string }>;
      };
      const pending = data.pendingEpisodes ?? [];
      const ops: Array<Record<string, unknown>> = [];
      if (pending[0]) {
        ops.push({
          op: "episode_summarize",
          id: pending[0].id,
          title: "上海出差",
          summary: "用户下周三去上海出差",
          detail: "用户计划下周三去上海出差。",
          category: "work",
        });
      }
      if (pending[1]) {
        ops.push({ op: "episode_archive", id: pending[1].id, reason: "trivial" });
      }
      ops.push({
        op: "fact_add",
        body: "用户下周三去上海出差",
        category: "work",
        volatility: "evolving",
      });
      yield { type: "text", delta: JSON.stringify({ ops }) };
      yield { type: "usage", usage: { inputTokens: 100, outputTokens: 30 } };
      yield { type: "done", stopReason: "end" };
      return;
    }
    yield { type: "text", delta: "好的" };
    yield { type: "done", stopReason: "end" };
  }
}

async function json<T>(response: Response): Promise<T> {
  const text = await response.text();
  assert.ok(response.ok, "unexpected status " + response.status + ": " + text);
  return JSON.parse(text) as T;
}

test("web: memory organize, timeline, batch, history undo", async (testContext) => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-web-memory-organize-"));
  const dataDir = path.join(workspace, "web");
  let host: TestHost | null = null;
  let server: RunningWebServer | null = null;
  try {
    host = await createTestHost({
      testContext,
      workspace: workspace,
      dataDir: dataDir,
      provider: new OrganizeProvider(),
      cleanupWorkspace: true,
    });
    server = host!.server;
    const cookie = host!.cookie;
    const headers = { "Content-Type": "application/json", Cookie: cookie };
    await conversation(server, headers);

    // 两个普通回合：先是待整理原始情景，再手动触发自动整理
    for (const [index, input] of ["下周三去上海出差", "嗯嗯好的"].entries()) {
      const turn = await fetch(server.url + BOT + "/turns", {
        method: "POST",
        headers,
        body: JSON.stringify({ input, clientTurnId: "ct-org-" + index }),
      });
      assert.equal(turn.status, 202);
      await waitForTurns(server, headers, index + 1);
    }
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const tl = await json<{ total: number }>(
        await fetch(server.url + BOT + "/memory/timeline", { headers }),
      );
      if (tl.total >= 2) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const tidy = await json<{
      ran: boolean;
      view: { pendingCount: number; lastSummary?: { updated: number; learned: number; archived: number } };
    }>(
      await fetch(server.url + BOT + "/memory/tidy/run", {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      }),
    );
    assert.equal(tidy.ran, true);
    assert.equal(tidy.view.pendingCount, 0);
    assert.ok((tidy.view.lastSummary?.learned ?? 0) >= 1);

    const timeline = await json<{
      items: Array<{
        kind: string;
        title: string;
        summary: string;
        categoryId?: string;
        sources: Array<{ turnId: string }>;
      }>;
      total: number;
    }>(
      await fetch(server.url + BOT + "/memory/timeline?q=" + encodeURIComponent("上海"), { headers }),
    );
    const episodeItem = timeline.items.find((item) => item.kind === "episode");
    const factItem = timeline.items.find((item) => item.kind === "fact");
    assert.ok(episodeItem);
    assert.equal(episodeItem?.title, "上海出差");
    assert.equal(episodeItem?.categoryId, "work");
    assert.ok((episodeItem?.sources.length ?? 0) >= 1);
    assert.ok(factItem);
    assert.match(factItem?.summary ?? "", /上海出差/);

    const facts = await json<{ facts: Array<{ id: string; body: string; locked?: boolean; categoryId?: string; source: string }> }>(
      await fetch(server.url + BOT + "/memory/facts", { headers }),
    );
    const activeFacts = facts.facts.filter((fact) => fact.source === "inferred");
    assert.equal(activeFacts.length, 1);
    assert.equal(activeFacts[0]?.locked, false);
    assert.equal(activeFacts[0]?.categoryId, "work");

    const history = await json<{
      rows: Array<{ id: string; actor: string; summary: string; undoable: boolean; undone?: boolean }>;
    }>(await fetch(server.url + BOT + "/memory/history", { headers }));
    const tidyRow = history.rows.find((row) => row.actor === "tidy");
    assert.ok(tidyRow);
    assert.match(tidyRow?.summary ?? "", /自动整理/);

    // 撤销自动整理：未变化的条目恢复原状，新增事实被遗忘
    const undo = await json<{ undone: number; skipped: string[] }>(
      await fetch(server.url + BOT + "/memory/history/" + tidyRow!.id + "/undo", {
        method: "POST",
        headers,
      }),
    );
    assert.ok(undo.undone >= 2);
    const factsAfterUndo = await json<{ facts: Array<{ source: string; status: string }> }>(
      await fetch(server.url + BOT + "/memory/facts", { headers }),
    );
    assert.equal(factsAfterUndo.facts.filter((fact) => fact.source === "inferred" && fact.status === "active").length, 0);
    const timelineAfterUndo = await json<{ items: Array<{ kind: string; summary: string }> }>(
      await fetch(server.url + BOT + "/memory/timeline", { headers }),
    );
    assert.ok(timelineAfterUndo.items.some((item) => item.kind === "episode" && item.summary.includes("上海出差")));

    // 再次撤销撤销记录（重做）
    const historyAfterUndo = await json<{ rows: Array<{ id: string; actor: string; undoOf?: string; undone?: boolean }> }>(
      await fetch(server.url + BOT + "/memory/history", { headers }),
    );
    const undoRow = historyAfterUndo.rows.find((row) => row.actor === "undo" && row.undoOf === tidyRow!.id);
    assert.ok(undoRow);
    const redo = await json<{ undone: number }>(
      await fetch(server.url + BOT + "/memory/history/" + undoRow!.id + "/undo", {
        method: "POST",
        headers,
      }),
    );
    assert.ok(redo.undone >= 1);

    // 手动快速添加、改分类/锁定、遗忘、恢复
    const created = await json<{
      fact: { id: string; key: string; locked?: boolean; categoryId?: string };
      facts: Array<{ id: string; status: string }>;
    }>(
      await fetch(server.url + BOT + "/memory/facts", {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "我喜欢喝美式", categoryId: "preferences" }),
      }),
    );
    assert.match(created.fact.key, /^user\.note_/);
    assert.equal(created.fact.locked, true);
    assert.equal(created.fact.categoryId, "preferences");

    const patched = await json<{ fact: { locked?: boolean; categoryId?: string; body: string } }>(
      await fetch(server.url + BOT + "/memory/facts/" + created.fact.id, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ locked: false, categoryId: "profile" }),
      }),
    );
    assert.equal(patched.fact.locked, false);
    assert.equal(patched.fact.categoryId, "profile");

    await json(
      await fetch(server.url + BOT + "/memory/facts/" + created.fact.id, {
        method: "DELETE",
        headers,
      }),
    );
    await json(
      await fetch(server.url + BOT + "/memory/facts/" + created.fact.id + "/restore", {
        method: "POST",
        headers,
      }),
    );
    const restoredFacts = await json<{ facts: Array<{ id: string; body: string; status: string; key: string }> }>(
      await fetch(server.url + BOT + "/memory/facts", { headers }),
    );
    const restoredFact = restoredFacts.facts.find(
      (fact) => fact.status === "active" && fact.body === "我喜欢喝美式",
    );
    assert.ok(restoredFact);

    // 分类删除并迁移：先把它放回将被删除的分类
    await json(
      await fetch(server.url + BOT + "/memory/facts/" + restoredFact.id, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ categoryId: "preferences" }),
      }),
    );
    const categories = await json<{ categories: Array<{ id: string; name: string }> }>(
      await fetch(server.url + BOT + "/memory/categories", { headers }),
    );
    const preference = categories.categories.find((category) => category.id === "preferences");
    assert.ok(preference);
    const removed = await json<{ categories: Array<{ id: string }> }>(
      await fetch(server.url + BOT + "/memory/categories/preferences?moveTo=uncategorized", {
        method: "DELETE",
        headers,
      }),
    );
    assert.equal(removed.categories.some((category) => category.id === "preferences"), false);

    // 批量改分类
    const second = await json<{ fact: { id: string } }>(
      await fetch(server.url + BOT + "/memory/facts", {
        method: "POST",
        headers,
        body: JSON.stringify({ body: "第二杯半价" }),
      }),
    );
    const batch = await json<{ updated: number; skipped: string[] }>(
      await fetch(server.url + BOT + "/memory/batch", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "classify", ids: [restoredFact.id, second.fact.id], categoryId: "work" }),
      }),
    );
    assert.equal(batch.updated, 2);
    assert.deepEqual(batch.skipped, []);

    // 撤销批量改分类与分类删除迁移
    const afterBatchHistory = await json<{ rows: Array<{ id: string; actor: string; summary: string }> }>(
      await fetch(server.url + BOT + "/memory/history", { headers }),
    );
    const batchRow = afterBatchHistory.rows.find((row) => row.summary.includes("批量调整分类"));
    assert.ok(batchRow);
    const undoBatch = await json<{ undone: number; skipped: string[] }>(
      await fetch(server.url + BOT + "/memory/history/" + batchRow!.id + "/undo", {
        method: "POST",
        headers,
      }),
    );
    assert.equal(undoBatch.undone, 2);
    const factsAfterBatchUndo = await json<{ facts: Array<{ id: string; status: string; categoryId?: string }> }>(
      await fetch(server.url + BOT + "/memory/facts", { headers }),
    );
    assert.equal(
      factsAfterBatchUndo.facts.find((fact) => fact.id === second.fact.id && fact.status === "active")?.categoryId,
      "uncategorized",
    );

    const deleteRow = afterBatchHistory.rows.find((row) => row.summary.startsWith("删除分类"));
    assert.ok(deleteRow);
    const undoDelete = await json<{ undone: number; skipped: string[] }>(
      await fetch(server.url + BOT + "/memory/history/" + deleteRow!.id + "/undo", {
        method: "POST",
        headers,
      }),
    );
    assert.deepEqual(undoDelete.skipped, []);
    assert.ok(undoDelete.undone >= 1);
    const categoriesAfterUndo = await json<{ categories: Array<{ id: string }> }>(
      await fetch(server.url + BOT + "/memory/categories", { headers }),
    );
    assert.ok(categoriesAfterUndo.categories.some((category) => category.id === "preferences"));
    const factsAfterDeleteUndo = await json<{ facts: Array<{ body: string; status: string; categoryId?: string }> }>(
      await fetch(server.url + BOT + "/memory/facts", { headers }),
    );
    assert.equal(
      factsAfterDeleteUndo.facts.find((fact) => fact.body === "我喜欢喝美式" && fact.status === "active")?.categoryId,
      "preferences",
    );
  } finally {
    await host?.dispose().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
