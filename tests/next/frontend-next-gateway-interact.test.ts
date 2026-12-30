import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import path from "node:path";
import { test } from "vitest";
import { chromium } from "playwright";
import { FakeProvider } from "../fixtures/fake-provider.ts";
import { createTestHost } from "../fixtures/test-host.ts";

test("新前端 Gateway 模式点击交互：好友分组、连接页 Tab、邀请中心、共享群聊页", async (t) => {
  const staticDir = path.resolve("apps/web/dist");
  if (!existsSync(path.join(staticDir, "index.html"))) {
    t.skip("前端静态资源未构建（apps/web/dist），请先执行 pnpm web:build");
    return;
  }
  const host = await createTestHost({
    provider: new FakeProvider([]),
    allowBash: false,
    overrides: { maxSteps: 2, maxToolCalls: 2 },
    extraServerOptions: { staticDir },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    try {
      browser = await chromium.launch({ headless: true });
    } catch (error) {
      t.skip("Playwright Chromium 不可用：" + (error instanceof Error ? error.message : String(error)));
      return;
    }
    const context = await browser.newContext({ viewport: { width: 1360, height: 900 } });
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    const now = Date.now();
    const room = {
      id: "sroom-1",
      name: "共享测试群",
      ownerUserId: "f1",
      ownerName: "小明",
      revision: 1,
      members: [
        { id: "u1", kind: "user", userId: "f1", nickname: "小明", role: "owner", joinedSeq: 0, online: true, isMe: false },
        { id: "u2", kind: "user", userId: "me", nickname: "测试用户", role: "member", joinedSeq: 1, online: true, isMe: true },
        { id: "b1", kind: "bot", botId: "bot1", ownerUserId: "f1", ownerName: "小明", nickname: "小明Bot", joinedSeq: 0, online: true, isMine: false, respondTo: "mention_only", allowBotHandoff: false, capabilityProfile: "safe" },
      ],
      replyMode: { kind: "mentions" },
      autoHandoff: { enabled: true, maxAutoTurns: 3 },
      createdAt: now - 5000,
      updatedAt: now,
      myJoinedSeq: 1,
      myRole: "member",
      lastReadSeq: 1,
      lastSeq: 2,
    };
    const timeline = {
      room,
      items: [
        { kind: "notice", notice: { id: "n1", seq: 1, text: "测试用户 加入了群聊", createdAt: now - 4000 } },
        { kind: "post", post: { id: "p1", seq: 2, author: { kind: "user", userId: "f1", name: "小明", isOwner: true, isMe: false }, text: "共享群历史消息", createdAt: now, turns: [] } },
      ],
      hasMore: false,
      lastSeq: 2,
      pendingApprovalForMe: false,
      approvalsForMe: [],
      now,
    };
    await page.route("**/api/meta", async (route) => {
      const original = await route.fetch();
      const body = (await original.json()) as Record<string, unknown>;
      await route.fulfill({ json: { ...body, gatewayMode: true } });
    });
    await page.route("**/gateway-api/api/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const pathname = url.pathname.replace(/^\/gateway-api/, "");
      const method = request.method();
      const json = (value: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
      if (pathname === "/api/auth/me") {
        return json({ user: { id: "me", name: "测试用户", role: "member" }, privacy: { searchableByHandle: true, requestPolicy: "everyone", showOnline: true } });
      }
      if (pathname === "/api/friends") {
        return json({
          friends: [{ user: { id: "f1", name: "小明" }, friendSince: now - 10000, remark: "好友小明", groupId: "g1", online: true }],
          groups: [{ id: "g1", name: "同事", order: 0, createdAt: now, updatedAt: now }],
        });
      }
      if (pathname === "/api/friends/requests") return json({ incoming: [], outgoing: [] });
      if (pathname === "/api/friends/blocks") return json({ blocks: [] });
      if (pathname === "/api/dm/conversations") return json({ conversations: [] });
      if (pathname === "/api/rooms/invites") {
        return json({
          incoming: [
            {
              id: "inv1",
              kind: "user_invite",
              roomId: "sroom-1",
              roomName: "共享测试群",
              inviterUserId: "f1",
              inviterName: "小明",
              targetUserId: "me",
              status: "pending",
              createdAt: now,
              expiresAt: now + 86400000,
              askBot: true,
            },
          ],
          outgoing: [],
        });
      }
      if (pathname === "/api/rooms") {
        return json({
          rooms: [
            {
              id: "sroom-1",
              name: "共享测试群",
              ownerUserId: "f1",
              ownerName: "小明",
              memberCount: 2,
              botCount: 1,
              unreadCount: 0,
              needsYouCount: 0,
              primaryStatus: "idle",
              lastMessage: { authorName: "小明", text: "共享群历史消息", at: now },
              lastActivityAt: now,
              myRole: "member",
            },
          ],
        });
      }
      if (pathname === "/api/rooms/sroom-1/timeline") return json(timeline);
      if (pathname === "/api/rooms/sroom-1/read" && method === "POST") return json({ room });
      if (pathname === "/api/rooms/sroom-1/posts" && method === "POST") {
        const posted = JSON.parse(request.postData() ?? "{}") as { text?: string };
        const post = {
          id: "p2",
          seq: 3,
          author: { kind: "user" as const, userId: "me", name: "测试用户", isOwner: false, isMe: true },
          text: posted.text ?? "",
          createdAt: now + 1,
          turns: [],
        };
        room.lastSeq = 3;
        timeline.lastSeq = 3;
        timeline.items.push({ kind: "post", post } as (typeof timeline.items)[number]);
        return json({ room, post });
      }
      if (pathname === "/api/rooms/sroom-1") return json({ room });
      return json({ ok: true });
    });

    await page.goto(host.baseUrl + "/connections", { waitUntil: "domcontentloaded" });
    await page.getByRole("heading", { name: "好友与私聊", level: 1 }).waitFor({ timeout: 15_000 });
    // 侧栏好友按分组显示
    await page.getByText("同事").first().waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: "打开私聊 好友小明" }).waitFor();
    // 连接页三个 Tab 点击
    for (const tab of ["好友", "私聊", "邀请中心"]) {
      await page.getByRole("tab", { name: new RegExp(tab) }).click();
    }
    await page.getByText("共享测试群").first().waitFor({ timeout: 10_000 });
    await page.getByRole("button", { name: /接受邀请/ }).waitFor();
    await page.getByRole("button", { name: /请带一个自己的 Bot|带一个/ }).first().waitFor().catch(() => undefined);
    await page.getByRole("tab", { name: /好友/ }).click();
    await page.getByText("好友小明").first().waitFor();
    await page.getByRole("button", { name: "打开私聊 好友小明" }).click();
    await page.waitForURL(/\/connections\?dm=f1/, { timeout: 10_000 });

    // 侧栏共享群聊 → 点击进入共享群聊页 → 发送消息 → 关闭返回连接页
    await page.getByRole("button", { name: "打开共享群聊 共享测试群" }).click().catch(async () => {
      // 侧栏行没有 aria-label 时按文本点击
      await page.getByText("共享测试群").first().click();
    });
    await page.waitForURL(/\/rooms\/shared\/sroom-1/, { timeout: 10_000 });
    await page.getByRole("heading", { name: "共享测试群", level: 1 }).waitFor({ timeout: 15_000 });
    await page.getByText("共享群历史消息").first().waitFor({ timeout: 10_000 });
    const composer = page.getByLabel("共享群聊输入框");
    await composer.waitFor({ timeout: 10_000 });
    // @ 候选：输入前缀显示成员/Bot，Enter 选中后写入完整 @称呼，并显示回答对象提示。
    await composer.fill("请 @小明B");
    const mentionList = page.getByRole("listbox", { name: "提及成员" });
    await mentionList.waitFor({ state: "visible", timeout: 5_000 });
    await mentionList.getByRole("option", { name: /小明Bot/ }).waitFor({ timeout: 5_000 });
    await composer.press("Enter");
    assert.equal(await composer.inputValue(), "请 @小明Bot ");
    await page.getByText("将询问 @小明Bot").waitFor({ state: "visible", timeout: 5_000 });
    // 机器人入口不能显示未读/数量气泡。
    assert.equal((await page.getByRole("button", { name: "我的 Bot 在群里" }).innerText()).trim(), "");

    await composer.fill("共享群点击测试");
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await page.getByText("共享群点击测试").first().waitFor({ timeout: 10_000 });
    const ownMessage = page.locator('[data-message-own="true"]').filter({ hasText: "共享群点击测试" });
    await ownMessage.waitFor({ state: "visible", timeout: 5_000 });
    // IM 式左右气泡：别人的消息靠左，自己的消息靠右。
    const ownBox = await ownMessage.locator('[data-message-bubble="true"]').boundingBox();
    const otherBox = await page
      .locator('[data-message-own="false"]')
      .filter({ hasText: "共享群历史消息" })
      .locator('[data-message-bubble="true"]')
      .boundingBox();
    assert.ok(ownBox && otherBox, "消息气泡应有布局盒子");
    assert.ok(ownBox.x > otherBox.x + 100, `自己的消息应靠右：own=${ownBox.x}, other=${otherBox.x}`);
    await page.getByRole("button", { name: "关闭页面" }).click();
    await page.waitForURL(/\/connections/, { timeout: 10_000 });

    assert.deepEqual(pageErrors, [], pageErrors.join("\n"));
    await context.close();
  } finally {
    await browser?.close().catch(() => undefined);
  }
});
