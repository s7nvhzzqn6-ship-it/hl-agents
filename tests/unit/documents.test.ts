import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ToolContext } from "@hl/agent-core";
import { extractWorkspaceText } from "@hl/domain-bots";
import { createDocx, createXlsx } from "../../packages/host/src/document-formats.ts";
import { DocumentStore } from "../../packages/host/src/documents.ts";
import { createDocumentTools } from "../../packages/host/src/manager/documents-api.ts";

function context(): ToolContext {
  return {
    turnId: "turn-doc",
    runId: "run-doc",
    workspace: process.cwd(),
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-doc",
  };
}

test("document formats: 生成可提取文本的 DOCX / XLSX", () => {
  const docx = createDocx("第一段\n第二段");
  assert.equal(docx.subarray(0, 2).toString(), "PK");
  assert.match(extractWorkspaceText(docx, "report.docx"), /第一段/);
  const xlsx = createXlsx([
    ["姓名", "金额"],
    ["张三", "128"],
  ]);
  assert.match(extractWorkspaceText(xlsx, "table.xlsx"), /姓名/);
  assert.match(extractWorkspaceText(xlsx, "table.xlsx"), /张三/);
});

test("DocumentStore + tools: 保存、列表、读取、更新版本与删除", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-docs-"));
  try {
    const store = new DocumentStore(dir);
    await store.load();
    const tools = new Map(createDocumentTools(store).map((tool) => [tool.name, tool]));
    const saved = await tools.get("document_save")!.run(
      { name: "周报.docx", format: "docx", text: "本周完成：A\n下周计划：B", tags: ["工作"] },
      context(),
    );
    assert.equal(saved.ok, true);
    const id = String((saved.meta as { documentId?: string }).documentId ?? "");
    assert.ok(id);
    const list = await tools.get("document_list")!.run({ query: "周报" }, context());
    assert.match(list.content, /周报\.docx/);
    const read = await tools.get("document_read")!.run({ id }, context());
    assert.equal(read.ok, true);
    assert.match(read.content, /本周完成/);

    const updated = await tools.get("document_update")!.run({ id, text: "更新后的内容" }, context());
    assert.equal(updated.ok, true);
    const doc = (await store.get(id))!;
    assert.equal(doc.versions.length, 1);
    assert.equal(doc.size > 0, true);

    const xlsx = await tools.get("document_save")!.run(
      { name: "报销.xlsx", format: "xlsx", rows: [["项目", "金额"], ["交通", "50"]] },
      context(),
    );
    assert.equal(xlsx.ok, true);
    const xlsxId = String((xlsx.meta as { documentId?: string }).documentId ?? "");
    const xlsxText = await tools.get("document_read")!.run({ id: xlsxId }, context());
    assert.match(xlsxText.content, /交通/);

    assert.equal(await store.remove(id), true);
    assert.equal(await store.remove(xlsxId), true);
    assert.equal((await store.list()).length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
