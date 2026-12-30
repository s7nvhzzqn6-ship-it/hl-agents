/**
 * Host 侧视频处理基础设施：定位 ffmpeg/ffprobe，探测元数据、规范化转码、封面、抽帧与音频提取。
 * 桌面端通过 @ffmpeg-installer / @ffprobe-installer 内置；宿主 CLI 同样随 workspace 依赖安装。
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export class VideoError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "VideoError";
    this.code = code;
  }
}

export interface FfmpegTools {
  ffmpeg: string;
  ffprobe: string;
  source: string;
}

export interface FfmpegLocateOptions {
  ffmpegPath?: string;
  ffprobePath?: string;
  /** 忽略缓存重新探测 */
  refresh?: boolean;
}

const locateCache = new Map<string, FfmpegTools>();

function executableName(name: "ffmpeg" | "ffprobe"): string {
  return process.platform === "win32" ? `${name}.exe` : name;
}

function canRun(bin: string): boolean {
  try {
    const result = spawnSync(bin, ["-version"], { stdio: "ignore", timeout: 5000, windowsHide: true });
    return result.status === 0;
  } catch {
    return false;
  }
}

function fromPackage(pkg: "@ffmpeg-installer/ffmpeg" | "@ffprobe-installer/ffprobe"): string | null {
  try {
    const resolved = require(pkg) as { path?: unknown } | string;
    const bin = typeof resolved === "string" ? resolved : resolved?.path;
    if (typeof bin === "string" && bin && existsSync(bin)) return bin;
  } catch {
    // 打包产物可能没有 node_modules，继续走 bundled / PATH
  }
  return null;
}

function bundledCandidates(name: "ffmpeg" | "ffprobe"): string[] {
  const exe = executableName(name);
  const candidates: string[] = [];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(path.join(here, "bin", exe));
    candidates.push(path.resolve(here, "../../../../apps/desktop/dist/bin", exe));
  } catch {
    // ignore
  }
  const resources = (process as unknown as { resourcesPath?: unknown }).resourcesPath;
  if (typeof resources === "string" && resources) {
    candidates.push(path.join(resources, "bin", exe));
  }
  return candidates;
}

function systemBinary(name: "ffmpeg" | "ffprobe"): string | null {
  const probe = process.platform === "win32" ? "where" : "which";
  try {
    const result = spawnSync(probe, [name], { encoding: "utf8", timeout: 5000, windowsHide: true });
    if (result.status === 0) {
      const first = (result.stdout ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean);
      if (first && existsSync(first)) return first;
    }
  } catch {
    // ignore
  }
  return canRun(name) ? name : null;
}

function locateBinary(
  name: "ffmpeg" | "ffprobe",
  explicit: string | undefined,
): { bin: string; source: string } | null {
  const envVar = name === "ffmpeg" ? process.env.HL_FFMPEG_PATH : process.env.HL_FFPROBE_PATH;
  const direct = [explicit?.trim(), envVar?.trim()].filter((value): value is string => Boolean(value));
  for (const candidate of direct) {
    if (existsSync(candidate) && canRun(candidate)) return { bin: candidate, source: "configured" };
  }
  for (const candidate of bundledCandidates(name)) {
    if (existsSync(candidate) && canRun(candidate)) return { bin: candidate, source: "bundled" };
  }
  const pkg = fromPackage(name === "ffmpeg" ? "@ffmpeg-installer/ffmpeg" : "@ffprobe-installer/ffprobe");
  if (pkg && canRun(pkg)) return { bin: pkg, source: "dependency" };
  const system = systemBinary(name);
  if (system) return { bin: system, source: "system" };
  return null;
}

/** 查找 ffmpeg/ffprobe；找不到时返回 null，由调用方给出明确错误。 */
export function resolveFfmpegTools(options: FfmpegLocateOptions = {}): FfmpegTools | null {
  const key =
    `${options.ffmpegPath ?? ""}|${options.ffprobePath ?? ""}|` +
    `${process.env.HL_FFMPEG_PATH ?? ""}|${process.env.HL_FFPROBE_PATH ?? ""}`;
  if (!options.refresh) {
    const cached = locateCache.get(key);
    if (cached) return cached;
  }
  const ffmpeg = locateBinary("ffmpeg", options.ffmpegPath);
  const ffprobe = locateBinary("ffprobe", options.ffprobePath);
  if (!ffmpeg || !ffprobe) return null;
  const tools: FfmpegTools = {
    ffmpeg: ffmpeg.bin,
    ffprobe: ffprobe.bin,
    source: ffmpeg.source === ffprobe.source ? ffmpeg.source : `${ffmpeg.source}+${ffprobe.source}`,
  };
  locateCache.set(key, tools);
  return tools;
}

export function requireFfmpegTools(options: FfmpegLocateOptions = {}): FfmpegTools {
  const tools = resolveFfmpegTools(options);
  if (!tools) {
    throw new VideoError(
      "FFMPEG_NOT_FOUND",
      "未找到 ffmpeg/ffprobe，无法处理视频。桌面端会自动内置；也可在设置里填写自定义路径或安装系统 ffmpeg。",
    );
  }
  return tools;
}

export interface RunResult {
  stdout: string;
  stderr: string;
}

export async function runFfmpegBinary(
  bin: string,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal; maxOutputBytes?: number } = {},
): Promise<RunResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxOutputBytes = options.maxOutputBytes ?? 8 * 1024 * 1024;
  return await new Promise<RunResult>((resolve, reject) => {
    let settled = false;
    let stdoutSize = 0;
    let stderrSize = 0;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = (): void => {
      child.kill("SIGKILL");
      finish(() => reject(new VideoError("VIDEO_ABORTED", "视频处理已取消")));
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(() => reject(new VideoError("VIDEO_TIMEOUT", `视频处理超时（${Math.round(timeoutMs / 1000)}s）`)));
    }, timeoutMs);
    if (options.signal) {
      if (options.signal.aborted) {
        onAbort();
        return;
      }
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutSize += chunk.length;
      if (stdoutSize <= maxOutputBytes) stdout.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrSize += chunk.length;
      if (stderrSize <= maxOutputBytes) stderr.push(chunk);
    });
    child.on("error", (error) => {
      finish(() => reject(new VideoError("VIDEO_TOOL_ERROR", `无法启动视频工具：${error.message}`)));
    });
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      const err = Buffer.concat(stderr).toString("utf8");
      if (code === 0) {
        finish(() => resolve({ stdout: out, stderr: err }));
      } else {
        const tail = err.trim().split(/\r?\n/).slice(-4).join(" | ");
        finish(() =>
          reject(
            new VideoError(
              "VIDEO_TOOL_FAILED",
              `视频工具执行失败（exit ${code ?? "null"}）${tail ? `：${tail}` : ""}`,
            ),
          ),
        );
      }
    });
  });
}

export interface VideoStreamProbe {
  codec?: string;
  width?: number;
  height?: number;
  durationMs?: number;
  fps?: number;
  rotation: number;
}

export interface AudioStreamProbe {
  codec?: string;
}

export interface VideoProbeResult {
  durationMs: number;
  width: number;
  height: number;
  displayWidth: number;
  displayHeight: number;
  rotationDegrees: number;
  fps?: number;
  videoCodec?: string;
  audioCodec?: string;
  hasAudio: boolean;
  sizeBytes: number;
  formatName?: string;
}

function parseRate(value: unknown): number | undefined {
  if (typeof value !== "string" || !value) return undefined;
  const [num, den] = value.split("/");
  const n = Number(num);
  const d = den === undefined ? 1 : Number(den);
  if (!Number.isFinite(n) || !Number.isFinite(d) || d === 0) return undefined;
  const ratio = n / d;
  return ratio > 0 && Number.isFinite(ratio) ? Math.round(ratio * 1000) / 1000 : undefined;
}

function normalizeRotation(value: number): number {
  if (!Number.isFinite(value)) return 0;
  let deg = Math.round(value) % 360;
  if (deg > 180) deg -= 360;
  if (deg < -180) deg += 360;
  return deg;
}

function rotationOf(stream: Record<string, unknown>): number {
  const sideData = Array.isArray(stream.side_data_list) ? stream.side_data_list : [];
  for (const entry of sideData) {
    if (!entry || typeof entry !== "object") continue;
    const rotation = (entry as Record<string, unknown>).rotation;
    if (typeof rotation === "number" && Number.isFinite(rotation)) return normalizeRotation(rotation);
  }
  const tags = stream.tags && typeof stream.tags === "object" ? (stream.tags as Record<string, unknown>) : {};
  if (typeof tags.rotate === "number" && Number.isFinite(tags.rotate)) return normalizeRotation(tags.rotate);
  if (typeof tags.rotate === "string" && tags.rotate.trim() && Number.isFinite(Number(tags.rotate))) {
    return normalizeRotation(Number(tags.rotate));
  }
  return 0;
}

/** 调用 ffprobe 读取视频；返回旋转修正后的展示宽高。 */
export async function probeVideo(
  filePath: string,
  toolsOrOptions: FfmpegTools | FfmpegLocateOptions = {},
): Promise<VideoProbeResult> {
  const tools =
    "ffprobe" in toolsOrOptions ? toolsOrOptions : requireFfmpegTools(toolsOrOptions);
  const { stdout } = await runFfmpegBinary(
    tools.ffprobe,
    ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", filePath],
    { timeoutMs: 30_000, maxOutputBytes: 20 * 1024 * 1024 },
  );
  let parsed: {
    streams?: Array<Record<string, unknown>>;
    format?: Record<string, unknown>;
  };
  try {
    parsed = JSON.parse(stdout) as typeof parsed;
  } catch {
    throw new VideoError("VIDEO_PROBE_FAILED", "ffprobe 返回了无法解析的结果");
  }
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find(
    (stream) =>
      stream.codec_type === "video" &&
      !(stream.disposition && (stream.disposition as Record<string, unknown>).attached_pic === 1),
  );
  if (!videoStream) throw new VideoError("VIDEO_PROBE_FAILED", "文件里没有可识别的视频画面轨道");
  const width = Number(videoStream.width);
  const height = Number(videoStream.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new VideoError("VIDEO_PROBE_FAILED", "无法识别视频画面尺寸");
  }
  const audioStream = streams.find((stream) => stream.codec_type === "audio");
  const rotation = rotationOf(videoStream);
  const swapped = Math.abs(rotation) % 180 === 90;
  const displayWidth = swapped ? height : width;
  const displayHeight = swapped ? width : height;
  const format = parsed.format ?? {};
  const durationSec = Number(format.duration ?? videoStream.duration);
  const durationMs =
    Number.isFinite(durationSec) && durationSec > 0 ? Math.round(durationSec * 1000) : 0;
  const formatSize = Number(format.size);
  let sizeBytes = Number.isFinite(formatSize) && formatSize >= 0 ? Math.round(formatSize) : 0;
  if (!sizeBytes) {
    try {
      sizeBytes = (await stat(filePath)).size;
    } catch {
      sizeBytes = 0;
    }
  }
  return {
    durationMs,
    width,
    height,
    displayWidth,
    displayHeight,
    rotationDegrees: rotation,
    fps: parseRate(videoStream.avg_frame_rate) ?? parseRate(videoStream.r_frame_rate),
    ...(typeof videoStream.codec_name === "string" ? { videoCodec: videoStream.codec_name } : {}),
    ...(typeof audioStream?.codec_name === "string" ? { audioCodec: audioStream.codec_name } : {}),
    hasAudio: Boolean(audioStream),
    sizeBytes,
    ...(typeof format.format_name === "string" ? { formatName: format.format_name } : {}),
  };
}

export interface NormalizeVideoOptions {
  maxBytes?: number;
  maxEdge?: number;
  signal?: AbortSignal;
  tools?: FfmpegTools | FfmpegLocateOptions;
  timeoutMs?: number;
}

async function ffmpegExec(
  tools: FfmpegTools,
  args: string[],
  options: { timeoutMs?: number; signal?: AbortSignal },
): Promise<void> {
  await runFfmpegBinary(tools.ffmpeg, ["-y", "-hide_banner", "-loglevel", "error", ...args], options);
}

/** 规范化成 MP4（H.264/AAC，faststart）；旋转元数据在本步骤被 ffmpeg 应用并消除。 */
export async function normalizeVideo(
  inputPath: string,
  outputPath: string,
  probe: VideoProbeResult,
  options: NormalizeVideoOptions = {},
): Promise<{ converted: boolean; sizeBytes: number }> {
  const tools =
    options.tools && "ffmpeg" in options.tools ? options.tools : requireFfmpegTools(options.tools ?? {});
  const maxBytes = options.maxBytes;
  const timeoutMs = options.timeoutMs ?? 10 * 60_000;
  const canRemux =
    probe.rotationDegrees === 0 &&
    probe.videoCodec === "h264" &&
    (!probe.hasAudio || probe.audioCodec === "aac") &&
    probe.formatName?.includes("mp4") !== false;
  const runConverted = async (maxEdge: number, crf: number): Promise<number> => {
    // 长边限制：横屏压宽、竖屏压高，避免竖拍视频按宽限制后仍然超高
    const scaleFilter = `scale='if(gte(iw,ih),min(${maxEdge},iw),-2)':'if(gte(iw,ih),-2,min(${maxEdge},ih))'`;
    await ffmpegExec(
      tools,
      [
        "-i",
        inputPath,
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-vf",
        scaleFilter,
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        String(crf),
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        "-movflags",
        "+faststart",
        outputPath,
      ],
      { timeoutMs, signal: options.signal },
    );
    return (await stat(outputPath)).size;
  };

  if (canRemux) {
    try {
      await ffmpegExec(
        tools,
        [
          "-i",
          inputPath,
          "-map",
          "0:v:0",
          "-map",
          "0:a:0?",
          "-c",
          "copy",
          "-movflags",
          "+faststart",
          outputPath,
        ],
        { timeoutMs, signal: options.signal },
      );
      const size = (await stat(outputPath)).size;
      if (!maxBytes || size <= maxBytes) return { converted: true, sizeBytes: size };
    } catch {
      // 重封装失败则回退转码
    }
  }

  let lastSize = 0;
  const attempts: Array<{ edge: number; crf: number }> = [
    { edge: Math.min(options.maxEdge ?? 1280, 1280), crf: 24 },
    { edge: 960, crf: 28 },
    { edge: 640, crf: 32 },
  ];
  for (const attempt of attempts) {
    lastSize = await runConverted(attempt.edge, attempt.crf);
    if (!maxBytes || lastSize <= maxBytes) return { converted: true, sizeBytes: lastSize };
  }
  if (maxBytes && lastSize > maxBytes) {
    throw new VideoError(
      "VIDEO_TOO_LARGE",
      `视频压缩后仍超过模型限制（${Math.round(maxBytes / (1024 * 1024))} MB），请剪辑后再发送`,
    );
  }
  return { converted: true, sizeBytes: lastSize };
}

export async function extractPoster(
  inputPath: string,
  outputPath: string,
  durationMs: number,
  options: { tools?: FfmpegTools | FfmpegLocateOptions; signal?: AbortSignal } = {},
): Promise<void> {
  const tools =
    options.tools && "ffmpeg" in options.tools ? options.tools : requireFfmpegTools(options.tools ?? {});
  const seek = Math.min(Math.max(0, (durationMs || 0) / 2000), 2);
  await ffmpegExec(
    tools,
    [
      "-ss",
      seek.toFixed(3),
      "-i",
      inputPath,
      "-frames:v",
      "1",
      "-vf",
      "scale='if(gte(iw,ih),min(640,iw),-2)':'if(gte(iw,ih),-2,min(640,ih))'",
      "-q:v",
      "4",
      outputPath,
    ],
    { timeoutMs: 30_000, signal: options.signal },
  );
}

export async function extractFrame(
  inputPath: string,
  outputPath: string,
  timeSeconds: number,
  options: { tools?: FfmpegTools | FfmpegLocateOptions; maxWidth?: number; signal?: AbortSignal } = {},
): Promise<void> {
  const tools =
    options.tools && "ffmpeg" in options.tools ? options.tools : requireFfmpegTools(options.tools ?? {});
  const maxWidth = Math.max(160, Math.min(1600, options.maxWidth ?? 768));
  await ffmpegExec(
    tools,
    [
      "-ss",
      Math.max(0, timeSeconds).toFixed(3),
      "-i",
      inputPath,
      "-frames:v",
      "1",
      "-vf",
      `scale='min(${maxWidth},iw)':-2`,
      "-q:v",
      "4",
      outputPath,
    ],
    { timeoutMs: 30_000, signal: options.signal },
  );
}

/** 生成/复用设置页“测试视频输入”用的极小样例视频（0.6s 彩色测试图，无音轨）。 */
export async function ensureVideoTestSample(outputDir: string): Promise<string> {
  const tools = requireFfmpegTools();
  const dir = path.resolve(outputDir);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(dir, { recursive: true });
  const outputPath = path.join(dir, "video-input-test.mp4");
  const existing = await stat(outputPath).catch(() => null);
  if (existing?.isFile() && existing.size > 0) return outputPath;
  await ffmpegExec(
    tools,
    [
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=160x120:rate=5",
      "-t",
      "0.6",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      outputPath,
    ],
    { timeoutMs: 30_000 },
  );
  return outputPath;
}

export async function extractAudioWav(
  inputPath: string,
  outputPath: string,
  options: { tools?: FfmpegTools | FfmpegLocateOptions; signal?: AbortSignal } = {},
): Promise<void> {
  const tools =
    options.tools && "ffmpeg" in options.tools ? options.tools : requireFfmpegTools(options.tools ?? {});
  await ffmpegExec(
    tools,
    ["-i", inputPath, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", outputPath],
    { timeoutMs: 120_000, signal: options.signal },
  );
}
