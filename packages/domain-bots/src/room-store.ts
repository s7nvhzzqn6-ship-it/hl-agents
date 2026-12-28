/** 群聊房间存储：每个房间一个目录，timeline.jsonl 是唯一事实日志，sessions/ 存成员会话。 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AttachmentView } from "@hl/contracts";
import type {
  RoomLogEvent,
  RoomNoticeRecord,
  RoomRecord,
  RoomRootRecord,
  RoomSessionRecord,
  RoomTurnRecord,
} from "./room-model.ts";

const ROOM_ID = /^room-[A-Za-z0-9-]{6,}$/;
const SESSION_ID = /^rs-[A-Za-z0-9-]{6,}$/;
const UPLOAD_REL = /^uploads\/\d{4}-\d{2}-\d{2}\/att-[A-Za-z0-9-]+(?:\.[a-z0-9]{1,10})?$/;

function safeJson<T>(raw: string): T | null {
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function emptyFromMeta(room: RoomRecord): RoomRecord {
  return {
    ...room,
    roots: [],
    notices: [],
  };
}

/** 折叠日志为房间状态；损坏的行忽略，保证半截写入不阻塞启动。 */
export function foldRoomLog(events: readonly RoomLogEvent[]): RoomRecord | null {
  let record: RoomRecord | null = null;
  for (const event of events) {
    if (!event || typeof event !== "object") continue;
    if (event.type === "meta") {
      const meta = event.room;
      if (!meta?.id) continue;
      if (!record || record.id !== meta.id) {
        record = emptyFromMeta(meta);
      } else {
        record.name = meta.name;
        record.ownerUserId = meta.ownerUserId;
        record.revision = meta.revision;
        record.members = meta.members;
        record.replyMode = meta.replyMode;
        record.autoHandoff = meta.autoHandoff;
        record.createdAt = meta.createdAt;
        record.updatedAt = meta.updatedAt;
        record.seq = Math.max(record.seq, meta.seq ?? 0);
        record.lastReadSeq = meta.lastReadSeq ?? record.lastReadSeq;
      }
      continue;
    }
    if (!record || event.roomId !== record.id) continue;
    switch (event.type) {
      case "root": {
        const existing = record.roots.find((root) => root.id === event.root.id);
        if (existing) {
          // 已存在时只补充缺失的回合（重复事件幂等）
          const known = new Set(existing.turns.map((turn) => turn.id));
          for (const turn of event.root.turns ?? []) {
            if (!known.has(turn.id)) existing.turns.push(turn);
          }
          existing.autoWokenBotIds = event.root.autoWokenBotIds ?? existing.autoWokenBotIds;
          existing.autoHandoffUsed = event.root.autoHandoffUsed ?? existing.autoHandoffUsed;
        } else {
          record.roots.push({ ...event.root, turns: [...(event.root.turns ?? [])] });
        }
        record.seq = Math.max(record.seq, event.seq ?? event.root.seq);
        record.updatedAt = Math.max(record.updatedAt, event.at, event.root.createdAt);
        break;
      }
      case "turn": {
        const root = record.roots.find((entry) => entry.id === event.rootId);
        if (!root) break;
        const index = root.turns.findIndex((turn) => turn.id === event.turn.id);
        if (index >= 0) root.turns[index] = { ...root.turns[index]!, ...event.turn };
        else root.turns.push(event.turn);
        if (event.seq !== undefined) record.seq = Math.max(record.seq, event.seq);
        record.updatedAt = Math.max(record.updatedAt, event.at);
        break;
      }
      case "root.auto": {
        const root = record.roots.find((entry) => entry.id === event.rootId);
        if (root) {
          root.autoWokenBotIds = [...event.autoWokenBotIds];
          root.autoHandoffUsed = event.autoHandoffUsed;
        }
        break;
      }
      case "notice": {
        if (!record.notices.some((notice) => notice.id === event.notice.id)) {
          record.notices.push(event.notice);
        }
        record.seq = Math.max(record.seq, event.seq ?? event.notice.seq);
        record.updatedAt = Math.max(record.updatedAt, event.at, event.notice.createdAt);
        break;
      }
      case "read":
        record.lastReadSeq = Math.max(record.lastReadSeq, event.lastReadSeq);
        break;
      default:
        break;
    }
  }
  if (record) record.roots.sort((a, b) => a.seq - b.seq);
  return record;
}

export class RoomStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  roomDir(roomId: string): string {
    if (!ROOM_ID.test(roomId)) throw new Error("invalid room id");
    return path.join(this.root, roomId);
  }

  private timelinePath(roomId: string): string {
    return path.join(this.roomDir(roomId), "timeline.jsonl");
  }

  async loadAll(): Promise<RoomRecord[]> {
    const entries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    const rooms: RoomRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || !ROOM_ID.test(entry.name)) continue;
      const room = await this.loadRoom(entry.name);
      if (room) rooms.push(room);
    }
    rooms.sort((a, b) => b.updatedAt - a.updatedAt);
    return rooms;
  }

  async loadRoom(roomId: string): Promise<RoomRecord | null> {
    const raw = await readFile(this.timelinePath(roomId), "utf8").catch(() => "");
    if (!raw.trim()) return null;
    const events: RoomLogEvent[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      const parsed = safeJson<RoomLogEvent>(line);
      if (parsed && typeof parsed === "object") events.push(parsed);
    }
    return foldRoomLog(events);
  }

  async append(roomId: string, event: RoomLogEvent): Promise<void> {
    const dir = this.roomDir(roomId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await appendFile(this.timelinePath(roomId), JSON.stringify(event) + "\n", { mode: 0o600 });
  }

  async appendMeta(room: RoomRecord): Promise<void> {
    await this.append(room.id, {
      type: "meta",
      at: Date.now(),
      room: {
        ...room,
        roots: [],
        notices: [],
      },
    });
  }

  async deleteRoom(roomId: string): Promise<void> {
    await rm(this.roomDir(roomId), { recursive: true, force: true });
  }

  // ── 成员会话 ──────────────────────────────────────────────────────────────

  private sessionPath(roomId: string, sessionId: string): string {
    if (!SESSION_ID.test(sessionId)) throw new Error("invalid session id");
    return path.join(this.roomDir(roomId), "sessions", sessionId, "session.json");
  }

  async readSession(roomId: string, sessionId: string): Promise<RoomSessionRecord | null> {
    const raw = await readFile(this.sessionPath(roomId, sessionId), "utf8").catch(() => "");
    if (!raw) return null;
    return safeJson<RoomSessionRecord>(raw);
  }

  async writeSession(session: RoomSessionRecord): Promise<void> {
    const file = this.sessionPath(session.roomId, session.id);
    const dir = path.dirname(file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = file + ".tmp-" + randomUUID();
    await writeFile(tmp, JSON.stringify(session), { mode: 0o600 });
    await rename(tmp, file);
  }

  // ── 房间附件 ──────────────────────────────────────────────────────────────

  async saveUpload(roomId: string, name: string, mime: string, data: Buffer): Promise<AttachmentView> {
    if (data.length === 0 || data.length > 50 * 1024 * 1024) {
      throw new Error("attachment must be 1..50 MB");
    }
    const original = path.basename(typeof name === "string" ? name : "file").slice(0, 120) || "file";
    const ext = path.extname(original).toLowerCase();
    const safeExt = /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : "";
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(this.roomDir(roomId), "uploads", day);
    await mkdir(dir, { recursive: true, mode: 0o700 });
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
      path: ["uploads", day, id + safeExt].join("/"),
    };
  }

  async readUpload(roomId: string, relative: string): Promise<{ data: Buffer; mime: string }> {
    if (!UPLOAD_REL.test(relative)) throw new Error("attachment not found");
    const file = path.resolve(this.roomDir(roomId), relative);
    const root = path.resolve(this.roomDir(roomId)) + path.sep;
    if (!file.startsWith(root)) throw new Error("attachment not found");
    const info = await stat(file).catch(() => null);
    if (!info?.isFile()) throw new Error("attachment not found");
    return { data: await readFile(file), mime: "application/octet-stream" };
  }
}

export { ROOM_ID as ROOM_ID_PATTERN };
export type {
  RoomNoticeRecord,
  RoomRecord,
  RoomRootRecord,
  RoomSessionRecord,
  RoomTurnRecord,
};
