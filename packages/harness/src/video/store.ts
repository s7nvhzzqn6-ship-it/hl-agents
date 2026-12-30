import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  extractFrame,
  extractPoster,
  normalizeVideo,
  probeVideo,
  requireFfmpegTools,
  VideoError,
  type FfmpegLocateOptions,
  type FfmpegTools,
  type VideoProbeResult,
} from "./ffmpeg.ts";

export interface VideoAsset {
  id: string;
  workspace: string;
  relativeDir: string;
  sourcePath: string;
  normalizedPath: string;
  normalizedRelativePath: string;
  posterPath?: string;
  posterRelativePath?: string;
  name: string;
  mime: string;
  durationMs: number;
  fps?: number;
  width: number;
  height: number;
  displayWidth: number;
  displayHeight: number;
  rotationDegrees: number;
  videoCodec?: string;
  audioCodec?: string;
  hasAudio: boolean;
  sizeBytes: number;
  normalizedSizeBytes: number;
  limitBytes?: number;
  createdAt: number;
}

interface StoredVideoAsset extends Omit<VideoAsset, "workspace" | "normalizedPath" | "posterPath"> {
  /** 原始文件内容 sha256 相同即可复用；sourcePath 仅作展示 */
}

export interface PrepareVideoAssetOptions {
  workspace: string;
  inputPath: string;
  name?: string;
  mime?: string;
  /** 规范化输出上限；超出时自动降分辨率/码率重试 */
  maxBytes?: number;
  /** 超过时长上限直接拒绝（毫秒） */
  maxDurationMs?: number;
  tools?: FfmpegTools | FfmpegLocateOptions;
  signal?: AbortSignal;
  timeoutMs?: number;
}

function toPosix(value: string): string {
  return value.replace(/\\/g, "/");
}

async function hashFile(filePath: string, signal?: AbortSignal): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    const onAbort = (): void => {
      stream.destroy();
      reject(new VideoError("VIDEO_ABORTED", "视频处理已取消"));
    };
    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    stream.on("end", () => {
      signal?.removeEventListener("abort", onAbort);
      resolve(hash.digest("hex"));
    });
  });
}

function resolveInput(workspace: string, inputPath: string): string {
  return path.isAbsolute(inputPath) ? path.resolve(inputPath) : path.resolve(workspace, inputPath);
}

async function loadStoredAsset(
  workspace: string,
  id: string,
  directory: string,
  metaPath: string,
): Promise<VideoAsset | null> {
  try {
    const raw = await readFile(metaPath, "utf8");
    const stored = JSON.parse(raw) as StoredVideoAsset;
    if (!stored || stored.id !== id || !stored.normalizedRelativePath) return null;
    const normalizedPath = path.resolve(workspace, stored.normalizedRelativePath);
    const normalizedInfo = await stat(normalizedPath).catch(() => null);
    if (!normalizedInfo?.isFile()) return null;
    const posterPath = stored.posterRelativePath
      ? path.resolve(workspace, stored.posterRelativePath)
      : undefined;
    return {
      ...stored,
      workspace,
      relativeDir: toPosix(path.relative(workspace, directory)),
      sourcePath: path.resolve(workspace, stored.sourcePath ?? stored.normalizedRelativePath),
      normalizedPath,
      ...(posterPath ? { posterPath } : {}),
    };
  } catch {
    return null;
  }
}

/** 取得或创建视频资产缓存（源文件 sha256 作为缓存键）。 */
export async function prepareVideoAsset(options: PrepareVideoAssetOptions): Promise<VideoAsset> {
  const workspace = path.resolve(options.workspace);
  const inputPath = resolveInput(workspace, options.inputPath);
  const inputInfo = await stat(inputPath).catch(() => null);
  if (!inputInfo?.isFile()) {
    throw new VideoError("VIDEO_NOT_FOUND", `视频文件不存在：${options.inputPath}`);
  }
  const tools =
    options.tools && "ffmpeg" in options.tools
      ? options.tools
      : requireFfmpegTools(options.tools ?? {});
  const id = await hashFile(inputPath, options.signal);
  const relativeDir = toPosix(path.join(".hl", "video", id));
  const directory = path.join(workspace, ".hl", "video", id);
  const metaPath = path.join(directory, "asset.json");
  // 规范化一次后重新 probe 出来的展示尺寸（旋转已烘焙进画面，rotationDegrees 恒为 0）
  const existing = await loadStoredAsset(workspace, id, directory, metaPath);
  if (existing) {
    if (options.maxDurationMs && existing.durationMs > options.maxDurationMs) {
      throw new VideoError(
        "VIDEO_TOO_LONG",
        `视频时长 ${Math.round(existing.durationMs / 1000)} 秒，超过当前上限 ${Math.round(options.maxDurationMs / 1000)} 秒`,
      );
    }
    if (options.maxBytes === undefined || existing.limitBytes === options.maxBytes) {
      return existing;
    }
    // 新的上限更严格时重新规范化（保留 poster/probe 信息）
  }

  let probe: VideoProbeResult;
  try {
    probe = await probeVideo(inputPath, tools);
  } catch (error) {
    if (error instanceof VideoError) throw error;
    throw new VideoError("VIDEO_PROBE_FAILED", error instanceof Error ? error.message : "视频探测失败");
  }
  if (!probe.durationMs || probe.durationMs <= 0) {
    throw new VideoError("VIDEO_PROBE_FAILED", "无法识别视频时长");
  }
  if (options.maxDurationMs && probe.durationMs > options.maxDurationMs) {
    throw new VideoError(
      "VIDEO_TOO_LONG",
      `视频时长 ${Math.round(probe.durationMs / 1000)} 秒，超过当前上限 ${Math.round(options.maxDurationMs / 1000)} 秒`,
    );
  }
  await mkdir(directory, { recursive: true });
  const normalizedPath = path.join(directory, "video.mp4");
  const normalizedRelativePath = toPosix(path.join(".hl", "video", id, "video.mp4"));
  const normalized = await normalizeVideo(inputPath, normalizedPath, probe, {
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    ...(options.tools !== undefined ? { tools: options.tools } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  });
  // 转码后重新 probe，确保元数据与展示方向是最终文件的实际值
  let finalProbe: VideoProbeResult;
  try {
    finalProbe = await probeVideo(normalizedPath, tools);
  } catch {
    finalProbe = { ...probe, rotationDegrees: 0, displayWidth: probe.displayWidth, displayHeight: probe.displayHeight };
  }
  const posterPath = path.join(directory, "poster.jpg");
  const posterRelativePath = toPosix(path.join(".hl", "video", id, "poster.jpg"));
  let posterOk = true;
  try {
    await extractPoster(normalizedPath, posterPath, finalProbe.durationMs, {
      tools,
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch {
    posterOk = false;
  }
  // 缓存记录里统一存工作区相对路径，便于工作区移动/打包后仍能定位源文件
  const sourceRelative = toPosix(path.relative(workspace, inputPath)) || toPosix(inputPath);
  const stored: StoredVideoAsset = {
    id,
    relativeDir,
    sourcePath: sourceRelative,
    normalizedRelativePath,
    ...(posterOk ? { posterRelativePath } : {}),
    name: options.name ?? path.basename(inputPath),
    mime: options.mime ?? "video/mp4",
    durationMs: finalProbe.durationMs || probe.durationMs,
    ...(finalProbe.fps !== undefined ? { fps: finalProbe.fps } : {}),
    width: finalProbe.width,
    height: finalProbe.height,
    displayWidth: finalProbe.displayWidth,
    displayHeight: finalProbe.displayHeight,
    rotationDegrees: finalProbe.rotationDegrees,
    ...(finalProbe.videoCodec ? { videoCodec: finalProbe.videoCodec } : {}),
    ...(finalProbe.audioCodec ? { audioCodec: finalProbe.audioCodec } : {}),
    hasAudio: finalProbe.hasAudio,
    sizeBytes: inputInfo.size,
    normalizedSizeBytes: normalized.sizeBytes,
    ...(options.maxBytes !== undefined ? { limitBytes: options.maxBytes } : {}),
    createdAt: existing?.createdAt ?? Date.now(),
  };
  await writeFile(metaPath, JSON.stringify(stored, null, 2), "utf8");
  return {
    ...stored,
    workspace,
    // 转码前的源文件路径（原始上传）
    sourcePath: inputPath,
    normalizedPath,
    ...(posterOk ? { posterPath } : {}),
  };
}

/** 根据工作区内的任意路径查找对应视频资产；找不到缓存则现做。 */
export async function findOrPrepareVideoAsset(
  workspace: string,
  filePath: string,
  options: Omit<PrepareVideoAssetOptions, "workspace" | "inputPath"> = {},
): Promise<VideoAsset> {
  const abs = resolveInput(workspace, filePath);
  const normalized = toPosix(path.relative(workspace, abs));
  const match = /^\.hl\/video\/([0-9a-f]{64})\//.exec(normalized);
  if (match) {
    const id = match[1]!;
    const directory = path.join(workspace, ".hl", "video", id);
    const asset = await loadStoredAsset(workspace, id, directory, path.join(directory, "asset.json"));
    if (asset) return asset;
  }
  return await prepareVideoAsset({ ...options, workspace, inputPath: abs });
}

export function sampleFrameTimes(
  durationMs: number,
  count: number,
  range?: { startMs?: number; endMs?: number },
): number[] {
  const safeDuration = Math.max(1, durationMs);
  // 避开片尾不可解码区间：部分视频末帧/最后几十毫秒没有可输出帧
  const tailMargin = Math.max(200, Math.min(1000, safeDuration * 0.05));
  const safeEnd = Math.max(0, safeDuration - tailMargin);
  const start = Math.max(0, Math.min(range?.startMs ?? 0, safeEnd));
  const end = Math.max(start, Math.min(range?.endMs ?? safeDuration, safeEnd));
  const n = Math.max(1, Math.min(20, Math.trunc(count)));
  if (n === 1) return [Math.round(start + (end - start) / 2)];
  const span = end - start;
  const times: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const ratio = i / (n - 1);
    times.push(Math.max(0, Math.min(safeEnd, Math.round(start + span * ratio))));
  }
  return [...new Set(times)];
}

export interface CachedFrame {
  path: string;
  timeMs: number;
}

export async function extractCachedFrames(
  asset: VideoAsset,
  options: {
    timesMs?: number[];
    count?: number;
    range?: { startMs?: number; endMs?: number };
    maxWidth?: number;
    tools?: FfmpegTools | FfmpegLocateOptions;
    signal?: AbortSignal;
  },
): Promise<CachedFrame[]> {
  const maxWidth = Math.max(160, Math.min(1600, Math.trunc(options.maxWidth ?? 768)));
  const tailMargin = Math.max(200, Math.min(1000, asset.durationMs * 0.05));
  const maxFrameTime = Math.max(0, asset.durationMs - tailMargin);
  const requested = options.timesMs?.length
    ? options.timesMs
        .filter((time) => Number.isFinite(time) && time >= 0)
        .slice(0, 20)
        .map((time) => Math.max(0, Math.min(maxFrameTime, Math.round(time))))
    : sampleFrameTimes(asset.durationMs, options.count ?? 6, options.range);
  const uniqueTimes = [...new Set(requested)];
  if (uniqueTimes.length === 0) return [];
  const tools =
    options.tools && "ffmpeg" in options.tools
      ? options.tools
      : requireFfmpegTools(options.tools ?? {});
  const frameDir = path.join(asset.workspace, ".hl", "video", asset.id, "frames");
  await mkdir(frameDir, { recursive: true });
  const frames: CachedFrame[] = [];
  for (const timeMs of uniqueTimes) {
    const framePath = path.join(frameDir, `w${maxWidth}-t${timeMs}.jpg`);
    const info = await stat(framePath).catch(() => null);
    if (!info?.isFile()) {
      await extractFrame(asset.normalizedPath, framePath, timeMs / 1000, {
        tools,
        maxWidth,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    }
    frames.push({ path: framePath, timeMs });
  }
  return frames;
}

export async function readFrameDataUrl(frame: CachedFrame): Promise<string> {
  const data = await readFile(frame.path);
  return `data:image/jpeg;base64,${data.toString("base64")}`;
}

export function formatVideoDurationMs(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
