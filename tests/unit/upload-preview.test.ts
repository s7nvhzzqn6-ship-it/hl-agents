import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { uploadsApi } from "@hl/domain-bots";

/** 生成一张随机噪点 PNG（level 0 不压缩，保证体积 > 200KB 触发预览分支） */
function makeNoisePng(width: number, height: number): Buffer {
  const raw = Buffer.alloc((width * 3 + 1) * height);
  let seed = 0x12345678;
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width * 3; x += 1) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      raw[row + 1 + x] = seed & 0xff;
    }
  }
  const crcTable = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const body = Buffer.concat([head.subarray(4), data]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([head.subarray(0, 4), body, tail]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function makeCtx() {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-upload-preview-"));
  const ctx = {
    ensureState: async () => ({ profile: { workspace } }),
    ...uploadsApi,
  };
  return { ctx, workspace };
}

test("upload preview：大图返回 webp 预览并落缓存，原图保持不变", async () => {
  const { ctx, workspace } = await makeCtx();
  try {
    const png = makeNoisePng(640, 640);
    assert.ok(png.length > 200 * 1024);
    const saved = await ctx.saveUpload("main", "big.png", "image/png", png);

    const original = await ctx.readUpload("main", saved.path);
    assert.equal(original.mime, "image/png");
    assert.deepEqual(original.data, png);

    const preview = await ctx.readUploadPreview("main", saved.path);
    assert.ok(preview, "应生成预览");
    assert.equal(preview.mime, "image/webp");
    assert.ok(preview.data.length > 0 && preview.data.length < png.length);
    assert.equal(preview.data.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(preview.data.subarray(8, 12).toString("ascii"), "WEBP");

    const cachePath = path.join(
      path.dirname(path.join(workspace, saved.path)),
      saved.id + ".preview.webp",
    );
    const cachedInfo = await stat(cachePath);
    assert.equal(cachedInfo.size, preview.data.length);

    // 第二次命中缓存
    const again = await ctx.readUploadPreview("main", saved.path);
    assert.ok(again);
    assert.deepEqual(again.data, preview.data);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test("upload preview：小图与非图片不生成预览，非法路径抛 404", async () => {
  const { ctx, workspace } = await makeCtx();
  try {
    const tiny = makeNoisePng(8, 8);
    assert.ok(tiny.length < 200 * 1024);
    const savedTiny = await ctx.saveUpload("main", "tiny.png", "image/png", tiny);
    assert.equal(await ctx.readUploadPreview("main", savedTiny.path), null);

    const savedTxt = await ctx.saveUpload("main", "note.txt", "text/plain", Buffer.from("hello"));
    assert.equal(await ctx.readUploadPreview("main", savedTxt.path), null);

    await assert.rejects(
      () => ctx.readUploadPreview("main", ".hl/uploads/../../etc/passwd"),
      (error: unknown) => (error as { status?: number }).status === 404,
    );
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
