import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@hl/agent-core";
import {
  createBrowserTool,
  createBrowserUiTools,
  extractReadableText,
  normalizeBrowserUrl,
} from "@hl/harness";

function context(workspace: string): ToolContext {
  return {
    turnId: "turn-test",
    runId: "run-test",
    workspace,
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-test",
  };
}

const PAGE_HTML = `<!doctype html>
<html>
<head>
  <title>预约指南 &amp; 注意事项</title>
  <style>body { color: red; }</style>
  <script>console.log("secret-script")</script>
</head>
<body>
  <h1>体检预约</h1>
  <p>第一步：选择院区。</p>
  <p>第二步：选择时间。<br>注意空腹。</p>
  <script>alert("another")</script>
  <footer>联系方式</footer>
</body>
</html>`;

async function localPage(): Promise<{
  server: http.Server;
  url: string;
  lastAuth: () => string;
}> {
  let auth = "";
  const server = http.createServer((req, res) => {
    auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/page" });
      res.end();
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(PAGE_HTML);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, url: "http://127.0.0.1:" + port, lastAuth: () => auth };
}

test("browser: extracts title and readable text from HTML", async () => {
  const extracted = extractReadableText(PAGE_HTML, 20_000);
  assert.equal(extracted.title, "预约指南 & 注意事项");
  assert.match(extracted.text, /体检预约/);
  assert.match(extracted.text, /第一步：选择院区。/);
  assert.match(extracted.text, /第二步：选择时间。/);
  assert.match(extracted.text, /注意空腹。/);
  assert.match(extracted.text, /联系方式/);
  assert.doesNotMatch(extracted.text, /secret-script/);
  assert.doesNotMatch(extracted.text, /console\.log/);
  assert.doesNotMatch(extracted.text, /<|>/);
});

test("browser: reads a page with title and text", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-"));
  const local = await localPage();
  try {
    const tool = createBrowserTool({ allowPrivateNetwork: true });
    const result = await tool.run({ url: local.url + "/page" }, context(workspace));
    assert.equal(result.ok, true);
    assert.match(result.content, /title: 预约指南 & 注意事项/);
    assert.match(result.content, /第一步：选择院区。/);
    assert.doesNotMatch(result.content, /<style|<script/);
  } finally {
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser: vault refs inject headers and are redacted from output", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-"));
  const local = await localPage();
  try {
    const seen: string[] = [];
    const tool = createBrowserTool({
      allowPrivateNetwork: true,
      resolveVault: async (binding, ctx) => {
        seen.push(binding.ref + ":" + binding.header + ":" + ctx.purpose);
        return { ok: true, value: "s3cr3t-token" };
      },
    });
    const result = await tool.run(
      {
        url: local.url + "/page",
        vaultRefs: [
          { ref: "vault://cred-abc", header: "Authorization", prefix: "Bearer " },
        ],
      },
      context(workspace),
    );
    assert.equal(result.ok, true);
    assert.equal(local.lastAuth(), "Bearer s3cr3t-token");
    assert.deepEqual(seen, ["vault://cred-abc:Authorization:browser"]);
  } finally {
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser: redirects are reported, not followed; private hosts blocked by default", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-"));
  const local = await localPage();
  try {
    const tool = createBrowserTool({ allowPrivateNetwork: true });
    const redirect = await tool.run(
      { url: local.url + "/redirect" },
      context(workspace),
    );
    assert.equal(redirect.ok, false);
    assert.equal(redirect.error?.code, "HTTP_REDIRECT");
    assert.match(redirect.content, /\/page/);

    const blocked = createBrowserTool({});
    const denied = await blocked.run({ url: local.url + "/page" }, context(workspace));
    assert.equal(denied.ok, false);
    assert.match(denied.content, /not allowed/);
  } finally {
    await new Promise<void>((resolve) => local.server.close(() => resolve()));
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: normalizes addresses from the address bar", () => {
  assert.equal(normalizeBrowserUrl("localhost:5173/app"), "http://localhost:5173/app");
  assert.equal(normalizeBrowserUrl("127.0.0.1:8080"), "http://127.0.0.1:8080");
  assert.equal(normalizeBrowserUrl("example.com/path"), "https://example.com/path");
  assert.equal(normalizeBrowserUrl("https://hl.dev/a"), "https://hl.dev/a");
  assert.equal(normalizeBrowserUrl("[::1]:5173/app"), "http://[::1]:5173/app");
  assert.equal(normalizeBrowserUrl("ftp://example.com"), null);
  assert.equal(normalizeBrowserUrl("not a url"), null);
});

test("browser UI: tools normalize input and expose tab/wait/act capabilities", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-ui-"));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const control = {
    async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
      calls.push({ method, args });
      if (method === "open") {
        return { url: "http://localhost:5173/", title: "Dev", activeTabId: "t2" };
      }
      if (method === "snapshot") {
        return { snapshot: "[e1] button \"Go\"", url: "http://localhost:5173/" };
      }
      if (method === "tabs") {
        return [
          { id: "t1", title: "Docs", url: "https://example.com", active: false },
          { id: "t2", title: "Dev", url: "http://localhost:5173/", active: true },
        ];
      }
      if (method === "act") {
        return { ok: true, detail: { matched: true }, snapshot: "[e1] select" };
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
  try {
    const tools = createBrowserUiTools(control);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const ctx = context(workspace);

    const opened = await byName.get("browser_open")!.run(
      { url: "localhost:5173", newTab: true },
      ctx,
    );
    assert.equal(opened.ok, true);
    assert.deepEqual(calls[0], {
      method: "open",
      args: { url: "http://localhost:5173", newTab: true, tabId: undefined },
    });
    assert.match(opened.content, /\[e1\] button/);

    const list = await byName.get("browser_tabs")!.run({ action: "new", url: "example.com" }, ctx);
    assert.equal(list.ok, true);
    assert.deepEqual(calls.at(-1), {
      method: "tabs",
      args: { action: "new", tabId: undefined, url: "https://example.com" },
    });
    assert.match(list.content, /\* \[t2\] Dev/);

    const acted = await byName.get("browser_act")!.run(
      { action: "select", selector: "#lang", value: "中文" },
      ctx,
    );
    assert.equal(acted.ok, true);
    assert.deepEqual(calls.at(-1), {
      method: "act",
      args: {
        action: "select",
        ref: undefined,
        selector: "#lang",
        value: "中文",
        secret: false,
        expectedOrigin: undefined,
        key: undefined,
        direction: undefined,
        deltaY: undefined,
        tabId: undefined,
      },
    });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: wait timeouts are reported as tool failures", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-wait-"));
  try {
    const tool = createBrowserUiTools({
      async invoke(): Promise<unknown> {
        throw new Error("等待条件超时（100ms）");
      },
    }).find((entry) => entry.name === "browser_wait")!;
    const result = await tool.run({ selector: "#ready", timeoutMs: 100 }, context(workspace));
    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "BROWSER_WAIT_TIMEOUT");
    assert.match(result.content, /等待条件超时/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: ref 过期自动刷新快照并重试一次", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-stale-ref-"));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  let actAttempts = 0;
  try {
    const tools = createBrowserUiTools({
      async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
        calls.push({ method, args });
        if (method === "open") {
          return { url: "https://oa.example.com/login", title: "OA", activeTabId: "t1" };
        }
        if (method === "snapshot") {
          return { snapshot: `[e${callCount("snapshot")}] button "登录"`, url: "https://oa.example.com/login" };
        }
        if (method === "act") {
          actAttempts += 1;
          if (actAttempts === 1) {
            throw new Error("找不到目标元素：请重新 snapshot，或提供 selector");
          }
          return { ok: true, detail: { clicked: true }, snapshot: "[e2] button \"登录\"" };
        }
        throw new Error(`unexpected method ${method}`);
      },
    });
    const callCount = (method: string): number =>
      calls.filter((call) => call.method === method).length;
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const ctx = context(workspace);
    await byName.get("browser_open")!.run({ url: "https://oa.example.com/login" }, ctx);
    const acted = await byName.get("browser_act")!.run(
      { action: "click", ref: "e3", tabId: "t1" },
      ctx,
    );
    assert.equal(acted.ok, true);
    assert.equal(actAttempts, 2);
    assert.equal(calls.filter((call) => call.method === "snapshot").length, 2);
    assert.equal(acted.meta?.recovered, true);
    assert.match(acted.content, /已自动恢复/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: 标签页视图被销毁后自动重开原地址并重试", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-context-lost-"));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  try {
    const tools = createBrowserUiTools({
      async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
        calls.push({ method, args });
        if (method === "open") {
          return {
            url: "https://oa.example.com/login",
            title: "OA",
            activeTabId: calls.filter((call) => call.method === "open").length === 1 ? "t1" : "t2",
          };
        }
        if (method === "snapshot") {
          return { snapshot: "[e1] textbox \"用户名\"", url: "https://oa.example.com/login" };
        }
        if (method === "read") {
          if (args.tabId === "t1") throw new Error("target closed while handling command");
          return { url: "https://oa.example.com/login", title: "OA", text: "待办事项" };
        }
        throw new Error(`unexpected method ${method}`);
      },
    });
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const ctx = context(workspace);
    await byName.get("browser_open")!.run({ url: "https://oa.example.com/login" }, ctx);
    const read = await byName.get("browser_read")!.run({ tabId: "t1" }, ctx);
    assert.equal(read.ok, true);
    assert.match(read.content, /已自动恢复浏览器会话/);
    assert.equal(read.meta?.recovered, true);
    const reopen = calls.filter((call) => call.method === "open")[1];
    assert.deepEqual(reopen?.args, { url: "https://oa.example.com/login", newTab: true });
    const reads = calls.filter((call) => call.method === "read");
    assert.equal(reads.at(-1)?.args.tabId, "t2");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: vaultRef injects a form value without exposing the secret", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-vault-"));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const control = {
    async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
      calls.push({ method, args });
      if (method === "state") {
        assert.deepEqual(args, { tabId: "t9" });
        return { url: "https://oa.example.com/login" };
      }
      if (method === "act") {
        return {
          ok: true,
          detail: { tag: "INPUT", filled: true },
          snapshot: "[e1] button super-secret-password",
        };
      }
      throw new Error(`unexpected method ${method}`);
    },
  };
  try {
    const tool = createBrowserUiTools(control, {
      async resolveVault(binding, vaultContext) {
        assert.equal(binding.ref, "vault://cred-oa/password");
        assert.equal(vaultContext.purpose, "browser");
        assert.equal(vaultContext.target, "https://oa.example.com/login");
        return { ok: true, value: "super-secret-password" };
      },
    }).find((entry) => entry.name === "browser_act")!;
    const result = await tool.run(
      {
        action: "fill",
        selector: "#password",
        vaultRef: "vault://cred-oa/password",
        tabId: "t9",
      },
      context(workspace),
    );
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.content, /super-secret-password/);
    assert.equal(JSON.stringify(result.meta ?? {}).includes("super-secret-password"), false);
    const actCall = calls.find((call) => call.method === "act");
    assert.equal(actCall?.args.value, "super-secret-password");
    assert.equal(actCall?.args.secret, true);
    assert.equal(actCall?.args.expectedOrigin, "https://oa.example.com");
    assert.equal(actCall?.args.tabId, "t9");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: browser_open resolves a login URL from the vault", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-open-vault-"));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const control = {
    async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
      calls.push({ method, args });
      if (method === "open") {
        return { url: "https://oa.example.com/login", title: "OA", activeTabId: "t1" };
      }
      if (method === "snapshot") return { snapshot: "[e1] textbox \"用户名\"" };
      throw new Error(`unexpected method ${method}`);
    },
  };
  try {
    const tool = createBrowserUiTools(control, {
      async resolveVault(binding, vaultContext) {
        assert.equal(binding.ref, "vault://cred-oa/url");
        if (vaultContext.purpose === "browserUrl") {
          assert.equal(vaultContext.target, "");
          return { ok: true, value: "https://oa.example.com/login?ticket=secret" };
        }
        assert.equal(vaultContext.purpose, "browser");
        assert.equal(vaultContext.target, "https://oa.example.com/login?ticket=secret");
        return { ok: true, value: "https://oa.example.com/login?ticket=secret" };
      },
    }).find((entry) => entry.name === "browser_open")!;
    const result = await tool.run({ vaultRef: "vault://cred-oa/url" }, context(workspace));
    assert.equal(result.ok, true);
    assert.equal(calls[0]?.args.url, "https://oa.example.com/login?ticket=secret");
    assert.match(result.content, /https:\/\/oa\.example\.com/);
    assert.doesNotMatch(result.content, /ticket=secret/);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: screenshot returns the captured image as visual input", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-shot-"));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const data = Buffer.from("fake-png").toString("base64");
  try {
    const tools = createBrowserUiTools({
      async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
        calls.push({ method, args });
        if (method === "screenshot") {
          return {
            data,
            url: "https://example.com/dashboard",
            title: "报表",
            width: 1280,
            height: 720,
          };
        }
        throw new Error(`unexpected method ${method}`);
      },
    });
    const tool = tools.find((entry) => entry.name === "browser_screenshot")!;
    const result = await tool.run({ tabId: "t1", fullPage: true }, context(workspace));
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [{ method: "screenshot", args: { tabId: "t1", fullPage: true } }]);
    assert.equal(result.images?.[0]?.url, `data:image/png;base64,${data}`);
    assert.match(result.content, /1280×720/);
    assert.equal(result.meta?.bytes, Buffer.from("fake-png").length);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: handoff waits for the user and reports the result", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-handoff-"));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  try {
    const tool = createBrowserUiTools({
      async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
        calls.push({ method, args });
        return { ok: true, id: "h1", reason: "用户已确认" };
      },
    }).find((entry) => entry.name === "browser_handoff")!;
    assert.equal(tool.risk, "write");
    const result = await tool.run({ reason: "请先完成登录" }, context(workspace));
    assert.equal(result.ok, true);
    assert.deepEqual(calls, [{ method: "handoff", args: { reason: "请先完成登录" } }]);
    assert.match(result.content, /用户已确认/);
    assert.equal(result.meta?.handoffId, "h1");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: handoff timeout and user cancellation are distinguishable", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-handoff-fail-"));
  try {
    const timedOut = createBrowserUiTools({
      async invoke(): Promise<unknown> {
        return { ok: false, id: "h2", reason: "交接超时（5 分钟）" };
      },
    }).find((entry) => entry.name === "browser_handoff")!;
    const timeoutResult = await timedOut.run({}, context(workspace));
    assert.equal(timeoutResult.ok, false);
    assert.equal(timeoutResult.error?.code, "BROWSER_HANDOFF_TIMEOUT");

    const cancelled = createBrowserUiTools({
      async invoke(): Promise<unknown> {
        return { ok: false, id: "h3", reason: "用户已取消" };
      },
    }).find((entry) => entry.name === "browser_handoff")!;
    const cancelResult = await cancelled.run({}, context(workspace));
    assert.equal(cancelResult.ok, false);
    assert.equal(cancelResult.error?.code, "BROWSER_HANDOFF_FAILED");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: snapshot/read/observe wrappers return content and metadata", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-read-"));
  try {
    const tools = createBrowserUiTools({
      async invoke(method: string): Promise<unknown> {
        if (method === "snapshot") {
          return {
            snapshot: '[e1] button "OK" sk-abcdefghijklmnop',
            url: "https://example.com/?token=abcdef",
            title: "页面",
          };
        }
        if (method === "read") {
          return { text: "正文", url: "https://example.com/read?api_key=abcdefgh", title: "读取" };
        }
        if (method === "observe") {
          return { console: ["info ready"], network: ["200 https://example.com/app"] };
        }
        throw new Error(`unexpected method ${method}`);
      },
    });
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const ctx = context(workspace);

    const snapshot = await byName.get("browser_snapshot")!.run({}, ctx);
    assert.equal(snapshot.ok, true);
    assert.match(snapshot.content, /\[e1\] button/);
    assert.equal(snapshot.meta?.title, "页面");
    assert.doesNotMatch(snapshot.content, /sk-abcdefghijklmnop/);

    const read = await byName.get("browser_read")!.run({}, ctx);
    assert.equal(read.ok, true);
    assert.match(read.content, /正文/);
    assert.equal(read.meta?.title, "读取");

    const observe = await byName.get("browser_observe")!.run({}, ctx);
    assert.equal(observe.ok, true);
    assert.match(observe.content, /console:/);
    assert.match(observe.content, /200 https:\/\/example\.com\/app/);
    assert.equal(observe.meta?.consoleCount, 1);
    assert.equal(observe.meta?.networkCount, 1);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: screenshot rejects malformed and oversized base64", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-shot-guard-"));
  try {
    const malformed = createBrowserUiTools({
      async invoke(): Promise<unknown> {
        return { data: "not base64!!", url: "https://example.com", title: "报表" };
      },
    }).find((entry) => entry.name === "browser_screenshot")!;
    const malformedResult = await malformed.run({}, context(workspace));
    assert.equal(malformedResult.ok, false);
    assert.match(malformedResult.content, /有效的 base64/);

    const data = Buffer.alloc(8 * 1024 * 1024 + 1, 7).toString("base64");
    const oversized = createBrowserUiTools({
      async invoke(): Promise<unknown> {
        return { data, url: "https://example.com", title: "报表" };
      },
    }).find((entry) => entry.name === "browser_screenshot")!;
    const oversizedResult = await oversized.run({}, context(workspace));
    assert.equal(oversizedResult.ok, false);
    assert.equal(oversizedResult.error?.code, "TOO_LARGE");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: an already aborted turn does not invoke the browser", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-abort-"));
  const controller = new AbortController();
  controller.abort();
  let invoked = false;
  try {
    const tool = createBrowserUiTools({
      async invoke(): Promise<unknown> {
        invoked = true;
        return { snapshot: "" };
      },
    }).find((entry) => entry.name === "browser_snapshot")!;
    const result = await tool.run({}, { ...context(workspace), signal: controller.signal });
    assert.equal(result.ok, false);
    assert.match(result.content, /已取消/);
    assert.equal(invoked, false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: browser_open rejects newTab together with tabId", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-open-conflict-"));
  let invoked = false;
  try {
    const tool = createBrowserUiTools({
      async invoke(): Promise<unknown> {
        invoked = true;
        return {};
      },
    }).find((entry) => entry.name === "browser_open")!;
    const result = await tool.run(
      { url: "example.com", newTab: true, tabId: "t1" },
      context(workspace),
    );
    assert.equal(result.ok, false);
    assert.match(result.content, /不能同时使用/);
    assert.equal(invoked, false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: browser_script runs helper script with vault placeholders", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-script-"));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  try {
    const tool = createBrowserUiTools(
      {
        async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
          calls.push({ method, args });
          if (method === "state") return { url: "https://example.com/login" };
          if (method === "script.run") {
            return {
              ok: true,
              content: "脚本执行完成",
              data: { title: "标题" },
              snapshot: { version: 3, text: "页面快照" },
              meta: { durationMs: 12, truncated: false },
            };
          }
          throw new Error(`unexpected method ${method}`);
        },
      },
      {
        async resolveVault() {
          return { ok: true, value: "super-secret" };
        },
      },
    ).find((entry) => entry.name === "browser_script")!;

    const result = await tool.run(
      {
        script: "return await page.title()",
        vaultRefs: [{ ref: "vault://cred-x/password" }],
        allowMainWorld: true,
        allowCdp: true,
        cdpMethods: ["DOM.getDocument"],
        timeoutMs: 1234,
      },
      context(workspace),
    );

    assert.equal(result.ok, true);
    assert.match(result.content, /脚本执行完成/);
    assert.match(result.content, /标题/);
    assert.match(result.content, /页面快照/);
    assert.doesNotMatch(result.content, /super-secret/);
    assert.equal(JSON.stringify(result.meta ?? {}).includes("super-secret"), false);

    assert.equal(calls[0]?.method, "state");
    assert.equal(calls[1]?.method, "script.run");
    const args = calls[1]?.args ?? {};
    assert.equal(args.script, "return await page.title()");
    assert.equal(args.allowMainWorld, true);
    assert.equal(args.allowCdp, true);
    assert.deepEqual(args.cdpMethods, ["DOM.getDocument"]);
    assert.deepEqual(args.vaultValues, [{ placeholder: "__HL_VAULT_0__", value: "super-secret" }]);
    assert.equal(typeof args.scriptId, "string");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: browser_script abort cancels the running script", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-script-abort-"));
  const controller = new AbortController();
  const methods: string[] = [];
  try {
    const tool = createBrowserUiTools({
      async invoke(method: string): Promise<unknown> {
        methods.push(method);
        if (method === "state") return { url: "https://example.com" };
        if (method === "script.run") return await new Promise<unknown>(() => undefined);
        if (method === "script.cancel") return true;
        throw new Error(`unexpected method ${method}`);
      },
    }).find((entry) => entry.name === "browser_script")!;

    const pending = tool.run({ script: "await page.wait({ text: 'never' })" }, {
      ...context(workspace),
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 0);
    const result = await pending;

    assert.equal(result.ok, false);
    assert.equal(result.error?.code, "BROWSER_SCRIPT_CANCELLED");
    assert.equal(methods.includes("script.cancel"), true);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("browser UI: space tools map to runtime methods", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-browser-space-tools-"));
  const calls: Array<{ method: string; args: Record<string, unknown> }> = [];
  const view = {
    id: "s1",
    ownerBotId: "main",
    name: "任务空间",
    status: "idle",
    pageIds: [],
    createdAt: 1,
    updatedAt: 1,
  };
  try {
    const tools = createBrowserUiTools({
      async invoke(method: string, args: Record<string, unknown> = {}): Promise<unknown> {
        calls.push({ method, args });
        if (method === "space.create") return view;
        if (method === "space.list") return [view];
        if (method === "space.select") return { url: "https://example.com", title: "页面", activeTabId: "t1" };
        if (method === "space.close") return true;
        if (method === "space.pause" || method === "space.resume" || method === "space.takeover") {
          return { ...view, status: "paused" };
        }
        throw new Error(`unexpected method ${method}`);
      },
    });
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    const created = await byName.get("browser_space_create")!.run(
      { name: "任务空间", persistent: true },
      context(workspace),
    );
    assert.equal(created.ok, true);
    assert.match(created.content, /s1/);
    assert.deepEqual(calls[0], {
      method: "space.create",
      args: { name: "任务空间", persistent: true },
    });

    const listed = await byName.get("browser_space_list")!.run({}, context(workspace));
    assert.equal(listed.ok, true);
    assert.match(listed.content, /任务空间/);
    assert.equal(calls[1]?.method, "space.list");

    const selected = await byName.get("browser_space_select")!.run({ spaceId: "s1" }, context(workspace));
    assert.equal(selected.ok, true);
    assert.deepEqual(calls[2], { method: "space.select", args: { spaceId: "s1" } });

    const closed = await byName.get("browser_space_close")!.run({ spaceId: "s1" }, context(workspace));
    assert.equal(closed.ok, true);
    assert.equal(calls[3]?.method, "space.close");

    const controlled = await byName.get("browser_space_control")!.run(
      { action: "pause", spaceId: "s1" },
      context(workspace),
    );
    assert.equal(controlled.ok, true);
    assert.deepEqual(calls[4], { method: "space.pause", args: { spaceId: "s1" } });
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
