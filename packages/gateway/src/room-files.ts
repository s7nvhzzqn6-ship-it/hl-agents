/**
 * Gateway 共享群聊附件存储：图片/视频/普通文件字节按随机 ID 落在 dataDir/shared-room-files 下。
 * 路由层先校验当前用户仍是目标房间成员，再读写文件；帖子只保存附件元数据快照。
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SharedRoomAttachmentView } from "@hl/contracts";
import { HttpError } from "@hl/contracts";

export const MAX_SHARED_ROOM_FILE_BYTES = 25 * 1024 * 1024;
export const MAX_SHARED_ROOM_ATTACHMENTS = 10;

interface SharedRoomFileMeta {
  id: string;
  roomId: string;
  ownerId: string;
  name: string;
  mime: string;
  size: number;
  createdAt: number;
}

export function sharedRoomAttachmentKind(mime: string): SharedRoomAttachmentView["kind"] {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  return "file";
}

function cleanMime(raw: unknown): string {
  const mime = typeof raw === "string" ? raw.split(";")[0]?.trim().toLowerCase() ?? "" : "";
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime) || mime.length > 100) return "application/octet-stream";
  return mime;
}

function cleanName(raw: unknown, fallback: string): string {
  if (typeof raw !== "string") return fallback;
  let name = raw.replace(/[\r\n\t]/g, " ").replace(/[/\\]/g, "_").trim();
  if (!name) name = fallback;
  if (name.length > 120) {
    const ext = path.extname(name).slice(0, 16);
    name = name.slice(0, Math.max(1, 120 - ext.length)) + ext;
  }
  return name;
}

export class SharedRoomFileStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "shared-room-files");
  }

  async save(input: {
    roomId: string;
    ownerId: string;
    name: unknown;
    mime: unknown;
    data: Buffer;
  }): Promise<SharedRoomAttachmentView> {
    if (input.data.length === 0) throw new HttpError(422, "EMPTY_FILE", "附件内容为空");
    if (input.data.length > MAX_SHARED_ROOM_FILE_BYTES) {
      throw new HttpError(413, "FILE_TOO_LARGE", "附件不能超过 25 MB");
    }
    const id = randomUUID();
    const mime = cleanMime(input.mime);
    const kind = sharedRoomAttachmentKind(mime);
    const name = cleanName(input.name, kind === "image" ? "image" : kind === "video" ? "video" : "file");
    const meta: SharedRoomFileMeta = {
      id,
      roomId: input.roomId,
      ownerId: input.ownerId,
      name,
      mime,
      size: input.data.length,
      createdAt: Date.now(),
    };
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(this.dir, `${id}.bin`), input.data, { mode: 0o600 });
    await writeFile(path.join(this.dir, `${id}.json`), JSON.stringify(meta), { mode: 0o600 });
    return { id, name, mime, size: meta.size, kind };
  }

  async read(id: string): Promise<{ meta: SharedRoomFileMeta; data: Buffer } | null> {
    if (!/^[A-Za-z0-9-]{8,80}$/.test(id)) return null;
    try {
      const raw = await readFile(path.join(this.dir, `${id}.json`), "utf8");
      const meta = JSON.parse(raw) as SharedRoomFileMeta;
      if (!meta || typeof meta !== "object" || meta.id !== id) return null;
      if (typeof meta.roomId !== "string" || typeof meta.mime !== "string") return null;
      const data = await readFile(path.join(this.dir, `${id}.bin`));
      return { meta, data };
    } catch {
      return null;
    }
  }

  async describe(roomId: string, id: string): Promise<SharedRoomAttachmentView> {
    const file = await this.read(id);
    if (!file || file.meta.roomId !== roomId) {
      throw new HttpError(422, "ATTACHMENT_NOT_FOUND", "附件不存在或已过期，请重新上传");
    }
    return {
      id: file.meta.id,
      name: file.meta.name,
      mime: file.meta.mime,
      size: file.meta.size,
      kind: sharedRoomAttachmentKind(file.meta.mime),
    };
  }

  async resolve(roomId: string, raw: unknown): Promise<SharedRoomAttachmentView[]> {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new HttpError(422, "INVALID_INPUT", "attachments 必须是数组");
    if (raw.length > MAX_SHARED_ROOM_ATTACHMENTS) {
      throw new HttpError(422, "TOO_MANY_ATTACHMENTS", `消息最多附带 ${MAX_SHARED_ROOM_ATTACHMENTS} 个附件`);
    }
    const seen = new Set<string>();
    const result: SharedRoomAttachmentView[] = [];
    for (const entry of raw) {
      const id =
        typeof entry === "string"
          ? entry
          : entry && typeof entry === "object" && typeof (entry as { id?: unknown }).id === "string"
            ? (entry as { id: string }).id
            : "";
      if (!id || seen.has(id)) continue;
      seen.add(id);
      result.push(await this.describe(roomId, id));
    }
    return result;
  }
}
