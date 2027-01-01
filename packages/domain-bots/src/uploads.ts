import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Sharp, SharpOptions } from "sharp";
import type { AttachmentView } from "@hl/contracts";
import { HttpError } from "@hl/contracts";

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const MAX_ATTACHMENTS = 8;
/** 只接受 host 自己写入的上传路径，避免客户端指向任意 workspace 文件 */
const UPLOAD_PATH = /^\.hl\/uploads\/\d{4}-\d{2}-\d{2}\/att-[A-Za-z0-9-]+(?:\.[A-Za-z0-9]{1,10})?$/;

/** 预览图（聊天内嵌/缩略显示）：长边上限与 webp 质量。原图保持不动，仍供 Agent 与下载使用。 */
const PREVIEW_MAX_EDGE = 1600;
const PREVIEW_QUALITY = 80;
const PREVIEW_MIME = "image/webp";
/** 小于该体积的图片直接返回原图，转换没有意义 */
const PREVIEW_MIN_BYTES = 200 * 1024;
const PREVIEWABLE_MIMES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

type SharpFactory = (input: Buffer, options?: SharpOptions) => Sharp;
let sharpPromise: Promise<SharpFactory | null> | null = null;

/** sharp 是原生模块，桌面端打包版可能拿不到；拿不到就退化为返回原图，不影响功能 */
async function loadSharp(): Promise<SharpFactory | null> {
  if (!sharpPromise) {
    sharpPromise = import("sharp")
      .then((mod) => {
        const candidate =
          (mod as unknown as { default?: SharpFactory }).default ?? (mod as unknown as SharpFactory);
        return typeof candidate === "function" ? candidate : null;
      })
      .catch(() => null);
  }
  return sharpPromise;
}

async function resolveUploadFile(
  ctx: Ctx,
  botId: string,
  relative: string,
): Promise<{ data: Buffer; mime: string; real: string }> {
  const state = await ctx.ensureState(botId);
  const rel = typeof relative === "string" ? relative : "";
  if (!UPLOAD_PATH.test(rel)) {
    throw new HttpError(404, "NOT_FOUND", "attachment not found");
  }
  const file = path.resolve(state.profile.workspace, rel);
  const workspaceReal = await realpath(state.profile.workspace).catch(() =>
    path.resolve(state.profile.workspace),
  );
  const real = await realpath(file).catch(() => null);
  if (!real || !real.startsWith(workspaceReal + path.sep)) {
    throw new HttpError(404, "NOT_FOUND", "attachment not found");
  }
  const data = await readFile(real).catch(() => null);
  if (!data) throw new HttpError(404, "NOT_FOUND", "attachment not found");
  return { data, mime: mimeForPath(real), real };
}

/** 预览缓存与本次上传的原图同目录：att-xxx.preview.webp（不匹配 UPLOAD_PATH，无法被直接请求） */
function previewCachePath(realPath: string): string {
  return path.join(path.dirname(realPath), path.basename(realPath, path.extname(realPath)) + ".preview.webp");
}

interface Ctx {
  ensureState(botId: string): Promise<{ profile: { workspace: string } }>;
}

function mimeForPath(file: string): string {
  const ext = path.extname(file).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    case ".mov":
      return "video/quicktime";
    case ".m4v":
      return "video/x-m4v";
    case ".pdf":
      return "application/pdf";
    case ".txt":
    case ".md":
    case ".log":
      return "text/plain; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    default:
      // SVG/HTML 等可执行内容一律按二进制返回，避免被浏览器当作活动文档
      return "application/octet-stream";
  }
}

/** 附件上传与读取：只允许 .hl/uploads 下、由 host 生成的文件名。 */
export const uploadsApi = {
  /** 浏览器附件：写入 Bot workspace 的 .hl/uploads/<date>/，Agent 可用文件工具直接读 */
  async saveUpload(this: Ctx, 
    botId: string,
    name: string,
    mime: string,
    data: Buffer,
  ): Promise<AttachmentView> {
    const state = await this.ensureState(botId);
    if (data.length === 0 || data.length > MAX_UPLOAD_BYTES) {
      throw new HttpError(413, "UPLOAD_TOO_LARGE", "attachment must be 1..50 MB");
    }
    const original =
      path.basename(typeof name === "string" ? name : "file").slice(0, 120) || "file";
    const ext = path.extname(original).toLowerCase();
    const safeExt = /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : "";
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(state.profile.workspace, ".hl", "uploads", day);
    await mkdir(dir, { recursive: true });
    const workspaceReal = await realpath(state.profile.workspace).catch(() =>
      path.resolve(state.profile.workspace),
    );
    const dirReal = await realpath(dir).catch(() => null);
    if (!dirReal || !dirReal.startsWith(workspaceReal + path.sep)) {
      throw new HttpError(422, "INVALID_WORKSPACE", "upload directory escapes workspace");
    }
    const id = "att-" + randomUUID();
    await writeFile(path.join(dir, id + safeExt), data, { mode: 0o600 });
    const normalizedMime =
      typeof mime === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(mime)
        ? mime.slice(0, 120)
        : "application/octet-stream";
    return {
      id,
      name: original,
      mime: normalizedMime,
      size: data.length,
      path: [".hl", "uploads", day, id + safeExt].join("/"),
    };
  },

  /** 读取已上传附件（仅 .hl/uploads 下、host 生成的文件名） */
  async readUpload(
    this: Ctx,
    botId: string,
    relative: string,
  ): Promise<{ data: Buffer; mime: string }> {
    const file = await resolveUploadFile(this, botId, relative);
    return { data: file.data, mime: file.mime };
  },

  /**
   * 读取图片预览（长边 ≤1600 的 webp，落在原图旁边缓存）。
   * 非图片、小图、生成失败或 sharp 不可用时返回 null，调用方回退原图。
   */
  async readUploadPreview(
    this: Ctx,
    botId: string,
    relative: string,
  ): Promise<{ data: Buffer; mime: string } | null> {
    const file = await resolveUploadFile(this, botId, relative);
    if (!PREVIEWABLE_MIMES.has(file.mime) || file.data.length < PREVIEW_MIN_BYTES) return null;
    const cacheFile = previewCachePath(file.real);
    const cached = await readFile(cacheFile).catch(() => null);
    if (cached && cached.length > 0) return { data: cached, mime: PREVIEW_MIME };
    const sharp = await loadSharp();
    if (!sharp) return null;
    try {
      const output = await sharp(file.data, { failOn: "none", animated: false })
        .rotate()
        .resize({
          width: PREVIEW_MAX_EDGE,
          height: PREVIEW_MAX_EDGE,
          fit: "inside",
          withoutEnlargement: true,
        })
        .webp({ quality: PREVIEW_QUALITY })
        .toBuffer();
      if (output.length >= file.data.length) return null;
      await writeFile(cacheFile, output, { mode: 0o600 }).catch(() => undefined);
      return { data: output, mime: PREVIEW_MIME };
    } catch {
      return null;
    }
  },

  /** 校验客户端回传的附件：路径只能落在本 Bot workspace 的 .hl/uploads 下 */
  async normalizeAttachments(this: Ctx, 
    botId: string,
    raw: unknown,
  ): Promise<AttachmentView[]> {
    if (raw === undefined) return [];
    if (!Array.isArray(raw)) {
      throw new HttpError(422, "INVALID_INPUT", "attachments must be an array");
    }
    if (raw.length > MAX_ATTACHMENTS) {
      throw new HttpError(422, "INVALID_INPUT", "too many attachments");
    }
    if (raw.length === 0) return [];
    const state = await this.ensureState(botId);
    const root = path.resolve(state.profile.workspace) + path.sep;
    const out: AttachmentView[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") {
        throw new HttpError(422, "INVALID_ATTACHMENT", "invalid attachment");
      }
      const entry = item as Record<string, unknown>;
      const rel = typeof entry.path === "string" ? entry.path : "";
      if (!UPLOAD_PATH.test(rel)) {
        throw new HttpError(422, "INVALID_ATTACHMENT", "invalid attachment path");
      }
      const absolute = path.resolve(state.profile.workspace, rel);
      if (!absolute.startsWith(root)) {
        throw new HttpError(422, "INVALID_ATTACHMENT", "invalid attachment path");
      }
      const info = await stat(absolute).catch(() => null);
      if (!info?.isFile() || info.size > MAX_UPLOAD_BYTES) {
        throw new HttpError(422, "INVALID_ATTACHMENT", "attachment not found");
      }
      const name =
        typeof entry.name === "string" && entry.name.trim()
          ? entry.name.trim().slice(0, 120)
          : path.basename(rel);
      const mime =
        typeof entry.mime === "string" && /^[\w.+-]+\/[\w.+-]+$/.test(entry.mime)
          ? entry.mime.slice(0, 120)
          : "application/octet-stream";
      out.push({
        id:
          typeof entry.id === "string" && /^[A-Za-z0-9._:-]{1,80}$/.test(entry.id)
            ? entry.id
            : path.basename(rel, path.extname(rel)),
        name,
        mime,
        size: info.size,
        path: rel,
      });
    }
    return out;
  },
};

export type UploadsApi = {
  [K in keyof typeof uploadsApi]: (...args: Parameters<(typeof uploadsApi)[K]>) => ReturnType<(typeof uploadsApi)[K]>;
};
