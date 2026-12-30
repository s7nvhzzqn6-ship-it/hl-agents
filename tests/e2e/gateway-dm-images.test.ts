import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { encodeDmImageContent } from "@hl/contracts";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=",
  "base64",
);

function cookieOf(res: Response): string {
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

async function jsonApi(
  base: string,
  method: string,
  pathname: string,
  options: { cookie?: string; body?: unknown } = {},
): Promise<{ status: number; body: any; res: Response }> {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, res };
}

async function setup(base: string, gateway: RunningGateway) {
  assert.ok(gateway.bootstrapToken);
  const ownerRes = await jsonApi(base, "POST", "/api/bootstrap", {
    body: { token: gateway.bootstrapToken, username: "admin", password: "admin-pass" },
  });
  const owner = cookieOf(ownerRes.res);
  for (const name of ["alice", "bob", "carol"]) {
    await jsonApi(base, "POST", "/api/auth/users", {
      cookie: owner,
      body: { username: name, password: name + "-pass", role: "member" },
    });
  }
  const alice = cookieOf((await jsonApi(base, "POST", "/api/auth/login", { body: { username: "alice", password: "alice-pass" } })).res);
  const bob = cookieOf((await jsonApi(base, "POST", "/api/auth/login", { body: { username: "bob", password: "bob-pass" } })).res);
  const carol = cookieOf((await jsonApi(base, "POST", "/api/auth/login", { body: { username: "carol", password: "carol-pass" } })).res);
  const bobMe = await jsonApi(base, "GET", "/api/auth/me", { cookie: bob });
  const req = await jsonApi(base, "POST", "/api/friends/requests", { cookie: alice, body: { handle: "bob" } });
  await jsonApi(base, "POST", `/api/friends/requests/${req.body.request.id}/accept`, { cookie: bob });
  const opened = await jsonApi(base, "POST", "/api/dm/conversations", {
    cookie: alice,
    body: { userId: bobMe.body.user.id },
  });
  return { alice, bob, carol, conversationId: opened.body.conversation.id as string };
}

test("Gateway 私聊图片：上传、发送标记、参与者读取与越权拒绝", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-dm-image-"));
  const gateway = await startGateway({ dataDir: path.join(dir, "gateway"), port: 0 });
  const base = gateway.url.replace(/\/$/, "");
  try {
    const { alice, bob, carol, conversationId } = await setup(base, gateway);

    const upload = await fetch(
      `${base}/api/dm/conversations/${encodeURIComponent(conversationId)}/images`,
      {
        method: "POST",
        headers: {
          cookie: alice,
          "content-type": "image/png",
          "x-file-name": encodeURIComponent("截图.png"),
        },
        body: PNG_1X1,
      },
    );
    assert.equal(upload.status, 201);
    const uploadBody = (await upload.json()) as any;
    assert.equal(uploadBody.image.mime, "image/png");
    assert.equal(uploadBody.image.name, "截图.png");
    assert.equal(uploadBody.image.size, PNG_1X1.length);

    const invalidType = await fetch(
      `${base}/api/dm/conversations/${encodeURIComponent(conversationId)}/images`,
      {
        method: "POST",
        headers: { cookie: alice, "content-type": "text/plain" },
        body: "not image",
      },
    );
    assert.equal(invalidType.status, 415);

    const fakePng = await fetch(
      `${base}/api/dm/conversations/${encodeURIComponent(conversationId)}/images`,
      {
        method: "POST",
        headers: { cookie: alice, "content-type": "image/png" },
        body: "not png",
      },
    );
    assert.equal(fakePng.status, 422);

    const forbiddenUpload = await fetch(
      `${base}/api/dm/conversations/${encodeURIComponent(conversationId)}/images`,
      {
        method: "POST",
        headers: { cookie: carol, "content-type": "image/png" },
        body: PNG_1X1,
      },
    );
    assert.equal(forbiddenUpload.status, 403);

    const sent = await jsonApi(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: alice,
      body: {
        content: encodeDmImageContent(uploadBody.image, "看这张图"),
        clientMessageId: "img-1",
      },
    });
    assert.equal(sent.status, 201);
    assert.equal(sent.body.message.image.id, uploadBody.image.id);
    assert.equal(sent.body.message.content, "看这张图");

    const history = await jsonApi(base, "GET", `/api/dm/conversations/${conversationId}/messages?limit=20`, {
      cookie: bob,
    });
    assert.equal(history.body.messages.length, 1);
    assert.equal(history.body.messages[0].image.id, uploadBody.image.id);
    assert.equal(history.body.messages[0].content, "看这张图");

    const imageUrl = `${base}/api/dm/images/${encodeURIComponent(uploadBody.image.id)}`;
    const fetched = await fetch(imageUrl, { headers: { cookie: bob } });
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await fetched.arrayBuffer()), PNG_1X1);

    const anon = await fetch(imageUrl);
    assert.equal(anon.status, 401);
    const outsider = await fetch(imageUrl, { headers: { cookie: carol } });
    assert.equal(outsider.status, 403);

    // 发送标记里的图片 id 不存在时拒绝
    const bogus = await jsonApi(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: alice,
      body: {
        content: encodeDmImageContent({ id: "00000000-0000-0000-0000-000000000000", name: "x.png", mime: "image/png", size: 1 }),
      },
    });
    assert.equal(bogus.status, 422);
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
