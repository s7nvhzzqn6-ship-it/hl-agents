import { test } from "vitest";
import assert from "node:assert/strict";
import http from "node:http";
import {
  parseVerificationProbe,
  verificationSummary,
} from "@hl/harness";
import { createHeadlessBrowserControl } from "@hl/host";

async function challengeServer(): Promise<{
  server: http.Server;
  baseUrl: string;
  hits: Record<string, number>;
}> {
  const hits: Record<string, number> = {};
  const server = http.createServer((req, res) => {
    hits[req.url ?? "/"] = (hits[req.url ?? "/"] ?? 0) + 1;
    res.setHeader("content-type", "text/html; charset=utf-8");
    if (req.url === "/real") {
      res.end("<!doctype html><html><head><title>Real Page</title></head><body><h1>验证通过</h1><p>content ready</p></body></html>");
      return;
    }
    if (req.url === "/turnstile/widget") {
      res.end(`<!doctype html><html><body style="margin:0">
        <div id="checkbox" aria-label="Verify you are human" style="width:60px;height:64px;background:#f60;cursor:pointer"
          onclick="window.top.location.href='/real'"></div>
      </body></html>`);
      return;
    }
    if (req.url === "/iframe-challenge") {
      res.end(`<!doctype html><html><head><title>Just a moment...</title></head><body>
        <h1>正在进行安全验证</h1>
        <p>Checking your browser before accessing.</p>
        <iframe src="/turnstile/widget" title="Cloudflare" style="width:300px;height:65px;border:0"></iframe>
      </body></html>`);
      return;
    }
    if (req.url === "/direct-challenge") {
      res.end(`<!doctype html><html><head><title>请稍候…</title></head><body>
        <h1>正在进行安全验证</h1>
        <input type="checkbox" aria-label="Verify you are human"
          style="width:120px;height:40px" onclick="window.location.href='/real'">
      </body></html>`);
      return;
    }
    res.statusCode = 404;
    res.end("not found");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return { server, baseUrl: `http://127.0.0.1:${port}`, hits };
}

test("verification: parse probe and summarize results", () => {
  assert.equal(parseVerificationProbe(null), null);
  assert.equal(parseVerificationProbe({ detected: "yes" }), null);
  const parsed = parseVerificationProbe({
    detected: true,
    kind: "turnstile",
    reason: "title,iframe",
    clickTargets: [
      { x: 20, y: 30, source: "iframe-checkbox:turnstile" },
      { x: -1, y: 10, source: "bad" },
      { x: "NaN", y: 10, source: "bad" },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.detected, true);
  assert.equal(parsed.clickTargets.length, 1);
  assert.match(
    verificationSummary({ detected: true, solved: true, attempts: 1, kind: "turnstile" }),
    /已自动点击/,
  );
  assert.match(
    verificationSummary({ detected: true, solved: false, attempts: 3, kind: "turnstile" }),
    /browser_handoff/,
  );
  assert.equal(verificationSummary(undefined), "");
  assert.equal(verificationSummary({ detected: false, solved: false, attempts: 0 }), "");
});

test("headless browser: 自动点击同页「验证您是真人」复选框并等待通过", async () => {
  const fixture = await challengeServer();
  const handle = createHeadlessBrowserControl({ headless: true });
  try {
    const opened = (await handle.control.invoke("open", {
      url: fixture.baseUrl + "/direct-challenge",
    })) as { verification?: { detected: boolean; solved: boolean; attempts: number; kind?: string } };
    assert.equal(opened.verification?.detected, true);
    assert.equal(opened.verification?.solved, true);
    assert.equal(opened.verification?.attempts, 1);
    const snap = (await handle.control.invoke("snapshot", {})) as { url: string; snapshot: string };
    assert.match(snap.url, /\/real$/);
    assert.match(snap.snapshot, /验证通过/);
  } finally {
    await handle.close();
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
  }
});

test("headless browser: 自动点击 iframe 内的验证复选框并跟随跳转", async () => {
  const fixture = await challengeServer();
  const handle = createHeadlessBrowserControl({ headless: true });
  try {
    const opened = (await handle.control.invoke("open", {
      url: fixture.baseUrl + "/iframe-challenge",
    })) as { verification?: { detected: boolean; solved: boolean; attempts: number; kind?: string } };
    assert.equal(opened.verification?.detected, true);
    assert.equal(opened.verification?.solved, true);
    assert.equal(opened.verification?.kind, "turnstile");
    const snap = (await handle.control.invoke("snapshot", {})) as { url: string; snapshot: string };
    assert.match(snap.url, /\/real$/);
    assert.match(snap.snapshot, /验证通过/);
  } finally {
    await handle.close();
    await new Promise<void>((resolve) => fixture.server.close(() => resolve()));
  }
});
