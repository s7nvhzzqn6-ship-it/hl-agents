import { test } from "vitest";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { connectorHintText, type ConnectorPackageDefinition } from "@hl/harness";
import { ConnectorLibrary, parseConnectorPackage, parseConnectorSource } from "@hl/host";

const run = promisify(execFile);

async function tempDir(): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), "hl-connectors-test-"));
}

const PACKAGE = {
  schemaVersion: 1,
  id: "test-notify",
  name: "test-notify",
  title: "测试通知",
  description: "用于测试",
  version: "1.0.0",
  kind: "notify",
  tools: [
    {
      name: "connector_test_notify_send",
      description: "弹通知",
      inputSchema: { type: "object", properties: {} },
      risk: "write",
      idempotent: false,
    },
  ],
};

test("connectors: parse source supports github tree, archive and single file", () => {
  const github = parseConnectorSource(
    "https://github.com/acme/connectors/tree/main/connectors/notify",
  );
  assert.equal(github.kind, "github");
  assert.equal(github.ref, "main");
  assert.equal(github.subdir, "connectors/notify");
  assert.match(github.url, /codeload\.github\.com/);

  const archive = parseConnectorSource("https://example.com/pack.zip");
  assert.equal(archive.kind, "archive");

  const file = parseConnectorSource("https://example.com/connector.json");
  assert.equal(file.kind, "file");

  assert.throws(() => parseConnectorSource("ftp://example.com/x"), /http/);
});

test("connectors: parse package validates tools and runtime", () => {
  const parsed = parseConnectorPackage(PACKAGE);
  assert.ok(parsed);
  assert.equal(parsed.id, "test-notify");
  assert.equal(parsed.kind, "notify");
  assert.equal(parsed.tools.length, 1);
  const withHint = parseConnectorPackage({
    ...PACKAGE,
    tools: [{ ...PACKAGE.tools[0], hint: "自定义触发提示" }],
  });
  assert.equal(withHint?.tools[0]?.hint, "自定义触发提示");

  const stdio = parseConnectorPackage({
    ...PACKAGE,
    id: "echo",
    kind: "stdio",
    runtime: { type: "stdio", command: "node", args: ["main.mjs"], timeoutMs: 5_000 },
  });
  assert.equal(stdio?.runtime?.command, "node");
  assert.equal(stdio?.runtime?.timeoutMs, 5_000);

  assert.equal(parseConnectorPackage({ ...PACKAGE, tools: [] }), null);
  assert.equal(parseConnectorPackage({ ...PACKAGE, name: "bad name" }), null);
  assert.equal(
    parseConnectorPackage({ ...PACKAGE, kind: "stdio", runtime: { command: "" } }),
    null,
  );
});

test("connectors: token rotation invalidates old bridge credentials", async () => {
  const root = await tempDir();
  const local = path.join(root, "connectors", "windows-notify");
  try {
    await mkdir(local, { recursive: true });
    await writeFile(path.join(local, "connector.json"), JSON.stringify(PACKAGE, null, 2));
    const library = new ConnectorLibrary({ root, dataDir: root, localDirs: [path.dirname(local)] });
    await library.init();
    const views = await library.view({ includeToken: true });
    const token = views[0]?.token;
    assert.ok(token);
    assert.equal(library.verifyBridgeToken(token), true);
    assert.equal(library.verifyBridgeToken("wrong-token"), false);
    const newToken = await library.rotateToken();
    assert.notEqual(newToken, token);
    assert.equal(library.verifyBridgeToken(token), false);
    assert.equal(library.verifyBridgeToken(newToken), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connectors: notify input validation, bridge queue and browser fallback", async () => {
  const root = await tempDir();
  try {
    const library = new ConnectorLibrary({ root, dataDir: root, localDirs: [] });
    await library.init();
    await assert.rejects(
      () => library.sendNotify({ title: "", message: "x" }),
      /title/,
    );
    await assert.rejects(
      () => library.sendNotify({ title: "x", message: "y".repeat(2_001) }),
      /message/,
    );

    const offline = await library.sendNotify({ title: "任务完成", message: "你的任务已完成" });
    assert.equal(offline.delivered, "browser");

    const hello = library.bridgeHello("test-pc");
    assert.equal(hello.connected, true);
    const online = await library.sendNotify({ title: "任务完成", message: "你的任务已完成" });
    assert.equal(online.delivered, "bridge");
    const messages = await library.bridgePoll(hello.sessionId, 1_000);
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.title, "任务完成");
    assert.equal(messages[0]?.message, "你的任务已完成");
    await assert.rejects(() => library.bridgePoll("bad-session", 1_000), /invalid/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connectors: local package is discovered and requires trust before enable", async () => {
  const root = await tempDir();
  const local = path.join(root, "custom-connectors");
  try {
    await mkdir(path.join(local, "notify"), { recursive: true });
    await writeFile(
      path.join(local, "notify", "connector.json"),
      JSON.stringify(PACKAGE, null, 2),
    );
    const library = new ConnectorLibrary({ root, dataDir: root, localDirs: [local] });
    await library.init();
    const discovered = await library.view();
    assert.ok(discovered.some((view) => view.id === "test-notify"));
    await assert.rejects(() => library.setEnabled("test-notify", true), /trusted/);
    await library.setTrusted("test-notify", true);
    await library.setEnabled("test-notify", true);
    const enabled = await library.view();
    const view = enabled.find((item) => item.id === "test-notify");
    assert.equal(view?.enabled, true);
    assert.equal(view?.trusted, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connectors: stdio package executes only when trusted and enabled", async () => {
  const root = await tempDir();
  const local = path.join(root, "stdio-connectors", "echo");
  try {
    await mkdir(local, { recursive: true });
    await writeFile(path.join(local, "connector.json"), JSON.stringify({
      ...PACKAGE,
      id: "echo-tool",
      name: "echo-tool",
      kind: "stdio",
      tools: [
        {
          name: "connector_echo_run",
          description: "echo",
          inputSchema: { type: "object", properties: {} },
          risk: "read",
          idempotent: true,
        },
      ],
      runtime: { type: "stdio", command: process.execPath, args: ["echo.mjs"] },
    }, null, 2));
    await writeFile(
      path.join(local, "echo.mjs"),
      "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);process.stdout.write(JSON.stringify({ok:true,content:j.tool+':'+j.input.value}))});",
    );
    const library = new ConnectorLibrary({ root, dataDir: root, localDirs: [path.dirname(local)] });
    await library.init();
    await library.setTrusted("echo-tool", false);
    const before = await library.call({ connectorId: "echo-tool", tool: "connector_echo_run", input: { value: "hi" } });
    assert.equal(before.ok, false);
    assert.equal(before.error?.code, "CONNECTOR_DISABLED");

    await library.setTrusted("echo-tool", true);
    await library.setEnabled("echo-tool", true);
    const ready = (await library.view()).find((view) => view.id === "echo-tool");
    assert.equal(ready?.state, "connected");
    const after = await library.call({
      connectorId: "echo-tool",
      tool: "connector_echo_run",
      input: { value: "hi" },
    });
    assert.equal(after.ok, true);
    assert.equal(after.content, "connector_echo_run:hi");
    const failed = await library.call({
      connectorId: "echo-tool",
      tool: "connector_echo_missing",
      input: {},
    });
    assert.equal(failed.ok, false);
    const broken = (await library.view()).find((view) => view.id === "echo-tool");
    assert.equal(broken?.state, "error");
    assert.match(broken?.lastError ?? "", /上次调用失败/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connectors: hint text comes from manifests, not hardcoded tool names", () => {
  const tool = {
    name: "connector_windows_notify_send",
    description: "d",
    inputSchema: { type: "object" },
    risk: "write" as const,
    idempotent: false,
  };
  const noHint: ConnectorPackageDefinition[] = [
    { id: "a", name: "a", kind: "notify", tools: [tool] },
  ];
  assert.equal(connectorHintText(noHint), "");
  const withHint: ConnectorPackageDefinition[] = [
    { id: "b", name: "b", kind: "stdio", tools: [{ ...tool, hint: "包作者提供的提示" }] },
  ];
  assert.equal(connectorHintText(withHint), "包作者提供的提示");
  assert.equal(connectorHintText([...noHint, ...withHint]), "包作者提供的提示");
});

test("connectors: bridge helper auto-start is opt-in", async () => {
  const root = await tempDir();
  const local = path.join(root, "notify-src", "test-notify");
  try {
    await mkdir(local, { recursive: true });
    await writeFile(
      path.join(local, "connector.json"),
      JSON.stringify({ ...PACKAGE, bridge: { script: "bridge.ps1" } }, null, 2),
    );
    await writeFile(path.join(local, "bridge.ps1"), "");
    // 默认不自动拉起助手；测试环境不能真的启动 Windows 进程。
    const library = new ConnectorLibrary({ root, dataDir: root, localDirs: [path.dirname(local)] });
    await library.init();
    await library.setTrusted("test-notify", true);
    await library.setEnabled("test-notify", true);
    assert.equal(await library.startBridgeHelper("http://127.0.0.1:1"), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("connectors: full-file hash detects script change and update revokes trust", async () => {
  const root = await tempDir();
  const servedDir = path.join(root, "served");
  const archive = path.join(root, "pack.tar.gz");
  let server: ReturnType<typeof createServer> | undefined;
  try {
    await mkdir(servedDir, { recursive: true });
    await writeFile(
      path.join(servedDir, "connector.json"),
      JSON.stringify({
        ...PACKAGE,
        id: "updatable",
        name: "updatable",
        kind: "stdio",
        tools: [
          {
            name: "connector_updatable_run",
            description: "run",
            inputSchema: { type: "object", properties: {} },
            risk: "read",
            idempotent: true,
          },
        ],
        runtime: { type: "stdio", command: process.execPath, args: ["main.mjs"] },
      }, null, 2),
    );
    const script = path.join(servedDir, "main.mjs");
    await writeFile(script, "process.stdout.write('v1')");
    await run("tar", ["-czf", "pack.tar.gz", "-C", "served", "."], { cwd: root });
    server = createServer((_req, res) => {
      void readFile(archive).then((data) => {
        res.writeHead(200, { "content-type": "application/gzip" });
        res.end(data);
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}/pack.tar.gz`;

    const library = new ConnectorLibrary({ root, dataDir: root, allowPrivateNetwork: true });
    await library.init();
    const install = await library.install({ url, confirm: true });
    assert.deepEqual(install.warnings, []);
    assert.equal(install.connectors.length, 1);
    await library.setTrusted("updatable", true);
    await library.setEnabled("updatable", true);
    const changedBefore = (await library.checkUpdates()).find((item) => item.id === "updatable");
    assert.equal(changedBefore?.changed, false);

    // 只改运行时脚本，connector.json 不变；旧实现只哈希 manifest 会漏掉这个变更。
    await writeFile(script, "process.stdout.write('v2')");
    await run("tar", ["-czf", "pack.tar.gz", "-C", "served", "."], { cwd: root });
    const changedAfter = (await library.checkUpdates()).find((item) => item.id === "updatable");
    assert.equal(changedAfter?.changed, true);

    await library.update("updatable");
    const view = (await library.view()).find((item) => item.id === "updatable");
    assert.equal(view?.trusted, false);
    assert.equal(view?.enabled, false);
    assert.equal((await library.checkUpdates()).find((item) => item.id === "updatable")?.changed, false);
    assert.equal(
      await readFile(path.join(root, "installed", "updatable", "main.mjs"), "utf8"),
      "process.stdout.write('v2')",
    );
  } finally {
    if (server) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    await rm(root, { recursive: true, force: true });
  }
});
