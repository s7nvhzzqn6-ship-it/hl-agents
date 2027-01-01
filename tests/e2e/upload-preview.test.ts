import { test } from "vitest";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { createTestHost } from "../fixtures/test-host.ts";

/** 随机噪点 PNG（不压缩，保证 >200KB 触发预览分支） */
function makeNoisePng(width: number, height: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width * 3; x += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      raw[row + 1 + x] = seed & 0xff;
    }
  }
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) c = table[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("uploads 预览：variant=preview 返回压缩 webp，原图地址仍返回原文件", async () => {
  const host = await createTestHost();
  try {
    const png = makeNoisePng(320, 320);
    assert.ok(png.length > 200 * 1024);
    const cookie = { Cookie: host.cookie };
    const uploaded = await fetch(host.baseUrl + "/api/bots/main/uploads?name=big.png", {
      method: "POST",
      headers: { ...cookie, Origin: host.baseUrl, "Content-Type": "image/png" },
      body: png,
    });
    assert.equal(uploaded.status, 201);
    const saved = (await uploaded.json()) as { id: string; mime: string; size: number; path: string };
    assert.equal(saved.size, png.length);

    const original = await fetch(
      host.baseUrl + "/api/bots/main/uploads?path=" + encodeURIComponent(saved.path),
      { headers: cookie },
    );
    assert.equal(original.status, 200);
    assert.equal(original.headers.get("content-type"), "image/png");
    assert.equal((await original.arrayBuffer()).byteLength, png.length);

    const preview = await fetch(
      host.baseUrl +
        "/api/bots/main/uploads?path=" +
        encodeURIComponent(saved.path) +
        "&variant=preview",
      { headers: cookie },
    );
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("content-type"), "image/webp");
    const body = Buffer.from(await preview.arrayBuffer());
    assert.ok(body.length > 0 && body.length < png.length);
    assert.equal(body.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(body.subarray(8, 12).toString("ascii"), "WEBP");

    // 非图片请求 preview 时回退原图
    const text = Buffer.from("hello preview fallback");
    const uploadedText = await fetch(host.baseUrl + "/api/bots/main/uploads?name=note.txt", {
      method: "POST",
      headers: { ...cookie, Origin: host.baseUrl, "Content-Type": "text/plain" },
      body: text,
    });
    const savedText = (await uploadedText.json()) as { path: string };
    const fallback = await fetch(
      host.baseUrl +
        "/api/bots/main/uploads?path=" +
        encodeURIComponent(savedText.path) +
        "&variant=preview",
      { headers: cookie },
    );
    assert.equal(fallback.status, 200);
    assert.match(fallback.headers.get("content-type") ?? "", /^text\/plain/);
    assert.equal(await fallback.text(), "hello preview fallback");
  } finally {
    await host.close();
  }
});
