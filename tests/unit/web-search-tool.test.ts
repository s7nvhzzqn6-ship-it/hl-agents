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

const BING_HTML = `<html><body><ol id="b_results">
<li class="b_algo" data-id iid=SERP.1><h2><a href="https://www.example.com/api">Example &amp; API</a></h2>
<div class="b_caption"><p>Bing <strong>snippet</strong> about the API</p></div></li>
<li class="b_algo" data-id iid=SERP.2><h2><a href="https://www.example.org/guide">Another &amp; Guide</a></h2>
<p>Second bing snippet</p></li>
</ol></body></html>`;

test("web_search: 默认优先 Bing 并解析结果", async () => {
  const requests: string[] = [];
  const tool = createWebSearchTool({
    fetchImpl: async (input) => {
      requests.push(String(input));
      return new Response(BING_HTML, { status: 200, headers: { "content-type": "text/html" } });
    },
  });
  const result = await tool.run({ query: "deepseek api", limit: 3 }, context());
  assert.equal(result.ok, true);
  assert.equal(requests.length, 1, "Bing 成功时不应再请求其他引擎");
  assert.match(requests[0]!, /^https:\/\/cn\.bing\.com\/search\?q=deepseek\+api/);
  assert.equal(result.meta?.engine, "bing");
  assert.match(result.content, /Example & API/);
  assert.match(result.content, /https:\/\/www\.example\.com\/api/);
  assert.match(result.content, /Bing snippet about the API/);
  assert.match(result.content, /Another & Guide/);
  assert.equal(result.meta?.count, 2);
});

test("web_search: Bing 不可达时回退 DuckDuckGo", async () => {
  const requests: string[] = [];
  const tool = createWebSearchTool({
    fetchImpl: async (input) => {
      const url = String(input);
      requests.push(url);
      if (url.includes("bing.com")) throw new TypeError("fetch failed");
      return new Response(HTML, { status: 200, headers: { "content-type": "text/html" } });
    },
  });
  const result = await tool.run({ query: "openai api", limit: 2 }, context());
  assert.equal(result.ok, true);
  assert.equal(result.meta?.engine, "duckduckgo");
  assert.equal(requests.length, 2);
  assert.match(result.content, /Example & Docs/);
});

test("web_search: 所有引擎都失败时返回 WEB_SEARCH_FAILED", async () => {
  const tool = createWebSearchTool({
    fetchImpl: async () => {
      throw new TypeError("fetch failed");
    },
  });
  const result = await tool.run({ query: "openai api" }, context());
  assert.equal(result.ok, false);
  assert.equal(result.error?.code, "WEB_SEARCH_FAILED");
});
