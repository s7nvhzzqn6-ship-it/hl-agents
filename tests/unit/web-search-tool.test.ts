import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import type { ToolContext } from "@hl/agent-core";
import { createWebSearchTool } from "@hl/harness";

function context(): ToolContext {
  return {
    turnId: "turn-test",
    runId: "run-test",
    workspace: os.tmpdir(),
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-test",
  };
}

const HTML = `<html><body>
<div class="result results_links">
<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs&amp;rut=abc">Example &amp; Docs</a>
<a class="result__snippet" href="#">Latest information about the API</a>
</div>
<div class="result results_links">
<a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org&amp;rut=def">Another result</a>
<a class="result__snippet" href="#">Second snippet</a>
</div>
</body></html>`;

test("web_search: 解析搜索结果并返回标题、链接与摘要", async () => {
  let requested = "";
  const tool = createWebSearchTool({
    fetchImpl: async (input) => {
      requested = String(input);
      return new Response(HTML, { status: 200, headers: { "content-type": "text/html" } });
    },
  });
  const result = await tool.run({ query: "openai api", limit: 2 }, context());
  assert.equal(result.ok, true);
  assert.match(requested, /q=openai\+api/);
  assert.match(result.content, /Example & Docs/);
  assert.match(result.content, /https:\/\/example.com\/docs/);
  assert.match(result.content, /Latest information about the API/);
  assert.match(result.content, /Another result/);
  assert.equal(result.meta?.count, 2);
});

test("web_search: 无效参数直接拒绝", async () => {
  const tool = createWebSearchTool({
    fetchImpl: async () => new Response(HTML, { status: 200 }),
  });
  const result = await tool.run({ query: "  " }, context());
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "INVALID_ARGS");
});
