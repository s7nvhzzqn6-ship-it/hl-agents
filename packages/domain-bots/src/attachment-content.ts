import path from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";
import type { ImageInput, VideoInput } from "@hl/ai";
import type { AttachmentView } from "@hl/contracts";
import {
  extractCachedFrames,
  findOrPrepareVideoAsset,
  formatVideoDurationMs,
  readFrameDataUrl,
} from "@hl/harness";
import type { PreparedAttachmentContent } from "./state-types.ts";
export type { PreparedAttachmentContent } from "./state-types.ts";

export interface PrepareAttachmentVideoOptions {
  /** Bot 工作区绝对路径：视频资产缓存落在 <workspace>/.hl/video/<sha256>/ */
  workspace?: string;
  /** 当前模型是否支持原生视频输入 */
  supportsVideo?: boolean;
  /** 当前模型是否支持图片输入（不支持原生视频时用于关键帧兜底） */
  supportsImages?: boolean;
  /** 视频规范化输出大小上限（字节） */
  videoMaxBytes?: number;
  videoMaxDurationMs?: number;
  ffmpegPath?: string;
  ffprobePath?: string;
  /** 降级抽帧数量，默认 6 */
  fallbackFrameCount?: number;
}

export interface PrepareAttachmentOptions {
  video?: PrepareAttachmentVideoOptions;
}

const VIDEO_EXT = new Set([".mp4", ".mov", ".m4v", ".webm", ".mkv", ".ogv", ".3gp"]);
const DEFAULT_VIDEO_MAX_DURATION_MS = 10 * 60_000;
const DEFAULT_VIDEO_MAX_BYTES = 20 * 1024 * 1024;

/** 图片转 data URL 的单个上限；更大只保留路径，避免请求体暴涨 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_TEXT_PER_FILE = 32_000;
const MAX_TOTAL_TEXT = 96_000;



type Reader = (relative: string) => Promise<{ data: Buffer; mime: string }>;

const TEXT_EXT = new Set([
  ".txt", ".md", ".markdown", ".log", ".json", ".jsonl", ".yaml", ".yml",
  ".csv", ".tsv", ".xml", ".html", ".htm", ".css", ".js", ".mjs", ".cjs",
  ".ts", ".tsx", ".jsx", ".py", ".sh", ".ini", ".toml", ".env", ".sql",
]);

function truncate(value: string, limit = MAX_TEXT_PER_FILE): string {
  return value.length > limit ? value.slice(0, limit) + "\n…（内容已截断）" : value;
}

/** 从 PDF 的压缩流里取 Tj / TJ 文本；不追求完整排版，够模型和检索使用 */
function extractPdfText(data: Buffer): string {
  const raw = data.toString("latin1");
  const stream = /stream\r?\n/g;
  const output: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = stream.exec(raw))) {
    const start = stream.lastIndex;
    const end = raw.indexOf("endstream", start);
    if (end < 0) break;
    let chunk = data.subarray(start, end);
    if (chunk.at(-1) === 0x0a) chunk = chunk.subarray(0, chunk.length - 1);
    if (chunk.at(-1) === 0x0d) chunk = chunk.subarray(0, chunk.length - 1);
    try {
      if (chunk[0] === 0x78) chunk = inflateSync(chunk);
      else chunk = inflateRawSync(chunk);
    } catch {
      // 未压缩的 PDF 流直接按原文扫描
    }
    const body = chunk.toString("latin1");
    for (const item of body.matchAll(/\((?:\\.|[^\\)])*\)\s*Tj/g)) {
      const text = item[0].match(/\((.*)\)/s)?.[1] ?? "";
      output.push(unescapePdf(text));
    }
    for (const item of body.matchAll(/\[((?:\([^)]*\)\s*)+)\]\s*TJ/g)) {
      for (const part of item[1]!.matchAll(/\(([^)]*)\)/g)) {
        output.push(unescapePdf(part[1]!));
      }
    }
    if (output.join(" ").length >= MAX_TEXT_PER_FILE) break;
  }
  return output.join(" ").replace(/\s+/g, " ").trim();
}

function unescapePdf(text: string): string {
  return text
    .replace(/\\([nrt])/g, (_all, code: string) =>
      code === "n" ? "\n" : code === "r" ? "\r" : "\t",
    )
    .replace(/\\([()\\])/g, "$1")
    .replace(/\\([0-7]{1,3})/g, (_all, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
}

/** 只读取 ZIP(Store/Deflate) 中指定条目，足够处理 docx/xlsx 的 XML */
function readZipEntry(zip: Buffer, wanted: string): Buffer | null {
  for (let i = 0; i < zip.length - 30; i += 1) {
    if (zip.readUInt32LE(i) !== 0x04034b50) continue;
    const method = zip.readUInt16LE(i + 8);
    let size = zip.readUInt32LE(i + 18);
    const nameLength = zip.readUInt16LE(i + 26);
    const extraLength = zip.readUInt16LE(i + 28);
    const name = zip.subarray(i + 30, i + 30 + nameLength).toString("utf8");
    if (name !== wanted) continue;
    const start = i + 30 + nameLength + extraLength;
    if (size === 0) {
      const central = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), start);
      if (central < 0) return null;
      size = central - start;
    }
    const entry = zip.subarray(start, start + size);
    if (method === 0) return entry;
    if (method === 8) return inflateRawSync(entry);
    return null;
  }
  return null;
}

function xmlText(xml: string): string {
  return xml
    .replace(/<w:tab[^>]*\/?>/g, "\t")
    .replace(/<w:br[^>]*\/?>/g, "\n")
    .replace(/<\/w:p>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function docxText(data: Buffer): string {
  const xml = readZipEntry(data, "word/document.xml")?.toString("utf8");
  return xml ? truncate(xmlText(xml)) : "";
}

/** 按扩展名提取可预览的正文，供产物面板复用（docx / xlsx / PDF / 纯文本） */
export function extractWorkspaceText(data: Buffer, file: string): string {
  const ext = path.extname(file).toLowerCase();
  if (ext === ".pdf") return extractPdfText(data);
  if (ext === ".docx") return docxText(data);
  if (ext === ".xlsx") return xlsxText(data);
  if (TEXT_EXT.has(ext)) return truncate(data.toString("utf8"));
  return "";
}

function xlsxText(data: Buffer): string {
  const stringsXml = readZipEntry(data, "xl/sharedStrings.xml")?.toString("utf8") ?? "";
  const shared = [...stringsXml.matchAll(/<si[\s\S]*?<\/si>/g)].map((item) => {
    const texts = [...item[0].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((part) => part[1] ?? "");
    return texts.join("");
  });
  const sheet = readZipEntry(data, "xl/worksheets/sheet1.xml")?.toString("utf8");
  if (!sheet) return "";
  const rows: string[] = [];
  for (const row of sheet.matchAll(/<row[\s\S]*?<\/row>/g)) {
    const cells: string[] = [];
    for (const cell of row[0].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
      const attrs = cell[1] ?? "";
      const value = (cell[2] ?? "").match(/<v>([\s\S]*?)<\/v>/)?.[1] ?? "";
      cells.push(attrs.includes('t="s"') ? (shared[Number(value)] ?? "") : value);
    }
    if (cells.length > 0) rows.push(cells.join("\t"));
    if (rows.join("\n").length >= MAX_TEXT_PER_FILE) break;
  }
  return truncate(rows.join("\n"));
}

/** 读已上传附件：图片/视频转多模态输入，文本/PDF/Office 提取正文注入消息 */
export async function prepareAttachmentContent(
  attachments: AttachmentView[],
  read: Reader,
  options: PrepareAttachmentOptions = {},
): Promise<PreparedAttachmentContent> {
  const images: ImageInput[] = [];
  const videos: VideoInput[] = [];
  const blocks: string[] = [];
  let total = 0;

  for (const attachment of attachments) {
    const ext = path.extname(attachment.path).toLowerCase();
    const isImage = attachment.mime.startsWith("image/") ||
      [".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext);
    const isVideo = attachment.mime.startsWith("video/") || VIDEO_EXT.has(ext);
    let file: { data: Buffer; mime: string };
    if (isVideo) {
      // 视频按路径交给 ffmpeg 流式处理，不把整段视频读入内存
      file = { data: Buffer.alloc(0), mime: attachment.mime || "video/mp4" };
    } else {
      try {
        file = await read(attachment.path);
      } catch {
        blocks.push(`\n\n[附件内容] ${attachment.name}：读取失败，请按路径自行读取。`);
        continue;
      }
    }

    if (isImage) {
      if (file.data.length <= MAX_IMAGE_BYTES) {
        const mime = file.mime.startsWith("image/") ? file.mime : "image/png";
        images.push({ url: `data:${mime};base64,${file.data.toString("base64")}`, detail: "auto" });
      } else {
        blocks.push(`\n\n[附件内容] ${attachment.name}：图片超过 8MB，已跳过视觉输入。`);
      }
      continue;
    }

    if (isVideo) {
      const videoOptions = options.video ?? {};
      if (!videoOptions.workspace) {
        blocks.push(
          `\n\n[视频附件] ${attachment.name}：当前环境未提供视频处理工作区，视频已保存在 ${attachment.path}，可稍后在支持视频的模型中重新查看。`,
        );
        continue;
      }
      try {
        const targetMaxBytes =
          videoOptions.videoMaxBytes ??
          (videoOptions.supportsVideo ? DEFAULT_VIDEO_MAX_BYTES : undefined);
        const asset = await findOrPrepareVideoAsset(
          videoOptions.workspace,
          path.resolve(videoOptions.workspace, attachment.path),
          {
            name: attachment.name,
            mime: attachment.mime || file.mime,
            maxDurationMs: videoOptions.videoMaxDurationMs ?? DEFAULT_VIDEO_MAX_DURATION_MS,
            ...(targetMaxBytes !== undefined ? { maxBytes: targetMaxBytes } : {}),
            ...(videoOptions.ffmpegPath || videoOptions.ffprobePath
              ? {
                  tools: {
                    ...(videoOptions.ffmpegPath ? { ffmpegPath: videoOptions.ffmpegPath } : {}),
                    ...(videoOptions.ffprobePath ? { ffprobePath: videoOptions.ffprobePath } : {}),
                  },
                }
              : {}),
          },
        );
        const metaLine =
          `${formatVideoDurationMs(asset.durationMs)} · ${asset.displayWidth}×${asset.displayHeight}` +
          `${asset.fps ? ` · ${asset.fps}fps` : ""} · ${asset.hasAudio ? "有音轨" : "无音轨"}` +
          ` · ${Math.round(asset.normalizedSizeBytes / 1024)} KB`;
        if (videoOptions.supportsVideo) {
          videos.push({
            artifactId: asset.id,
            path: asset.normalizedPath,
            mime: "video/mp4",
            name: attachment.name,
            durationMs: asset.durationMs,
            width: asset.displayWidth,
            height: asset.displayHeight,
            ...(asset.fps !== undefined ? { fps: asset.fps } : {}),
          });
          blocks.push(
            `\n\n[视频附件] ${attachment.name}（${metaLine}）：已作为原生视频输入附加。` +
              `工作区缓存路径：${asset.normalizedRelativePath}；后续需要再次查看时可调用 video_open 传入该路径。`,
          );
        } else if (videoOptions.supportsImages) {
          const frameCount = Math.max(1, Math.min(12, videoOptions.fallbackFrameCount ?? 6));
          const frames = await extractCachedFrames(asset, {
            count: frameCount,
            maxWidth: 768,
            ...(videoOptions.ffmpegPath || videoOptions.ffprobePath
              ? {
                  tools: {
                    ...(videoOptions.ffmpegPath ? { ffmpegPath: videoOptions.ffmpegPath } : {}),
                    ...(videoOptions.ffprobePath ? { ffprobePath: videoOptions.ffprobePath } : {}),
                  },
                }
              : {}),
          });
          for (const frame of frames) {
            images.push({ url: await readFrameDataUrl(frame), detail: "auto" });
          }
          blocks.push(
            `\n\n[视频附件] ${attachment.name}（${metaLine}）：当前模型未开启原生视频输入，已改用 ${frames.length} 张关键帧分析（时间点：${frames.map((frame) => `${(frame.timeMs / 1000).toFixed(1)}s`).join("、")}）。` +
              `如需精确查看某个时间点，可调用 video_frames；缓存路径：${asset.normalizedRelativePath}。`,
          );
        } else {
          blocks.push(
            `\n\n[视频附件] ${attachment.name}（${metaLine}）：当前模型未开启视频/图片输入，视频未发送给模型。` +
              `工作区缓存路径：${asset.normalizedRelativePath}；如需分析请切换到支持视频或视觉的模型。`,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        blocks.push(
          `\n\n[视频附件] ${attachment.name}：视频处理失败（${message}）。文件仍在工作区：${attachment.path}，本次未发送视频内容。`,
        );
      }
      continue;
    }

    let extracted = "";
    if (TEXT_EXT.has(ext) || file.mime.startsWith("text/") || file.mime === "application/json") {
      extracted = file.data.toString("utf8");
    } else if (ext === ".pdf") {
      extracted = extractPdfText(file.data);
    } else if (ext === ".docx") {
      extracted = docxText(file.data);
    } else if (ext === ".xlsx") {
      extracted = xlsxText(file.data);
    }

    if (!extracted.trim()) {
      blocks.push(`\n\n[附件内容] ${attachment.name}：暂不支持自动提取，请按路径读取。`);
      continue;
    }
    const room = Math.max(0, MAX_TOTAL_TEXT - total);
    if (room === 0) break;
    const block = `\n\n[附件内容] ${attachment.name}:\n${truncate(extracted, room)}`;
    blocks.push(block);
    total += block.length;
  }

  return { images, ...(videos.length > 0 ? { videos } : {}), text: blocks.join("") };
}
