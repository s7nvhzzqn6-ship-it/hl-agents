import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "vitest";
import type { AttachmentView } from "@hl/contracts";
import { prepareAttachmentContent } from "@hl/domain-bots";
import {
  createVideoTools,
  ensureVideoTestSample,
  extractCachedFrames,
  findOrPrepareVideoAsset,
  prepareVideoAsset,
  probeVideo,
  readFrameDataUrl,
  resolveFfmpegTools,
} from "@hl/harness";

async function makeRotatedFixture(dir: string): Promise<string> {
  const tools = resolveFfmpegTools();
  assert.ok(tools, "ffmpeg/ffprobe should be installed for video tests");
  const base = path.join(dir, "base.mp4");
  const rotated = path.join(dir, "rotated.mp4");
  execFileSync(tools.ffmpeg, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "testsrc=size=320x180:rate=10",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440",
    "-t",
    "1",
    "-c:v",
    "libx264",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    base,
  ]);
  execFileSync(tools.ffmpeg, [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    base,
    "-c",
    "copy",
    "-metadata:s:v:0",
    "rotate=-90",
    rotated,
  ]);
  return rotated;
}

function videoAttachment(name: string, relative: string): AttachmentView {
  return { id: "att-video", name, mime: "video/mp4", size: 1, path: relative };
}

test("video process: probe applies rotation, normalize outputs display-oriented mp4 and caches asset", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-video-process-"));
  const workspace = path.join(root, "workspace");
  try {
    await mkdir(path.join(workspace, ".hl", "uploads", "2026-01-01"), { recursive: true });
    const fixture = await makeRotatedFixture(root);
    const source = path.join(workspace, ".hl", "uploads", "2026-01-01", "att-rotated.mp4");
    await writeFile(source, await readFile(fixture));

    const rawProbe = await probeVideo(source);
    assert.equal(rawProbe.width, 320);
    assert.equal(rawProbe.height, 180);
    assert.equal(rawProbe.rotationDegrees, -90);
    assert.equal(rawProbe.displayWidth, 180);
    assert.equal(rawProbe.displayHeight, 320);
    assert.equal(rawProbe.hasAudio, true);

    const asset = await prepareVideoAsset({ workspace, inputPath: source, name: "rotated.mp4" });
    assert.equal(asset.displayWidth, 180);
    assert.equal(asset.displayHeight, 320);
    assert.equal(asset.rotationDegrees, 0);
    assert.equal(asset.hasAudio, true);
    assert.ok(asset.durationMs >= 900);
    assert.match(asset.normalizedRelativePath, /^\.hl\/video\/[0-9a-f]{64}\/video\.mp4$/);
    const normalizedProbe = await probeVideo(asset.normalizedPath);
    assert.equal(normalizedProbe.displayWidth, 180);
    assert.equal(normalizedProbe.displayHeight, 320);
    assert.equal(normalizedProbe.rotationDegrees, 0);

    // 相同内容命中原缓存（不重新生成）
    const cached = await findOrPrepareVideoAsset(workspace, source);
    assert.equal(cached.id, asset.id);
    assert.equal(cached.createdAt, asset.createdAt);
    assert.equal(cached.normalizedPath, asset.normalizedPath);

    // 抽帧缓存 + 缓存复用
    const frames = await extractCachedFrames(asset, { count: 3, maxWidth: 240 });
    assert.equal(frames.length, 3);
    assert.ok(frames.every((frame) => frame.timeMs >= 0 && frame.timeMs <= asset.durationMs));
    const frameUrl = await readFrameDataUrl(frames[0]!);
    assert.match(frameUrl, /^data:image\/jpeg;base64,/);
    const again = await extractCachedFrames(asset, { count: 3, maxWidth: 240 });
    assert.deepEqual(again.map((frame) => frame.path), frames.map((frame) => frame.path));

    // 模型设置“测试视频”使用的极小样例可生成并复用
    const sampleDir = path.join(root, "video-test-sample");
    const samplePath = await ensureVideoTestSample(sampleDir);
    const sampleProbe = await probeVideo(samplePath);
    assert.equal(sampleProbe.displayWidth, 160);
    assert.equal(sampleProbe.displayHeight, 120);
    assert.ok(sampleProbe.durationMs >= 400 && sampleProbe.durationMs <= 1200);
    assert.equal(await ensureVideoTestSample(sampleDir), samplePath);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("video tools: probe/frames/open/transcribe return metadata, images and native video input", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-video-tools-"));
  const workspace = path.join(root, "workspace");
  try {
    await mkdir(path.join(workspace, ".hl", "uploads", "2026-01-01"), { recursive: true });
    const fixture = await makeRotatedFixture(root);
    const relative = ".hl/uploads/2026-01-01/att-demo.mp4";
    await writeFile(path.join(workspace, relative), await readFile(fixture));
    const tools = createVideoTools({
      nativeInput: true,
      transcribe: async (audioPath) => {
        const data = await readFile(audioPath);
        assert.ok(data.length > 44, "wav header should exist");
        return "视频里有一段提示音";
      },
    });
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    const ctx = {
      turnId: "t1",
      runId: "r1",
      workspace,
      signal: new AbortController().signal,
      log: () => undefined,
      budget: { maxSteps: 5, maxToolCalls: 5 },
      callId: "c1",
    };

    const probeResult = await byName.get("video_probe")!.run({ path: relative }, ctx);
    assert.equal(probeResult.ok, true);
    assert.match(probeResult.content, /展示尺寸：180×320/);

    const frameResult = await byName.get("video_frames")!.run({ path: relative, count: 2, maxWidth: 200 }, ctx);
    assert.equal(frameResult.ok, true);
    assert.equal(frameResult.images?.length, 2);
    assert.match(frameResult.images![0]!.url, /^data:image\/jpeg;base64,/);

    const openResult = await byName.get("video_open")!.run({ path: relative, question: "这是什么" }, ctx);
    assert.equal(openResult.ok, true);
    assert.equal(openResult.videos?.length, 1);
    assert.equal(openResult.videos![0]!.mime, "video/mp4");
    assert.match(openResult.videos![0]!.path ?? "", /video\.mp4$/);
    assert.equal(openResult.videos![0]!.width, 180);
    assert.equal(openResult.videos![0]!.height, 320);

    const transcribeResult = await byName.get("video_transcribe")!.run({ path: relative }, ctx);
    assert.equal(transcribeResult.ok, true);
    assert.match(transcribeResult.content, /视频里有一段提示音/);

    // 未开启原生视频时 video_open 返回明确错误
    const disabledOpen = await createVideoTools({ nativeInput: false })
      .find((tool) => tool.name === "video_open")!
      .run({ path: relative }, ctx);
    assert.equal(disabledOpen.ok, false);
    assert.equal(disabledOpen.error?.code, "VIDEO_NOT_ENABLED");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("attachment content: native video input, frames fallback and unsupported model hint", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hl-attachment-video-"));
  const workspace = path.join(root, "workspace");
  try {
    const relative = ".hl/uploads/2026-01-01/att-demo.mp4";
    await mkdir(path.join(workspace, ".hl", "uploads", "2026-01-01"), { recursive: true });
    const fixture = await makeRotatedFixture(root);
    await writeFile(path.join(workspace, relative), await readFile(fixture));
    const attachments = [videoAttachment("demo.mp4", relative)];
    const read = async (rel: string) => ({
      data: await readFile(path.join(workspace, rel)),
      mime: "video/mp4",
    });

    const native = await prepareAttachmentContent(attachments, read, {
      video: { workspace, supportsVideo: true, supportsImages: true },
    });
    assert.equal(native.videos?.length, 1);
    assert.equal(native.images.length, 0);
    assert.match(native.videos![0]!.path ?? "", /video\.mp4$/);
    assert.equal(native.videos![0]!.width, 180);
    assert.equal(native.videos![0]!.height, 320);
    assert.match(native.text, /已作为原生视频输入附加/);

    const fallback = await prepareAttachmentContent(attachments, read, {
      video: { workspace, supportsVideo: false, supportsImages: true, fallbackFrameCount: 3 },
    });
    assert.equal(fallback.videos, undefined);
    assert.equal(fallback.images.length, 3);
    assert.match(fallback.text, /已改用 3 张关键帧分析/);

    const unsupported = await prepareAttachmentContent(attachments, read, {
      video: { workspace, supportsVideo: false, supportsImages: false },
    });
    assert.equal(unsupported.videos, undefined);
    assert.equal(unsupported.images.length, 0);
    assert.match(unsupported.text, /当前模型未开启视频\/图片输入/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
