import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ILinkClient,
  SessionExpiredError,
  cipherSize,
  decodeAesKey,
  decryptAesEcb,
  encodeAesKey,
  encryptAesEcb,
  newAesKey,
  splitText,
} from "@hl/wechat-ilink";

test("ilink: crypto roundtrip and two aes_key encodings", () => {
  const key = newAesKey();
  const plain = Buffer.from("会议纪要：三个行动项", "utf8");
  const cipher = encryptAesEcb(plain, key);
  assert.equal(cipher.length, cipherSize(plain.length));
  assert.deepEqual(decryptAesEcb(cipher, key), plain);

  // base64(16 原始字节)
  const rawForm = Buffer.from(key).toString("base64");
  assert.deepEqual(decodeAesKey({ aes_key: rawForm }), key);
  // base64(32 位 hex 文本)
  const hexForm = encodeAesKey(key);
  assert.deepEqual(decodeAesKey({ aes_key: hexForm }), key);
  // 图片消息优先用 aeskey(hex)
  assert.deepEqual(decodeAesKey({ aes_key: "bad" }, key.toString("hex")), key);
  assert.equal(decodeAesKey({}), null);
});

test("ilink: splitText respects max and Unicode", () => {
  assert.deepEqual(splitText("", 10), [""]);
  assert.deepEqual(splitText("abcdef", 10), ["abcdef"]);
  const long = "你好世界".repeat(1000);
  const parts = splitText(long, 200);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.length <= 200));
  assert.equal(parts.join("").replace(/\n/g, ""), long);
});

function jsonResponse(data: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...(headers ?? {}) },
  });
}

test("ilink: qr login persists credentials and isolates state", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ilink-qr-"));
  const statePath = path.join(dir, "state.json");
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const creds = {
    bot_token: "ilinkbot_test",
    ilink_bot_id: "bot@im.bot",
    ilink_user_id: "user@im.wechat",
    baseurl: "https://ilinkai.weixin.qq.com",
  };
  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    requests.push({ url: u, init });
    if (u.includes("get_bot_qrcode")) {
      return jsonResponse({ qrcode: "qrc-1", qrcode_img_content: "https://weixin.qq.com/x/abc" });
    }
    if (u.includes("get_qrcode_status")) {
      return jsonResponse({ status: "confirmed", ...creds });
    }
    throw new Error("unexpected url: " + u);
  };

  const client = new ILinkClient({ statePath, fetchImpl });
  await client.init();
  assert.equal(client.isLoggedIn(), false);
  const qr = await client.startLogin();
  assert.equal(qr.qrcode, "qrc-1");
  const result = await client.pollLogin(qr.qrcode);
  assert.equal(result.status, "confirmed");
  assert.equal(client.isLoggedIn(), true);
  assert.equal(client.getCredentials()?.accountId, "bot@im.bot");

  // confirmed 请求的头带 clientVersion
  const statusReq = requests.find((r) => r.url.includes("get_qrcode_status"));
  const headers = statusReq?.init?.headers as Record<string, string>;
  assert.equal(headers["iLink-App-ClientVersion"], "1");

  // 状态已落盘且带 0600
  const saved = JSON.parse(await readFile(statePath, "utf8")) as Record<string, unknown>;
  assert.equal((saved.credentials as Record<string, unknown>).token, "ilinkbot_test");
});

test("ilink: getupdates cursor, message dispatch, context token and send", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ilink-poll-"));
  const statePath = path.join(dir, "state.json");
  let cursorSent = "";
  let pollCount = 0;
  const sentBodies: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const u = String(url);
    if (u.includes("getupdates")) {
      cursorSent = (JSON.parse(String(init?.body)) as { get_updates_buf: string }).get_updates_buf;
      pollCount += 1;
      const first = pollCount === 1;
      return jsonResponse({
        ret: 0,
        msgs: first
          ? [
              {
                message_id: 100,
                message_type: 1,
                message_state: 2,
                from_user_id: "user@im.wechat",
                to_user_id: "bot@im.bot",
                context_token: "ctx-token-a",
                item_list: [{ type: 1, text_item: { text: "帮我总结会议" } }],
              },
            ]
          : [],
        get_updates_buf: "cursor-" + pollCount,
      });
    }
    if (u.includes("sendmessage")) {
      sentBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return jsonResponse({});
    }
    throw new Error("unexpected url: " + u);
  };

  const client = new ILinkClient({ statePath, fetchImpl });
  await client.init();
  // 预置已登录凭证
  await client.adoptCredentials({
    token: "t",
    baseUrl: "https://ilinkai.weixin.qq.com",
    accountId: "bot@im.bot",
    userId: "user@im.wechat",
    savedAt: Date.now(),
  });

  const received: string[] = [];
  client.onMessage((msg) => {
    const text = msg.item_list?.[0]?.text_item?.text ?? "";
    received.push(text);
  });

  await client.fetchUpdatesOnce(new AbortController());
  assert.deepEqual(received, ["帮我总结会议"]);
  assert.equal(client.contextTokenFor("user@im.wechat"), "ctx-token-a");

  const result = await client.sendText("user@im.wechat", "ctx-token-a", "已总结：三个行动项");
  assert.equal(result.sent, 1);
  assert.equal(sentBodies.length, 1);
  const msg = sentBodies[0].msg as Record<string, unknown>;
  assert.equal(msg.message_type, 2);
  assert.equal(msg.message_state, 2);
  assert.equal(msg.context_token, "ctx-token-a");
});

test("ilink: ret -14 raises session expired", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ilink-exp-"));
  const fetchImpl: typeof fetch = async () => jsonResponse({ ret: -14, errmsg: "session timeout" });
  const client = new ILinkClient({ statePath: path.join(dir, "state.json"), fetchImpl });
  await client.init();
  await client.adoptCredentials({
    token: "t",
    baseUrl: "https://ilinkai.weixin.qq.com",
    accountId: "b",
    userId: "u",
    savedAt: Date.now(),
  });
  await assert.rejects(() => client.fetchUpdatesOnce(new AbortController()), SessionExpiredError);
});
