import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  captureComputerFrame,
  computerInputPayload,
  createLiveCommandMapper,
  createLiveFrameDecoder,
  createRemoteLinuxBackend,
  encodeLiveFrameBinary,
  normalizeLiveConfig,
  type ComputerBackend,
  type ComputerLiveFrame,
  type RemoteLinuxTransport,
} from "@hl/harness";
import type { ComputerInputEvent } from "@hl/contracts";

const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function fakeBackend(stateDir: string): ComputerBackend {
  return {
    platform: "win32",
    supported: true,
    target: "local",
    stateDir,
    async runPs(_script, payload) {
      const outPath = String(payload.outPath ?? "");
      const { writeFile, mkdir } = await import("node:fs/promises");
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, JPEG_BYTES);
      return {
        ok: true,
        width: 960,
        height: 540,
        virtual_offset: [-1920, 0],
        scale: Number(payload.scale ?? 0.5),
      };
    },
    async ensureGuard() {
      return true;
    },
    async stopGuard(opts) {
      return { killed: false, hard: opts?.hard === true };
    },
    async guardState() {
      return { running: false, stopped: false, stateDir };
    },
    async isStopped() {
      return false;
    },
    async stopReason() {
      return null;
    },
    async requestStop() {},
    async clearStop() {},
  };
}

test("computer live: 抓帧返回二进制图片与元信息，并清理临时文件", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-computer-live-"));
  try {
    const frame = await captureComputerFrame({
      backend: fakeBackend(stateDir),
      scale: 0.4,
      format: "jpeg",
    });
    assert.deepEqual(frame.data, JPEG_BYTES);
    assert.equal(frame.meta.mime, "image/jpeg");
    assert.equal(frame.meta.width, 960);
    assert.equal(frame.meta.height, 540);
    assert.deepEqual(frame.meta.virtualOffset, [-1920, 0]);
    assert.equal(frame.meta.scale, 0.4);
    assert.equal(frame.meta.bytes, JPEG_BYTES.length);
    assert.deepEqual(await readdir(path.join(stateDir, "live")), []);
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("computer live: macOS 本机后端经 execute 抓帧并把图片像素换算为帧 scale", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "hl-computer-live-mac-"));
  try {
    const backend: ComputerBackend = {
      ...fakeBackend(stateDir),
      platform: "darwin",
      async execute(action) {
        assert.equal(action.kind, "screenshot");
        const outPath = (action as { outPath: string }).outPath;
        const { writeFile, mkdir } = await import("node:fs/promises");
        await mkdir(path.dirname(outPath), { recursive: true });
        await writeFile(outPath, JPEG_BYTES);
        return { ok: true, width: 1280, height: 800, screenWidth: 1440, screenHeight: 900, virtual_offset: [0, 0], scale: 1 };
      },
    };
    const frame = await captureComputerFrame({ backend, scale: 0.75, format: "jpeg" });
    assert.deepEqual(frame.data, JPEG_BYTES);
    assert.equal(frame.meta.width, 1280);
    assert.equal(frame.meta.height, 800);
    assert.equal(frame.meta.mime, "image/jpeg");
    assert.ok(Math.abs(frame.meta.scale - 1280 / 1440) < 1e-6);
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("computer live: 输入事件映射到 input.ps1 协议", () => {
  const settings = { scrollUnits: 3, typingIntervalMs: 20 };
  const move: ComputerInputEvent = { type: "move", x: 12, y: 34 };
  assert.deepEqual(computerInputPayload(move, settings), {
    script: "input.ps1",
    payload: { action: "move", coordinate: [12, 34] },
  });

  assert.deepEqual(
    computerInputPayload(
      { type: "click", x: 1, y: 2, button: "right" },
      settings,
    ),
    {
      script: "input.ps1",
      payload: { action: "click", coordinate: [1, 2], action2: "right_click" },
    },
  );
  assert.equal(
    computerInputPayload(
      { type: "click", x: 1, y: 2, button: "left", double: true },
      settings,
    ).payload.action2,
    "double_click",
  );
  assert.deepEqual(
    computerInputPayload({ type: "down", x: 10, y: 20, button: "right" }, settings),
    {
      script: "input.ps1",
      payload: { action: "mousedown", coordinate: [10, 20], button: "right" },
    },
  );
  assert.deepEqual(
    computerInputPayload({ type: "up", x: 10, y: 20, button: "right" }, settings),
    {
      script: "input.ps1",
      payload: { action: "mouseup", coordinate: [10, 20], button: "right" },
    },
  );
  assert.deepEqual(
    computerInputPayload(
      { type: "drag", from: [1, 2], to: [3, 4] },
      settings,
    ),
    {
      script: "input.ps1",
      payload: { action: "drag", from: [1, 2], to: [3, 4] },
    },
  );
  assert.equal(
    computerInputPayload(
      { type: "scroll", x: 1, y: 2, direction: "up" },
      settings,
    ).payload.clicks,
    3,
  );
  assert.deepEqual(
    computerInputPayload({ type: "keys", keys: ["ctrl", "c"] }, settings),
    {
      script: "input.ps1",
      payload: { action: "keypress", keys: ["ctrl", "c"] },
    },
  );
  assert.deepEqual(
    computerInputPayload({ type: "keydown", keys: ["ctrl", "c"] }, settings),
    {
      script: "input.ps1",
      payload: { action: "keydown", keys: ["ctrl", "c"] },
    },
  );
  assert.deepEqual(
    computerInputPayload({ type: "keyup", keys: ["ctrl", "c"] }, settings),
    {
      script: "input.ps1",
      payload: { action: "keyup", keys: ["ctrl", "c"] },
    },
  );
  assert.deepEqual(
    computerInputPayload({ type: "text", text: "中文" }, settings),
    {
      script: "input.ps1",
      payload: { action: "type", text: "中文", typingIntervalMs: 20 },
    },
  );
});

test("computer live: 非法输入事件被拒绝", () => {
  assert.throws(
    () => computerInputPayload({ type: "move", x: Number.NaN, y: 1 }, {}),
    /finite number/,
  );
  assert.throws(
    () => computerInputPayload({ type: "keys", keys: [] }, {}),
    /1\.\.12/,
  );
  assert.throws(
    () => computerInputPayload({ type: "scroll", x: 1, y: 2, direction: "sideways" as "up" }, {}),
    /up\/down\/left\/right/,
  );
  // 中键与滚轮事件在 HTTP 兼容映射里也会被转换为 input.ps1 协议
  assert.equal(
    computerInputPayload({ type: "down", x: 1, y: 2, button: "middle" }, {}).payload.button,
    "middle",
  );
  assert.equal(
    computerInputPayload({ type: "click", x: 1, y: 2, button: "middle" }, {}).payload.action2,
    "middle_click",
  );
  const wheel = computerInputPayload({ type: "wheel", x: 3, y: 4, deltaY: 220 }, {});
  assert.equal(wheel.payload.direction, "down");
  assert.equal(wheel.payload.clicks, 2);
});

function liveWorkerFrame(header: Record<string, unknown>, jpeg: Buffer): Buffer {
  const headerBytes = Buffer.from(JSON.stringify(header), "utf8");
  const out = Buffer.alloc(12 + headerBytes.length + jpeg.length);
  Buffer.from("HLFR").copy(out, 0);
  out.writeUInt32LE(headerBytes.length, 4);
  headerBytes.copy(out, 8);
  out.writeUInt32LE(jpeg.length, 8 + headerBytes.length);
  jpeg.copy(out, 12 + headerBytes.length);
  return out;
}

test("computer live: 帧解码器支持拆包、重同步与只带光标元信息的帧", () => {
  const frames: ComputerLiveFrame[] = [];
  const decoder = createLiveFrameDecoder((frame) => frames.push(frame));
  const header = {
    seq: 7,
    width: 1280,
    height: 800,
    virtualOffset: [-100, 20],
    scale: 0.5,
    cursor: [320, 240],
    capturedAt: "2026-01-01T00:00:00.000Z",
  };
  const full = liveWorkerFrame(header, JPEG_BYTES);
  // 前置噪声 + 任意拆包位置
  decoder.push(Buffer.concat([Buffer.from("noise\n"), full.subarray(0, 5)]));
  decoder.push(full.subarray(5, 17));
  decoder.push(full.subarray(17));
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.meta.seq, 7);
  assert.equal(frames[0]?.meta.width, 1280);
  assert.deepEqual(frames[0]?.meta.virtualOffset, [-100, 20]);
  assert.deepEqual(frames[0]?.meta.cursor, [320, 240]);
  assert.deepEqual(frames[0]?.data, JPEG_BYTES);

  // 只更新光标的元信息帧：data 为空
  decoder.push(liveWorkerFrame({ ...header, seq: 8, cursor: [400, 300] }, Buffer.alloc(0)));
  assert.equal(frames.length, 2);
  assert.equal(frames[1]?.data.length, 0);
  assert.deepEqual(frames[1]?.meta.cursor, [400, 300]);

  // 视频帧元信息：mime/codec/keyframe/description 原样透传
  decoder.push(
    liveWorkerFrame(
      {
        ...header,
        seq: 9,
        mime: "video/h264",
        codec: "h264",
        keyframe: true,
        description: "AULAIP8=",
      },
      Buffer.from([0, 0, 0, 1]),
    ),
  );
  assert.equal(frames.length, 3);
  assert.equal(frames[2]?.meta.mime, "video/h264");
  assert.equal(frames[2]?.meta.codec, "h264");
  assert.equal(frames[2]?.meta.keyframe, true);
  assert.equal(frames[2]?.meta.description, "AULAIP8=");
  assert.deepEqual(frames[2]?.data, Buffer.from([0, 0, 0, 1]));

  // 远端剪贴板事件随空画面元信息帧下发
  decoder.push(liveWorkerFrame({ ...header, seq: 10, clipboard: "远端文本" }, Buffer.alloc(0)));
  assert.equal(frames.length, 4);
  assert.equal(frames[3]?.data.length, 0);
  assert.equal(frames[3]?.meta.clipboard, "远端文本");

  // 宿主→浏览器的二进制帧编码带 HLF1 魔数
  const encoded = encodeLiveFrameBinary(frames[0]!.meta, frames[0]!.data);
  assert.equal(encoded.subarray(0, 4).toString("ascii"), "HLF1");
  const headerLen = encoded.readUInt32LE(4);
  assert.deepEqual(JSON.parse(encoded.subarray(8, 8 + headerLen).toString("utf8")), frames[0]?.meta);
  assert.deepEqual(encoded.subarray(12 + headerLen), JPEG_BYTES);
});

test("computer live: 流输入命令映射（物理键、滚轮累计、多行文本）", () => {
  const mapper = createLiveCommandMapper();
  assert.deepEqual(mapper.commandsFor({ type: "move", x: 12.4, y: 20.6 }), ["move 12 21"]);
  assert.deepEqual(
    mapper.commandsFor({ type: "down", x: 5, y: 6, button: "middle" }),
    ["down middle 5 6"],
  );
  assert.deepEqual(
    mapper.commandsFor({ type: "click", x: 1, y: 2, button: "left", double: true }),
    ["down left 1 2", "up left 1 2", "down left 1 2", "up left 1 2"],
  );
  // 小步滚动先累计，满一格才发送；deltaY 正数向下
  assert.deepEqual(mapper.commandsFor({ type: "wheel", x: 10, y: 20, deltaY: 60 }), []);
  assert.deepEqual(mapper.commandsFor({ type: "wheel", x: 10, y: 20, deltaY: 60 }), [
    "wheel 10 20 0 1",
  ]);
  assert.deepEqual(mapper.commandsFor({ type: "wheel", x: 10, y: 20, deltaX: -100 }), [
    "wheel 10 20 -1 0",
  ]);
  assert.deepEqual(mapper.commandsFor({ type: "keydown", keys: ["shift"] }), ["keydown shift"]);
  assert.deepEqual(mapper.commandsFor({ type: "keyup", keys: ["shift"] }), ["keyup shift"]);
  assert.deepEqual(mapper.commandsFor({ type: "keys", keys: ["ctrl", "a"] }), [
    "keydown ctrl",
    "keydown a",
    "keyup a",
    "keyup ctrl",
  ]);
  assert.deepEqual(mapper.commandsFor({ type: "text", text: "a\nb" }), [
    "text " + Buffer.from("a").toString("base64"),
    "keydown enter",
    "keyup enter",
    "text " + Buffer.from("b").toString("base64"),
  ]);
  assert.throws(
    () => mapper.commandsFor({ type: "keydown", keys: ["bad key!"] }),
    /invalid key name/,
  );
  assert.throws(
    () => mapper.commandsFor({ type: "wheel", x: 1, y: 2, deltaX: 0, deltaY: 0 }),
    /deltaX or deltaY/,
  );
  assert.deepEqual(normalizeLiveConfig({ scale: 9, fps: 0, quality: 200 }), {
    scale: 1,
    fps: 1,
    quality: 95,
  });
  // 视频编码保留合法值，非法值忽略且不改变旧配置对象形状
  assert.deepEqual(normalizeLiveConfig({ scale: 0.75, fps: 60, quality: 72, codec: "h264" }), {
    scale: 0.75,
    fps: 60,
    quality: 72,
    codec: "h264",
  });
  assert.deepEqual(
    normalizeLiveConfig({ scale: 0.75, fps: 30, quality: 72, codec: "bogus" as never }),
    { scale: 0.75, fps: 30, quality: 72 },
  );
});

test("remote linux: 实时流通过 SSH 双工流收发帧与输入", async () => {
  let openedCommand = "";
  const written: string[] = [];
  let dataListener: ((chunk: Buffer) => void) | undefined;
  let closeListener: (() => void) | undefined;
  const fakeStream = {
    write(data: string | Buffer) {
      written.push(String(data));
      return true;
    },
    on(event: "data" | "error" | "close", callback: (...args: never[]) => void) {
      if (event === "data") dataListener = callback as (chunk: Buffer) => void;
      if (event === "close") closeListener = callback as () => void;
      return this;
    },
    stderr: { on() {} },
    close() {
      closeListener?.();
    },
  };
  const transport: RemoteLinuxTransport = {
    async exec() {
      return { code: 0, stdout: '{"ok":true}', stderr: "", timedOut: false };
    },
    async openStream(script) {
      openedCommand = script;
      return fakeStream as never;
    },
    async mkdirp() {},
    async writeFile() {},
    async readFile() {
      return Buffer.alloc(0);
    },
    async unlink() {},
  };
  const backend = createRemoteLinuxBackend({
    resolve: async () => ({ id: "r1", host: "h", port: 22, user: "u", auth: "password" }),
    transport,
  });
  assert.ok(backend.openLiveStream, "远端后端应提供实时流");
  const frames: ComputerLiveFrame[] = [];
  let closed = false;
  const stream = await backend.openLiveStream!(
    { scale: 0.5, fps: 10, quality: 60 },
    {
      onFrame(frame) {
        frames.push(frame);
      },
      onError() {},
      onClose() {
        closed = true;
      },
    },
  );
  assert.match(openedCommand, /_live/);
  stream.sendInput({ type: "move", x: 100, y: 200 });
  stream.configure({ quality: 75 });
  assert.ok(written.includes("move 100 200\n"));
  assert.ok(written.some((line) => line === "config 0.5 10 75\n"));
  // 视频编码参数与剪贴板同步走同一行协议
  stream.configure({ codec: "h264" });
  assert.ok(written.some((line) => line === "config 0.5 10 75 h264\n"));
  stream.setClipboard?.("同步文本");
  assert.ok(
    written.some((line) => line === "clipboard " + Buffer.from("同步文本").toString("base64") + "\n"),
  );

  const frame = liveWorkerFrame(
    {
      seq: 1,
      width: 800,
      height: 600,
      virtualOffset: [0, 0],
      scale: 0.5,
      cursor: [10, 20],
      capturedAt: "2026-01-01T00:00:00.000Z",
    },
    JPEG_BYTES,
  );
  dataListener?.(frame.subarray(0, 9));
  dataListener?.(frame.subarray(9));
  assert.equal(frames.length, 1);
  assert.equal(frames[0]?.meta.width, 800);
  assert.deepEqual(frames[0]?.data, JPEG_BYTES);

  stream.close();
  assert.ok(written.includes("stop\n"));
  assert.equal(closed, true);
});
