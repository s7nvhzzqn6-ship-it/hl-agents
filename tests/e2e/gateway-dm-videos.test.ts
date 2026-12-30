import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startGateway, type RunningGateway } from "@hl/gateway";
import { encodeDmVideoContent } from "@hl/contracts";

const FAKE_MP4 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00,
  0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x32,
]);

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
  const owner = cookieOf(
    (
      await jsonApi(base, "POST", "/api/bootstrap", {
        body: { token: gateway.bootstrapToken, username: "admin", password: "admin-pass" },
      })
    ).res,
  );
  for (const name of ["alice", "bob", "carol"]) {
    await jsonApi(base, "POST", "/api/auth/users", {
      cookie: owner,
      body: { username: name, password: name + "-pass", role: "member" },
    });
  }
  const alice = cookieOf(
    (await jsonApi(base, "POST", "/api/auth/login", { body: { username: "alice", password: "alice-pass" } })).res,
  );
  const bob = cookieOf(
    (await jsonApi(base, "POST", "/api/auth/login", { body: { username: "bob", password: "bob-pass" } })).res,
  );
  const carol = cookieOf(
    (await jsonApi(base, "POST", "/api/auth/login", { body: { username: "carol", password: "carol-pass" } })).res,
  );
  const bobMe = await jsonApi(base, "GET", "/api/auth/me", { cookie: bob });
  const req = await jsonApi(base, "POST", "/api/friends/requests", {
    cookie: alice,
    body: { handle: "bob" },
  });
  await jsonApi(base, "POST", `/api/friends/requests/${req.body.request.id}/accept`, { cookie: bob });
  const opened = await jsonApi(base, "POST", "/api/dm/conversations", {
    cookie: alice,
    body: { userId: bobMe.body.user.id },
  });
  return { alice, bob, carol, conversationId: opened.body.conversation.id as string };
}

test("Gateway 私聊视频：上传、Range 播放、发送标记与越权拒绝", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-gateway-dm-video-"));
  const gateway = await startGateway({ dataDir: path.join(dir, "gateway"), port: 0 });
  const base = gateway.url.replace(/\/$/, "");
  try {
    const { alice, bob, carol, conversationId } = await setup(base, gateway);

    const upload = await fetch(
      `${base}/api/dm/conversations/${encodeURIComponent(conversationId)}/videos`,
      {
        method: "POST",
        headers: {
          cookie: alice,
          "content-type": "video/mp4",
          "x-file-name": encodeURIComponent("演示.mp4"),
          "x-video-duration-ms": "12345",
          "x-video-width": "1920",
          "x-video-height": "1080",
        },
        body: FAKE_MP4,
      },
    );
    assert.equal(upload.status, 201);
    const uploadBody = (await upload.json()) as any;
    assert.equal(uploadBody.video.mime, "video/mp4");
    assert.equal(uploadBody.video.name, "演示.mp4");
    assert.equal(uploadBody.video.size, FAKE_MP4.length);
    assert.equal(uploadBody.video.durationMs, 12345);
    assert.equal(uploadBody.video.width, 1920);
    assert.equal(uploadBody.video.height, 1080);

    const invalidMagic = await fetch(
      `${base}/api/dm/conversations/${encodeURIComponent(conversationId)}/videos`,
      {
        method: "POST",
        headers: { cookie: alice, "content-type": "video/mp4" },
        body: "not mp4",
      },
    );
    assert.equal(invalidMagic.status, 422);

    const sent = await jsonApi(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: alice,
      body: {
        content: encodeDmVideoContent(uploadBody.video, "视频说明"),
        clientMessageId: "vid-1",
      },
    });
    assert.equal(sent.status, 201);
    assert.equal(sent.body.message.video.id, uploadBody.video.id);
    assert.equal(sent.body.message.content, "视频说明");

    const mediaUrl = `${base}/api/dm/media/${encodeURIComponent(uploadBody.video.id)}`;
    const full = await fetch(mediaUrl, { headers: { cookie: bob } });
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "video/mp4");
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), FAKE_MP4);

    const partial = await fetch(mediaUrl, {
      headers: { cookie: bob, range: "bytes=0-7" },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), `bytes 0-7/${FAKE_MP4.length}`);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), FAKE_MP4.subarray(0, 8));

    const outsider = await fetch(mediaUrl, { headers: { cookie: carol } });
    assert.equal(outsider.status, 403);

    const bogus = await jsonApi(base, "POST", `/api/dm/conversations/${conversationId}/messages`, {
      cookie: alice,
      body: {
        content: encodeDmVideoContent({
          id: "00000000-0000-0000-0000-000000000000",
          name: "x.mp4",
          mime: "video/mp4",
          size: 1,
        }),
      },
    });
    assert.equal(bogus.status, 422);
  } finally {
    await gateway.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
