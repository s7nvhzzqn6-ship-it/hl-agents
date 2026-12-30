import { test } from "vitest";
import assert from "node:assert/strict";
import { describeToolAction, summarizeWorkflowContext } from "@hl/host";

test("action summary：工具名与参数转成人类可读标题和说明", () => {
  const email = describeToolAction("send_email", {
    to: "friend@example.com",
    subject: "周末杭州行程",
    body: "我们周六上午出发，你看可以吗？",
  });
  assert.equal(email.title, "发送邮件《周末杭州行程》给 friend@example.com");
  assert.equal(email.detail, "我们周六上午出发，你看可以吗？");

  const write = describeToolAction("write", { path: "note.txt", content: "hello" });
  assert.equal(write.title, "写入文件 note.txt");
  assert.equal(write.detail, "内容：hello");

  const http = describeToolAction("http_request", { method: "POST", url: "https://example.com/send", body: "hi" });
  assert.match(http.title, /^对外请求：POST https:\/\/example\.com\/send$/);
  assert.match(http.detail ?? "", /body：hi/);

  const unknown = describeToolAction("some_vendor_tool", { foo: "bar", count: 2 });
  assert.equal(unknown.title, "执行操作：some_vendor_tool");
  assert.match(unknown.detail ?? "", /foo：bar/);
  assert.match(unknown.detail ?? "", /count：2/);
});

test("workflow context：空上下文不展示，有变量/步骤时给可读摘要", () => {
  assert.equal(summarizeWorkflowContext('{"event":{},"vars":{},"approvals":{},"steps":{}}'), undefined);
  const summary = summarizeWorkflowContext(
    JSON.stringify({
      event: {},
      vars: { city: "杭州", budget: 1500 },
      steps: { build: { status: "succeeded", summary: "生成日报" } },
    }),
  );
  assert.match(summary ?? "", /变量 city：杭州/);
  assert.match(summary ?? "", /变量 budget：1500/);
  assert.match(summary ?? "", /步骤 build：succeeded · 生成日报/);
  assert.doesNotMatch(summary ?? "", /\{"event"/);
});
