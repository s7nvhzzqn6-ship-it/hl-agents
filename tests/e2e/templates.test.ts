import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createGatewayUser, gatewayLogin, inviteGatewayUserToHost, startTestGateway, type TestGateway } from "../fixtures/gateway-auth.ts";

async function start(dir: string, gatewayUrl: string) {
  return startWebServer({
    config: { apiKey: "fake", baseUrl: "http://fake", model: "fake", workspace: path.join(dir, "ws"), maxSteps: 4, maxToolCalls: 4, configPath: null },
    provider: new FakeProvider([]),
    allowBash: false,
    dataDir: path.join(dir, "data"),
    botsDir: path.join(dir, "bots"),
    skillsDir: path.join(dir, "skills"),
    port: 0,
    gatewayUrl,
  });
}

test("两类模板：CRUD / 隔离 / 创建 Bot 套用 / 导入导出闭环", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-templates-"));
  let server: RunningWebServer | undefined;
  let gateway: TestGateway | undefined;
  try {
    gateway = await startTestGateway(dir);
    const gwBase = gateway.gwBase;
    const adminGatewayCookie = await gatewayLogin(gwBase, "root", "rootpass");
    await createGatewayUser(gwBase, adminGatewayCookie, "member1", "member1-pass", "member");
    server = await start(dir, gwBase);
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

    // 远端部署模板 CRUD
    const tplList = await fetch(base + "/api/remote-bot-templates", { headers: { cookie } });
    assert.equal(tplList.status, 200);
    const tplData = await tplList.json() as { templates: Array<{ id: string; builtin?: boolean }> };
    assert.ok(tplData.templates.some((t) => t.id === "full" && t.builtin));
    const created = await fetch(base + "/api/remote-bot-templates", {
      method: "PUT", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "仅工具", capabilities: ["tools"] }),
    });
    assert.equal(created.status, 200);
    const createdData = await created.json() as { template: { id: string } };
    assert.ok(createdData.template.id);
    const delBuiltin = await fetch(base + "/api/remote-bot-templates/full", { method: "DELETE", headers: { cookie } });
    assert.equal(delBuiltin.status, 403);
    const delCustom = await fetch(base + "/api/remote-bot-templates/" + createdData.template.id, { method: "DELETE", headers: { cookie } });
    assert.equal(delCustom.status, 200);

    // Bot 模板：从现有 Bot 另存 → 带模板创建 Bot
    const cr = await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "SourceBot" }),
    });
    assert.equal(cr.status, 201);
    const bot = await cr.json() as { id: string };
    const save = await fetch(base + "/api/bots/" + bot.id + "/save-template", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "编码模板", description: "编码配置" }),
    });
    assert.equal(save.status, 201);
    const saved = await save.json() as { template: { id: string } };
    const botList = await fetch(base + "/api/bot-templates", { headers: { cookie } });
    assert.equal(botList.status, 200);
    const botTplData = await botList.json() as { templates: Array<{ id: string }> };
    assert.ok(botTplData.templates.some((t) => t.id === saved.template.id));

    const createdWithTpl = await fetch(base + "/api/bots", {
      method: "POST", headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ name: "FromTemplate", templateId: saved.template.id }),
    });
    assert.equal(createdWithTpl.status, 201);
    const fromTpl = await createdWithTpl.json() as { id: string; botTemplateId?: string };
    assert.equal(fromTpl.botTemplateId, saved.template.id);

    // 用户隔离：member 看不到 owner 的 Bot 模板（需先成为这台 Host 的成员才能登录 Host）
    const memberGatewayCookie = await gatewayLogin(gwBase, "member1", "member1-pass");
    await inviteGatewayUserToHost(gwBase, adminGatewayCookie, memberGatewayCookie);
    const memberCookie = await login("member1", "member1-pass");
    const memberList = await fetch(base + "/api/bot-templates", { headers: { cookie: memberCookie } });
    const memberData = await memberList.json() as { templates: Array<{ id: string }> };
    assert.ok(!memberData.templates.some((t) => t.id === saved.template.id));
    const memberDeploy = await fetch(base + "/api/remote-bot-templates", { headers: { cookie: memberCookie } });
    assert.equal(memberDeploy.status, 403);

    // 导出 Bot 模板 → 导入（同一环境，冲突跳过）
    const exported = await fetch(base + "/api/bot-templates/" + saved.template.id + "/export", { headers: { cookie } });
    assert.equal(exported.status, 200);
    assert.ok((exported.headers.get("content-type") ?? "").includes("application/zip"));
    const zipBuf = await exported.arrayBuffer();
    const preview = await fetch(base + "/api/templates/import/preview", {
      method: "POST", headers: { cookie, "content-type": "application/zip" }, body: zipBuf,
    });
    assert.equal(preview.status, 200);
    const previewData = await preview.json() as { kind: string; name: string };
    assert.equal(previewData.kind, "bot");
    assert.equal(previewData.name, "编码模板");
    const imported = await fetch(base + "/api/templates/import?conflict=skip", {
      method: "POST", headers: { cookie, "content-type": "application/zip" }, body: zipBuf,
    });
    assert.equal(imported.status, 200);
    const importData = await imported.json() as { templateId: string; ok: boolean };
    assert.equal(importData.ok, true);
    assert.ok(importData.templateId);
  } finally {
    await server?.close();
    await gateway?.gateway.close();
    await rm(dir, { recursive: true, force: true });
  }
});
