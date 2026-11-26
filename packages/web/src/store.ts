import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Message } from "@hl/ai";
import type { SessionMeta, TurnView } from "./protocol.ts";

export interface SessionRecord {
  schemaVersion: 1;
  epoch: string;
  meta: SessionMeta;
  messages: Message[];
  turns: TurnView[];
  clientTurns: Record<
    string,
    { turnId: string; status: TurnView["status"]; retryable?: boolean }
  >;
}

const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error(`invalid ${label}: ${value}`);
  }
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
}

async function atomicWrite(file: string, content: string): Promise<void> {
  await ensureDir(path.dirname(file));
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, file);
}

export class SessionStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private sessionPath(botId: string, id: string): string {
    assertSafe(botId, "bot id");
    assertSafe(id, "session id");
    return path.join(this.root, "sessions", botId, `${id}.json`);
  }

  private toolPath(botId: string, sessionId: string, callId: string): string {
    assertSafe(botId, "bot id");
    assertSafe(sessionId, "session id");
    assertSafe(callId, "call id");
    return path.join(this.root, "tool-output", botId, sessionId, `${callId}.txt`);
  }

  async read(id: string): Promise<SessionRecord | null> {
    assertSafe(id, "session id");
    const sessionsRoot = path.join(this.root, "sessions");
    let bots: string[];
    try {
      bots = await readdir(sessionsRoot);
    } catch {
      return null;
    }
    for (const botId of bots) {
      const file = path.join(sessionsRoot, botId, `${id}.json`);
      try {
        const raw = await readFile(file, "utf8");
        const parsed = JSON.parse(raw) as SessionRecord;
        if (parsed.schemaVersion !== 1 || parsed.meta?.id !== id) continue;
        return parsed;
      } catch {
        // try next bot directory
      }
    }
    return null;
  }

  async list(botId?: string): Promise<SessionMeta[]> {
    const sessionsRoot = path.join(this.root, "sessions");
    let bots: string[];
    try {
      bots = botId ? [botId] : await readdir(sessionsRoot);
    } catch {
      return [];
    }
    const metas: SessionMeta[] = [];
    for (const bot of bots) {
      const dir = path.join(sessionsRoot, bot);
      let files: string[];
      try {
        files = await readdir(dir);
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(await readFile(path.join(dir, file), "utf8")) as SessionRecord;
          if (parsed.schemaVersion === 1 && parsed.meta) metas.push(parsed.meta);
        } catch {
          // ignore corrupt session
        }
      }
    }
    return metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async save(record: SessionRecord): Promise<void> {
    const file = this.sessionPath(record.meta.botId, record.meta.id);
    await atomicWrite(file, JSON.stringify(record, null, 2));
  }

  async delete(record: SessionRecord): Promise<void> {
    const file = this.sessionPath(record.meta.botId, record.meta.id);
    await rm(file, { force: true });
    await rm(path.join(this.root, "tool-output", record.meta.botId, record.meta.id), {
      recursive: true,
      force: true,
    });
  }

  async writeToolOutput(
    botId: string,
    sessionId: string,
    callId: string,
    content: string,
  ): Promise<void> {
    await atomicWrite(this.toolPath(botId, sessionId, callId), content);
  }

  async readToolOutput(
    botId: string,
    sessionId: string,
    callId: string,
  ): Promise<string | null> {
    try {
      return await readFile(this.toolPath(botId, sessionId, callId), "utf8");
    } catch {
      return null;
    }
  }
}

export class HostLock {
  private readonly root: string;
  private readonly file: string;
  private timer: NodeJS.Timeout | null = null;
  private held = false;

  constructor(root: string) {
    this.root = root;
    this.file = path.join(root, "host.lock");
  }

  async acquire(): Promise<void> {
    await ensureDir(this.root);
    try {
      const raw = await readFile(this.file, "utf8");
      const lock = JSON.parse(raw) as { pid?: number; heartbeat?: number };
      if (lock.pid && isAlive(lock.pid) && Date.now() - (lock.heartbeat ?? 0) < 120_000) {
        throw new Error(`another hl-web host is running (pid ${lock.pid})`);
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("another hl-web")) throw error;
    }
    await this.writeLock();
    this.held = true;
    this.timer = setInterval(() => {
      void this.writeLock();
    }, 30_000);
    this.timer.unref?.();
  }

  async release(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this.held) return;
    this.held = false;
    await unlink(this.file).catch(() => undefined);
  }

  private async writeLock(): Promise<void> {
    await atomicWrite(
      this.file,
      JSON.stringify({ pid: process.pid, hostname: os.hostname(), startedAt: Date.now(), heartbeat: Date.now() }),
    );
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function pathExists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}
