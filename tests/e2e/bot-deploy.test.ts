import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import type { NodeDeployer } from "../../packages/host/src/node-deployer.ts";

async function start(dir: string, deployer: NodeDeployer) {
  return startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    nodeDeployer: deployer,
  });
}

test("SSH 部署 API：deploy 下发 → deployment 状态反映归属", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-deploy-api-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    const calls: Array<{ botId: string; connectionId: string; instanceId: string; credential: string }> = [];
    const fakeDeployer = {
      deploy: async (t: { botId: string; connectionId: string; instanceId: string; credential: string }) => {
        calls.push(t);
        return { ok: true, botId: t.botId, instanceId: t.instanceId, remoteHome: "/home/root/.hl/node", started: true };
      },
    } as unknown as NodeDeployer;
    server = await start(dir, fakeDeployer);
    const base = server.url.replace(/\/$/, "");
    const login = await fetch(base + "/api/auth/login", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "root", password: "rootpass" }),
    });
    const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
    assert.equal(login.status, 200);
    // 建 bot
    const cr = await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "RemoteBot" }),
    });
    assert.equal(cr.status, 201);
    const bot = await cr.json() as { id: string };
    // deploy（需 owner 权限）
    const dep = await fetch(base + "/api/bots/" + bot.id + "/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-remote" }),
    });
    assert.equal(dep.status, 200);
    const depResult = await dep.json() as { ok: boolean; started: boolean };
    assert.equal(depResult.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].botId, bot.id);
    assert.equal(calls[0].connectionId, "conn-1");
    assert.ok(calls[0].credential);
    // deployment 状态反映归属
    const status = await fetch(base + "/api/bots/" + bot.id + "/deployment", { headers: { cookie } });
    assert.equal(status.status, 200);
    const view = await status.json() as { deployment: { ownerNodeId?: string; connectionId?: string }; nodeOnline: boolean };
    assert.equal(view.deployment.ownerNodeId, "node-remote");
    assert.equal(view.deployment.connectionId, "conn-1");
    assert.equal(view.nodeOnline, false);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("绑定已有远端 Bot 实例：实例列表 → 绑定 → 撤回 → 权限", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-deploy-bind-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    const fakeDeployer = { deploy: async () => { throw new Error("should not deploy via SSH"); } } as unknown as NodeDeployer;
    server = await start(dir, fakeDeployer);
    const base = server.url.replace(/\/$/, "");
    const login = async (username: string, password: string) => {
      const res = await fetch(base + "/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      assert.equal(res.status, 200);
      return res.headers.get("set-cookie")?.split(";")[0] ?? "";
    };
    const cookie = await login("root", "rootpass");
    // 建 bot
    const cr = await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "RemoteBot" }),
    });
    assert.equal(cr.status, 201);
    const bot = await cr.json() as { id: string };
    // 签发节点凭证 + hello 上线
    const tok = await fetch(base + "/api/nodes/node-remote/token", { method: "POST", headers: { cookie } });
    assert.equal(tok.status, 200);
    const { token } = await tok.json() as { token: string };
    const hello = await fetch(base + "/api/nodes/hello", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "node-remote", role: "bot-node", capabilities: { version: 1, capabilities: [] }, credential: token }),
    });
    assert.equal(hello.status, 200);
    // 实例列表包含已接入实例
    const nodesRes = await fetch(base + "/api/nodes", { headers: { cookie } });
    assert.equal(nodesRes.status, 200);
    const nodesBody = await nodesRes.json() as { instances: Array<{ instanceId: string; online: boolean }> };
    assert.ok(nodesBody.instances.some((n) => n.instanceId === "node-remote" && n.online));
    // 绑定已有实例（不需要 SSH 下发）
    const bind = await fetch(base + "/api/bots/" + bot.id + "/deployment", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "node-remote", workspace: "/home/root/proj" }),
    });
    assert.equal(bind.status, 200);
    const bindBody = await bind.json() as { ok: boolean; deployment: { ownerNodeId?: string; workspace?: string } };
    assert.equal(bindBody.ok, true);
    assert.equal(bindBody.deployment.ownerNodeId, "node-remote");
    assert.equal(bindBody.deployment.workspace, "/home/root/proj");
    const status = await fetch(base + "/api/bots/" + bot.id + "/deployment", { headers: { cookie } });
    const view = await status.json() as { deployment: { ownerNodeId?: string; workspace?: string }; nodeOnline: boolean };
    assert.equal(view.deployment.ownerNodeId, "node-remote");
    assert.equal(view.deployment.workspace, "/home/root/proj");
    assert.equal(view.nodeOnline, true);
    // 未知节点 → 404；非绝对路径 → 422
    const unknown = await fetch(base + "/api/bots/" + bot.id + "/deployment", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "node-unknown", workspace: "/home/root/proj" }),
    });
    assert.equal(unknown.status, 404);
    const badPath = await fetch(base + "/api/bots/" + bot.id + "/deployment", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "node-remote", workspace: "relative/path" }),
    });
    assert.equal(badPath.status, 422);
    // 撤回部署
    const undeploy = await fetch(base + "/api/bots/" + bot.id + "/undeploy", { method: "POST", headers: { cookie } });
    assert.equal(undeploy.status, 200);
    const after = await fetch(base + "/api/bots/" + bot.id + "/deployment", { headers: { cookie } });
    const afterView = await after.json() as { deployment: { ownerNodeId?: string; workspace?: string }; nodeOnline: boolean };
    assert.equal(afterView.deployment.ownerNodeId, undefined);
    assert.equal(afterView.deployment.workspace, undefined);
    assert.equal(afterView.nodeOnline, false);
    // 普通 member 无 node:manage 权限
    const createMember = await fetch(base + "/api/auth/users", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "member1", password: "mp", role: "member" }),
    });
    assert.equal(createMember.status, 201);
    const memberCookie = await login("member1", "mp");
    const memberNodes = await fetch(base + "/api/nodes", { headers: { cookie: memberCookie } });
    assert.equal(memberNodes.status, 403);
    const memberBind = await fetch(base + "/api/bots/" + bot.id + "/deployment", {
      method: "POST", headers: { cookie: memberCookie, "content-type": "application/json" },
      body: JSON.stringify({ instanceId: "node-remote", workspace: "/home/root/proj" }),
    });
    assert.equal(memberBind.status, 403);
    const memberUndeploy = await fetch(base + "/api/bots/" + bot.id + "/undeploy", { method: "POST", headers: { cookie: memberCookie } });
    assert.equal(memberUndeploy.status, 403);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("新增远端实例 API：选 SSH 主机部署 → 实例登记 → 失败清理与权限", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-node-deploy-"));
  const prevUser = process.env.HL_ADMIN_USER;
  const prevPass = process.env.HL_ADMIN_PASSWORD;
  process.env.HL_ADMIN_USER = "root";
  process.env.HL_ADMIN_PASSWORD = "rootpass";
  let server: RunningWebServer | undefined;
  try {
    const calls: Array<{ connectionId: string; instanceId: string; port: number; credential: string }> = [];
    let fail = false;
    const fakeDeployer = {
      deploy: async (t: { connectionId: string; instanceId: string; port: number; credential: string }) => {
        calls.push(t);
        return {
          ok: !fail,
          botId: "",
          instanceId: t.instanceId,
          remoteHome: "/home/root/.hl/node",
          remoteHost: "1.2.3.4",
          endpoint: "http://1.2.3.4:" + t.port,
          started: !fail,
          ...(fail ? { error: "deploy failed" } : {}),
        };
      },
    } as unknown as NodeDeployer;
    server = await start(dir, fakeDeployer);
    const base = server.url.replace(/\/$/, "");
    const login = async (username: string, password: string) => {
      const res = await fetch(base + "/api/auth/login", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
      });
      assert.equal(res.status, 200);
      return res.headers.get("set-cookie")?.split(";")[0] ?? "";
    };
    const cookie = await login("root", "rootpass");

    const dep = await fetch(base + "/api/nodes/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-new", port: 18789 }),
    });
    assert.equal(dep.status, 200);
    const depResult = await dep.json() as { ok: boolean; started: boolean; remoteHome: string; endpoint: string };
    assert.equal(depResult.ok, true);
    assert.equal(depResult.started, true);
    assert.equal(depResult.endpoint, "http://1.2.3.4:18789");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].connectionId, "conn-1");
    assert.equal(calls[0].port, 18789);
    assert.ok(calls[0].credential);

    const list = await fetch(base + "/api/nodes", { headers: { cookie } });
    const listData = await list.json() as { instances: Array<{ instanceId: string; endpoint?: string; online: boolean; connectionId?: string }> };
    const nodeNew = listData.instances.find((i) => i.instanceId === "node-new");
    assert.ok(nodeNew);
    assert.equal(nodeNew!.endpoint, "http://1.2.3.4:18789");
    assert.equal(nodeNew!.connectionId, "conn-1");

    // 同实例重新部署：用于覆盖模板，成功且记录新模板
    const customTpl = await fetch(base + "/api/remote-bot-templates", {
      method: "PUT", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "仅工具", capabilities: ["tools"] }),
    });
    assert.equal(customTpl.status, 200);
    const customTplData = await customTpl.json() as { template: { id: string } };
    const redeploy = await fetch(base + "/api/nodes/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-new", port: 18789, templateId: customTplData.template.id }),
    });
    assert.equal(redeploy.status, 200);
    const listAfterRedeploy = await fetch(base + "/api/nodes", { headers: { cookie } });
    const afterData = await listAfterRedeploy.json() as { instances: Array<{ instanceId: string; deployTemplateName?: string }> };
    assert.equal(afterData.instances.find((i) => i.instanceId === "node-new")?.deployTemplateName, "仅工具");

    const badId = await fetch(base + "/api/nodes/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "Bad_ID", port: 18789 }),
    });
    assert.equal(badId.status, 422);

    const badPort = await fetch(base + "/api/nodes/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-bad-port", port: 70000 }),
    });
    assert.equal(badPort.status, 422);

    // 部署失败不留已登记实例
    fail = true;
    const failed = await fetch(base + "/api/nodes/deploy", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-failed", port: 18789 }),
    });
    assert.equal(failed.status, 502);
    const failedBody = await failed.json() as { error?: { code?: string; message?: string } };
    assert.equal(failedBody.error?.code, "DEPLOY_FAILED");
    assert.equal(failedBody.error?.message, "deploy failed");
    const list2 = await fetch(base + "/api/nodes", { headers: { cookie } });
    const list2Data = await list2.json() as { instances: Array<{ instanceId: string }> };
    assert.ok(!list2Data.instances.some((i) => i.instanceId === "node-failed"));

    const createMember = await fetch(base + "/api/auth/users", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "member2", password: "mp", role: "member" }),
    });
    assert.equal(createMember.status, 201);
    const memberCookie = await login("member2", "mp");
    const memberDeploy = await fetch(base + "/api/nodes/deploy", {
      method: "POST", headers: { cookie: memberCookie, "content-type": "application/json" },
      body: JSON.stringify({ connectionId: "conn-1", instanceId: "node-member" }),
    });
    assert.equal(memberDeploy.status, 403);
  } finally {
    if (prevUser === undefined) delete process.env.HL_ADMIN_USER; else process.env.HL_ADMIN_USER = prevUser;
    if (prevPass === undefined) delete process.env.HL_ADMIN_PASSWORD; else process.env.HL_ADMIN_PASSWORD = prevPass;
    await server?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
