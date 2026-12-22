import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { NodeDeployer } from "../../packages/host/src/node-deployer.ts";
import { FakeProvider } from "../fixtures/fake-provider.ts";

interface FakeNode {
  server: http.Server;
  port: number;
  calls: Array<{ path: string; body: Record<string, unknown> }>;
}

async function startFakeNode(): Promise<FakeNode> {
  const calls: FakeNode["calls"] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let body: Record<string, unknown> = {};
      try { body = text ? JSON.parse(text) as Record<string, unknown> : {}; } catch { /* ignore */ }
      const send = (value: unknown, status = 200): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (url.pathname === "/health") {
        send({ ok: true, instanceId: "node-ws", protocolVersion: 2, bots: [{ botId: "remote-ws-bot", status: "running", port: 20001 }] });
        return;
      }
      if (url.pathname.endsWith("/ensure")) {
        calls.push({ path: url.pathname, body });
        send({ ok: true, botId: "remote-ws-bot", status: "running", port: 20001 });
        return;
      }
      if (url.pathname.endsWith("/fs")) {
        calls.push({ path: url.pathname, body });
        const op = String(body.op ?? "");
        const p = String(body.path ?? "");
        const isRoot = p === "/remote-ws";
        if (op === "realpath") { send({ ok: true, realpath: p }); return; }
        if (op === "stat" || op === "lstat" || op === "isDirectory") {
          send({ ok: true, stats: { isFile: !isRoot, isDirectory: isRoot, isSymbolicLink: false, size: isRoot ? 0 : 6, mode: 0o644, mtimeMs: 1 } });
          return;
        }
        if (op === "readdir") {
          const entry = { name: "hello.txt", isFile: true, isDirectory: false, isSymbolicLink: false, size: 6 };
          send({ ok: true, ...(body.withFileTypes ? { dirents: [entry] } : { entries: ["hello.txt"] }) });
          return;
        }
        if (op === "readFile" || op === "readFileBuffer") {
          send({ ok: true, data: Buffer.from("hello\n").toString("base64") });
          return;
        }
        send({ ok: true });
        return;
      }
      if (url.pathname.endsWith("/exec")) {
        calls.push({ path: url.pathname, body });
        const command = String(body.command ?? "");
        if (command.includes("--is-inside-work-tree")) { send({ ok: true, code: 0, stdout: "true\n", stderr: "" }); return; }
        if (command.includes("--show-current")) { send({ ok: true, code: 0, stdout: "main\n", stderr: "" }); return; }
        if (command.includes("--porcelain")) { send({ ok: true, code: 0, stdout: " M hello.txt\n", stderr: "" }); return; }
        if (command.includes("--numstat")) { send({ ok: true, code: 0, stdout: "1\t0\thello.txt\n", stderr: "" }); return; }
        if (command.includes("diff")) { send({ ok: true, code: 0, stdout: "diff --git a/hello.txt b/hello.txt\n", stderr: "" }); return; }
        send({ ok: true, code: 0, stdout: "", stderr: "" });
        return;
      }
      send({ ok: false, error: "not found" }, 404);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return { server, port: typeof address === "object" && address ? address.port : 0, calls };
}

test("远端部署 Bot：workspace API 与 git 状态经节点执行器访问远端目录", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-ws-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  const node = await startFakeNode();
  let server: Awaited<ReturnType<typeof startWebServer>> | undefined;
  t.after(async () => {
    await server?.close();
    await new Promise<void>((resolve) => node.server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
  });
  const fakeDeployer = {
    deploy: async (target: { botId: string; instanceId: string; port: number }) => ({
      ok: true, botId: target.botId, instanceId: target.instanceId,
      remoteHome: "/x", remoteHost: "127.0.0.1",
      endpoint: `http://127.0.0.1:${node.port}`, started: true,
    }),
  } as unknown as NodeDeployer;
  server = await startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    nodeDeployer: fakeDeployer,
  });
  const base = server.url.replace(/\/$/, "");
  const login = await fetch(base + "/api/auth/login", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "root", password: "rootpass" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  const headers = { cookie, "content-type": "application/json", origin: base };
  const created = await fetch(base + "/api/bots", {
    method: "POST", headers,
    body: JSON.stringify({ id: "remote-ws-bot", name: "Remote WS Bot" }),
  });
  assert.equal(created.status, 201);
  const deployed = await fetch(base + "/api/bots/remote-ws-bot/deploy", {
    method: "POST", headers,
    body: JSON.stringify({ connectionId: "conn-ws", instanceId: "node-ws", port: node.port, workspace: "/remote-ws", templateId: "full" }),
  });
  assert.equal(deployed.status, 200, await deployed.clone().text());

  const info = await (await fetch(base + "/api/bots/remote-ws-bot/workspace/info", { headers: { cookie } })).json() as { root: string; available: boolean };
  assert.deepEqual(info, { root: "remote-ws", available: true });
  const tree = await (await fetch(base + "/api/bots/remote-ws-bot/workspace/tree", { headers: { cookie } })).json() as {
    root: string; entries: Array<{ name: string; path: string; kind: string; size?: number }>;
  };
  assert.equal(tree.root, "remote-ws");
  assert.deepEqual(tree.entries, [{ name: "hello.txt", path: "hello.txt", kind: "file", size: 6 }]);
  const download = await fetch(base + "/api/bots/remote-ws-bot/workspace/file?path=hello.txt", { headers: { cookie } });
  assert.equal(download.status, 200);
  assert.equal(await download.text(), "hello\n");
  const git = await (await fetch(base + "/api/bots/remote-ws-bot/workspace/git-status", { headers: { cookie } })).json() as {
    available: boolean; branch: string; changes: Array<{ path: string; mark: string }>;
  };
  assert.equal(git.available, true);
  assert.equal(git.branch, "main");
  assert.equal(git.changes[0]?.path, "hello.txt");
  // git 状态必须经节点 /exec（远端工作区），不是宿主本地 git
  assert.ok(node.calls.some((call) => call.path.endsWith("/exec") && String(call.body.command ?? "").includes("git")));
});
