import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { McpServerConfig } from "@hl/harness";
import {
  buildMcpViews,
  McpServerError,
  McpServerStore,
  normalizeMcpServer,
} from "@hl/host";

test("mcp servers: normalize validates transport, url, maps and reserved names", () => {
  const stdio = normalizeMcpServer({
    name: "fs",
    transport: "stdio",
    command: "npx",
    args: ["-y", "pkg"],
    env: { TOKEN: "x" },
    timeoutMs: 5_000,
  });
  assert.equal(stdio.name, "fs");
  assert.deepEqual(stdio.args, ["-y", "pkg"]);
  assert.deepEqual(stdio.env, { TOKEN: "x" });
  assert.equal(stdio.timeoutMs, 5_000);

  const http = normalizeMcpServer({
    name: "remote",
    transport: "http",
    url: "https://example.com/mcp",
    headers: { "X-Client": "hl" },
  });
  assert.equal(http.url, "https://example.com/mcp");
  assert.deepEqual(http.headers, { "X-Client": "hl" });

  assert.throws(() => normalizeMcpServer({ name: "bad name", command: "x" }), /name/);
  assert.throws(() => normalizeMcpServer({ name: "test", command: "x" }), /reserved/);
  assert.throws(() => normalizeMcpServer({ name: "http", transport: "http" }), /url/);
  assert.throws(
    () => normalizeMcpServer({ name: "http", transport: "http", url: "ftp://x" }),
    /http/,
  );
  assert.throws(
    () =>
      normalizeMcpServer({
        name: "bad",
        transport: "stdio",
        command: "x",
        url: "http://x",
      }),
    /url/,
  );
  assert.throws(
    () => normalizeMcpServer({ name: "bad", command: "x", env: { "BAD KEY": "v" } }),
    /env/,
  );
  assert.throws(() => normalizeMcpServer({ name: "bad", command: "x", timeoutMs: 10 }), /timeoutMs/);
  assert.throws(
    () => normalizeMcpServer({ name: "bad", transport: "stdio", command: "x", cwd: "relative" }),
    /cwd/,
  );
});

test("mcp store: web overrides config, new servers are disabled and secrets stay hidden", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-mcp-store-"));
  try {
    const store = new McpServerStore(dir);
    const fileServers: McpServerConfig[] = [
      { name: "shared", transport: "stdio", command: "file-cmd" },
    ];

    await assert.rejects(
      () =>
        store.upsert(
          { name: "local", transport: "stdio", command: "npx", env: { TOKEN: "secret" } },
          false,
        ),
      (error: unknown) =>
        error instanceof McpServerError && error.code === "MCP_CONFIRM_REQUIRED",
    );

    await store.upsert(
      { name: "local", transport: "stdio", command: "npx", env: { TOKEN: "secret" } },
      true,
    );
    await store.upsert({ name: "shared", transport: "stdio", command: "web-cmd" }, true);

    let merged = await store.merge(fileServers);
    assert.deepEqual(
      merged.map((entry) => entry.config.name).sort(),
      ["local", "shared"],
    );
    const shared = merged.find((entry) => entry.config.name === "shared");
    assert.equal(shared?.source, "web");
    assert.equal(shared?.overridden, true);
    assert.equal(shared?.config.command, "web-cmd");
    assert.equal(shared?.enabled, false);

    const local = merged.find((entry) => entry.config.name === "local");
    assert.equal(local?.enabled, false);

    const views = buildMcpViews(merged, [], new Map([["local", 2]]));
    const localView = views.find((view) => view.name === "local");
    assert.ok(localView);
    assert.deepEqual(localView.envKeys, ["TOKEN"]);
    assert.equal(localView.state, "disabled");
    assert.equal(localView.enabledBots, 2);
    assert.equal(JSON.stringify(localView).includes("secret"), false);

    await store.setEnabled("local", true);
    merged = await store.merge(fileServers);
    assert.equal(merged.find((entry) => entry.config.name === "local")?.enabled, true);
    assert.deepEqual(
      (await store.effective(fileServers)).map((config) => config.name),
      ["local"],
    );

    await store.remove("shared");
    merged = await store.merge(fileServers);
    const restored = merged.find((entry) => entry.config.name === "shared");
    assert.equal(restored?.source, "config");
    assert.equal(restored?.enabled, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
