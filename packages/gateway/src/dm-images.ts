/**
 * Gateway 私聊媒体存储：图片/视频字节按随机 ID 落在 dataDir/dm-images 下，
 * 元数据包含所属会话与上传者；读取时由路由校验当前用户仍是该会话参与者。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DmImageAttachmentView, DmVideoAttachmentView } from "@hl/contracts";
import { HttpError } from "@hl/contracts";

export const MAX_DM_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_DM_VIDEO_BYTES = 64 * 1024 * 1024;

const IMAGE_MIME_EXT: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

const VIDEO_MIME_EXT: Record<string, string> = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/ogg": "ogv",
};

function matchesImageMagic(mime: string, data: Buffer): boolean {
  if (mime === "image/png") {
    return (
      data.length >= 8 &&
      data[0] === 0x89 &&
      data[1] === 0x50 &&
      data[2] === 0x4e &&
      data[3] === 0x47 &&
      data[4] === 0x0d &&
      data[5] === 0x0a &&
      data[6] === 0x1a &&
      data[7] === 0x0a
    );
  }
  if (mime === "image/jpeg") {
    return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
  }
  if (mime === "image/gif") {
    const head = data.subarray(0, 6).toString("ascii");
    return head === "GIF87a" || head === "GIF89a";
  }
  if (mime === "image/webp") {
    return (
      data.length >= 12 &&
      data.subarray(0, 4).toString("ascii") === "RIFF" &&
      data.subarray(8, 12).toString("ascii") === "WEBP"
    );
  }
  return false;
}

function matchesVideoMagic(mime: string, data: Buffer): boolean {
  if (mime === "video/mp4") {
    return data.length >= 12 && data.subarray(4, 8).toString("ascii") === "ftyp";
  }
  if (mime === "video/webm") {
    return (
      data.length >= 4 &&
      data[0] === 0x1a &&
      data[1] === 0x45 &&
      data[2] === 0xdf &&
      data[3] === 0xa3
    );
  }
  if (mime === "video/ogg") {
    return data.length >= 4 && data.subarray(0, 4).toString("ascii") === "OggS";
  }
  return false;
}

function cleanName(raw: string, fallback: string): string {
  const base = raw.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
  return base || fallback;
}

export interface DmImageMeta {
  id: string;
  kind?: "image" | "video";
  conversationId: string;
  ownerId: string;
  name: string;
  mime: string;
  size: number;
  durationMs?: number;
  width?: number;
  height?: number;
  createdAt: number;
}

export class DmImageStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "dm-images");
  }

  async save(input: {
    conversationId: string;
    ownerId: string;
    name: string;
    mime: string;
    data: Buffer;
  }): Promise<DmImageAttachmentView> {
    const mime = input.mime.trim().toLowerCase();
    const ext = IMAGE_MIME_EXT[mime];
    if (!ext) {
      throw new HttpError(415, "UNSUPPORTED_IMAGE_TYPE", "仅支持 PNG、JPG、WebP、GIF 图片");
    }
    if (input.data.length === 0) {
      throw new HttpError(422, "EMPTY_IMAGE", "图片内容为空");
    }
    if (input.data.length > MAX_DM_IMAGE_BYTES) {
      throw new HttpError(413, "IMAGE_TOO_LARGE", "图片不能超过 8 MB");
    }
    if (!matchesImageMagic(mime, input.data)) {
      throw new HttpError(422, "INVALID_IMAGE", "图片内容与格式不匹配");
    }
    const id = randomUUID();
    const name = cleanName(input.name, `image.${ext}`);
    const meta: DmImageMeta = {
      id,
      kind: "image",
      conversationId: input.conversationId,
      ownerId: input.ownerId,
      name,
      mime,
      size: input.data.length,
      createdAt: Date.now(),
    };
    await this.write(id, meta, input.data);
    return { id, name, mime, size: meta.size };
  }

  async saveVideo(input: {
    conversationId: string;
    ownerId: string;
    name: string;
    mime: string;
    data: Buffer;
    durationMs?: number;
    width?: number;
    height?: number;
  }): Promise<DmVideoAttachmentView> {
    const mime = input.mime.trim().toLowerCase();
    const ext = VIDEO_MIME_EXT[mime];
    if (!ext) {
      throw new HttpError(415, "UNSUPPORTED_VIDEO_TYPE", "仅支持 MP4、WebM、OGG 视频");
    }
    if (input.data.length === 0) {
      throw new HttpError(422, "EMPTY_VIDEO", "视频内容为空");
    }
    if (input.data.length > MAX_DM_VIDEO_BYTES) {
      throw new HttpError(413, "VIDEO_TOO_LARGE", "压缩后的视频不能超过 64 MB");
    }
    if (!matchesVideoMagic(mime, input.data)) {
      throw new HttpError(422, "INVALID_VIDEO", "视频内容与格式不匹配");
    }
    const id = randomUUID();
    const name = cleanName(input.name, `video.${ext}`);
    const durationMs =
      typeof input.durationMs === "number" && Number.isFinite(input.durationMs) && input.durationMs > 0
        ? Math.round(input.durationMs)
        : undefined;
    const width =
      typeof input.width === "number" && Number.isFinite(input.width) && input.width > 0
        ? Math.round(input.width)
        : undefined;
    const height =
      typeof input.height === "number" && Number.isFinite(input.height) && input.height > 0
        ? Math.round(input.height)
        : undefined;
    const meta: DmImageMeta = {
      id,
      kind: "video",
      conversationId: input.conversationId,
      ownerId: input.ownerId,
      name,
      mime,
      size: input.data.length,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      createdAt: Date.now(),
    };
    await this.write(id, meta, input.data);
    return {
      id,
      name,
      mime,
      size: meta.size,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
    };
  }

  private async write(id: string, meta: DmImageMeta, data: Buffer): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(this.dir, `${id}.bin`), data, { mode: 0o600 });
    await writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(meta), { mode: 0o600 });
  }

  async read(id: string): Promise<{ meta: DmImageMeta; data: Buffer } | null> {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) return null;
    try {
      const metaRaw = await readFile(path.join(this.dir, `${id}.json`), "utf8");
      const meta = JSON.parse(metaRaw) as DmImageMeta;
      if (!meta || typeof meta !== "object" || meta.id !== id) return null;
      if (typeof meta.conversationId !== "string" || typeof meta.mime !== "string") return null;
      const data = await readFile(path.join(this.dir, `${id}.bin`));
      return { meta: { ...meta, kind: meta.kind ?? "image" }, data };
    } catch {
      return null;
    }
  }
}
