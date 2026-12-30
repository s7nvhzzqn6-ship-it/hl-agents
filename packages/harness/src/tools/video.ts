import path from "node:path";
import type { Tool, ToolResult } from "@hl/agent-core";
import type { VideoInput } from "@hl/ai";
import { localWorkspaceFs, type WorkspaceFs } from "../remote/index.ts";
import { asObject, fail, InputError, optionalNumber, requiredString } from "./input.ts";
import { PathFailure, resolveWorkspacePath } from "./paths.ts";
import {
  extractAudioWav,
  findOrPrepareVideoAsset,
  extractCachedFrames,
  formatVideoDurationMs,
  readFrameDataUrl,
  VideoError,
  type VideoAsset,
} from "../video/index.ts";

export interface VideoToolsOptions {
  extraRoots?: string[];
  fs?: WorkspaceFs;
  /** 当前模型是否开启原生视频输入（决定 video_open 是否可用） */
  nativeInput?: boolean;
  ffmpegPath?: string;
  ffprobePath?: string;
  maxBytes?: number;
  /** 宿主注入的语音转写回调（复用语音设置中的 STT 配置） */
  transcribe?: (audioPath: string, signal?: AbortSignal) => Promise<string>;
  logger?: (event: Record<string, unknown>) => void;
}

function failure(error: unknown): ToolResult {
  if (error instanceof PathFailure) return fail(error.code, error.message);
  if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
  if (error instanceof VideoError) {
    return {
      ok: false,
      content: error.message,
      error: { code: error.code, message: error.message, retryable: error.code === "VIDEO_TIMEOUT" },
    };
  }
  return fail("INTERNAL", error instanceof Error ? error.message : String(error));
}

function describeAsset(asset: VideoAsset): string {
  const parts = [
    `文件：${asset.name}`,
    `时长：${formatVideoDurationMs(asset.durationMs)}（${asset.durationMs} ms）`,
    `展示尺寸：${asset.displayWidth}×${asset.displayHeight}`,
    asset.fps ? `帧率：${asset.fps} fps` : "",
    `编码：${asset.videoCodec ?? "unknown"}${asset.hasAudio ? ` / 音频 ${asset.audioCodec ?? "unknown"}` : " / 无音轨"}`,
    `大小：${Math.round(asset.normalizedSizeBytes / 1024)} KB`,
    `缓存路径：${asset.normalizedRelativePath}`,
  ].filter(Boolean);
  return parts.join("\n");
}

function toolOptions(options: VideoToolsOptions) {
  return {
    ...(options.ffmpegPath ? { ffmpegPath: options.ffmpegPath } : {}),
    ...(options.ffprobePath ? { ffprobePath: options.ffprobePath } : {}),
  };
}

async function loadAssetForTool(
  input: Record<string, unknown>,
  ctx: { workspace: string; signal: AbortSignal },
  options: VideoToolsOptions,
): Promise<VideoAsset> {
  const fs = options.fs ?? localWorkspaceFs;
  if (fs.kind !== "local") {
    throw new VideoError("VIDEO_REMOTE_UNSUPPORTED", "视频工具当前只支持本地工作区；远端工作区请先在本地挂载后处理。");
  }
  const rawPath = requiredString(input, "path");
  const target = await resolveWorkspacePath(ctx.workspace, rawPath, {
    ...(options.extraRoots ? { extraRoots: options.extraRoots } : {}),
    fs,
  });
  return await findOrPrepareVideoAsset(ctx.workspace, target.absolute, {
    name: path.basename(target.absolute),
    ...(options.maxBytes !== undefined ? { maxBytes: options.maxBytes } : {}),
    tools: toolOptions(options),
    signal: ctx.signal,
  });
}

export function createVideoTools(options: VideoToolsOptions = {}): Tool[] {
  const videoProbe: Tool = {
    name: "video_probe",
    description:
      "Probe a local workspace video file: duration, display width/height after rotation, fps, codecs and audio track. " +
      "Use before video_frames / video_transcribe when you need exact metadata.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Video path relative to the workspace" } },
      required: ["path"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const asset = await loadAssetForTool(input, ctx, options);
        return {
          ok: true,
          content: describeAsset(asset),
          meta: { path: asset.normalizedRelativePath, assetId: asset.id, durationMs: asset.durationMs },
        };
      } catch (error) {
        return failure(error);
      }
    },
  };

  const videoFrames: Tool = {
    name: "video_frames",
    description:
      "Extract frames from a workspace video and send them to the model as visual images. " +
      "Use `times` (seconds) for specific moments, or `range`/`count` for an overview. Max 20 frames, default 6.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Video path relative to the workspace" },
        times: {
          type: "array",
          items: { type: "number" },
          description: "Specific timestamps in seconds (max 20)",
        },
        range: {
          type: "object",
          properties: {
            start: { type: "number", description: "Start time in seconds" },
            end: { type: "number", description: "End time in seconds" },
          },
          additionalProperties: false,
        },
        count: { type: "number", description: "Number of evenly sampled frames (1-20, default 6)" },
        maxWidth: { type: "number", description: "Max frame width in pixels (default 768)" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const asset = await loadAssetForTool(input, ctx, options);
        const rawTimes = Array.isArray(input.times)
          ? input.times.filter((item): item is number => typeof item === "number" && Number.isFinite(item))
          : undefined;
        const rangeRaw =
          input.range && typeof input.range === "object" && !Array.isArray(input.range)
            ? (input.range as Record<string, unknown>)
            : undefined;
        const range =
          rangeRaw && (typeof rangeRaw.start === "number" || typeof rangeRaw.end === "number")
            ? {
                ...(typeof rangeRaw.start === "number" && Number.isFinite(rangeRaw.start)
                  ? { startMs: Math.max(0, rangeRaw.start * 1000) }
                  : {}),
                ...(typeof rangeRaw.end === "number" && Number.isFinite(rangeRaw.end)
                  ? { endMs: Math.max(0, rangeRaw.end * 1000) }
                  : {}),
              }
            : undefined;
        const countRaw = optionalNumber(input, "count");
        const maxWidthRaw = optionalNumber(input, "maxWidth");
        const frames = await extractCachedFrames(asset, {
          ...(rawTimes && rawTimes.length > 0 ? { timesMs: rawTimes.map((time) => time * 1000) } : {}),
          ...(countRaw !== undefined ? { count: Math.max(1, Math.min(20, Math.round(countRaw))) } : {}),
          ...(range ? { range } : {}),
          ...(maxWidthRaw !== undefined ? { maxWidth: maxWidthRaw } : {}),
          tools: toolOptions(options),
          signal: ctx.signal,
        });
        if (frames.length === 0) return fail("NO_FRAMES", "没有可抽取的帧");
        const images = await Promise.all(
          frames.map(async (frame) => ({
            url: await readFrameDataUrl(frame),
            detail: "auto" as const,
          })),
        );
        const summary = frames
          .map((frame) => `- 第 ${(frame.timeMs / 1000).toFixed(1)} 秒`)
          .join("\n");
        return {
          ok: true,
          content: `已从《${asset.name}》（${formatVideoDurationMs(asset.durationMs)}）抽取 ${frames.length} 帧，图片见后续消息：\n${summary}`,
          images,
          meta: {
            path: asset.normalizedRelativePath,
            assetId: asset.id,
            frames: frames.map((frame) => frame.timeMs),
          },
        };
      } catch (error) {
        return failure(error);
      }
    },
  };

  const videoOpen: Tool = {
    name: "video_open",
    description:
      "Attach a workspace video to the current conversation as native video input for the model. " +
      "Use when the user asks a new question about a previously uploaded video in this conversation.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Video path relative to the workspace" },
        question: { type: "string", description: "Optional question to ask about this video" },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        if (!options.nativeInput) {
          return fail(
            "VIDEO_NOT_ENABLED",
            "当前模型未开启原生视频输入，无法重新附加视频。请到「设置 → 模型」勾选「支持视频输入」，或改用 video_frames 抽帧。",
          );
        }
        const asset = await loadAssetForTool(input, ctx, options);
        const question = typeof input.question === "string" ? input.question.trim() : "";
        const video: VideoInput = {
          artifactId: asset.id,
          path: asset.normalizedPath,
          mime: "video/mp4",
          name: asset.name,
          durationMs: asset.durationMs,
          width: asset.displayWidth,
          height: asset.displayHeight,
          ...(asset.fps !== undefined ? { fps: asset.fps } : {}),
        };
        return {
          ok: true,
          content:
            `已把视频《${asset.name}》作为原生视频输入附加到对话。\n${describeAsset(asset)}` +
            (question ? `\n用户问题：${question}` : ""),
          videos: [video],
          meta: { path: asset.normalizedRelativePath, assetId: asset.id, timeMs: asset.durationMs },
        };
      } catch (error) {
        return failure(error);
      }
    },
  };

  const videoTranscribe: Tool = {
    name: "video_transcribe",
    description:
      "Extract the audio track of a workspace video and transcribe it with the configured speech-to-text service. " +
      "Useful for videos with speech; returns a timestamp-less transcript text.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: { path: { type: "string", description: "Video path relative to the workspace" } },
      required: ["path"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const asset = await loadAssetForTool(input, ctx, options);
        if (!asset.hasAudio) return fail("NO_AUDIO", "该视频没有音轨，无法转写");
        if (!options.transcribe) {
          return fail("STT_NOT_CONFIGURED", "尚未配置语音转写服务（设置 → 语音 → STT）。");
        }
        const audioPath = path.join(asset.workspace, ".hl", "video", asset.id, "audio.wav");
        const fs = await import("node:fs/promises");
        const exists = await fs.stat(audioPath).then((info) => info.isFile()).catch(() => false);
        if (!exists) {
          await extractAudioWav(asset.normalizedPath, audioPath, {
            tools: toolOptions(options),
            signal: ctx.signal,
          });
        }
        const text = (await options.transcribe(audioPath, ctx.signal)).trim();
        if (!text) return fail("EMPTY_TRANSCRIPT", "语音转写结果为空");
        return {
          ok: true,
          content: `视频《${asset.name}》音轨转写：\n${text}`,
          meta: { path: asset.normalizedRelativePath, assetId: asset.id, text },
        };
      } catch (error) {
        return failure(error);
      }
    },
  };

  return [videoProbe, videoFrames, videoOpen, videoTranscribe];
}
