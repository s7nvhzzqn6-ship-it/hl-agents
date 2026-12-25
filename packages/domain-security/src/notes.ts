import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry } from "@hl/harness";
import { assertNoSecret } from "./secrets.ts";

const SAFE_BOT = /^[A-Za-z0-9._:-]+$/;
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_CONTENT = 32 * 1024;

export interface PrivateNoteView {
  name: string;
  size: number;
  updatedAt: string;
}

/**
 * Bot 私有笔记：只落在自己的 bots/<id>/notes 下，不进入共享事实与用户可见记忆。
 * 其他 Bot 没有访问该目录的工具，文件工具也只授权自己的 memory 目录。
 */
export class PrivateNotesStore {
  private readonly botsRoot: string;

  constructor(botsRoot: string) {
    this.botsRoot = botsRoot;
  }

  dir(botId: string): string {
    assertBot(botId);
    return path.join(this.botsRoot, botId, "notes");
  }

  async list(botId: string): Promise<PrivateNoteView[]> {
    const dir = this.dir(botId);
    let names: string[];
    try {
      names = (await readdir(dir)).filter((name) => SAFE_NAME.test(name));
    } catch {
      return [];
    }
    const notes: PrivateNoteView[] = [];
    for (const name of names) {
      const info = await stat(path.join(dir, name)).catch(() => null);
      if (!info?.isFile()) continue;
      notes.push({
        name,
        size: info.size,
        updatedAt: info.mtime.toISOString(),
      });
    }
    notes.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return notes;
  }

  async read(botId: string, name: string): Promise<string | null> {
    const file = this.file(botId, name);
    try {
      return await readFile(file, "utf8");
    } catch {
      return null;
    }
  }

  async write(botId: string, name: string, content: string): Promise<PrivateNoteView> {
    const file = this.file(botId, name);
    if (typeof content !== "string" || !content.trim()) {
      throw new Error("note content is empty");
    }
    if (content.length > MAX_CONTENT) {
      throw new Error("note content exceeds " + MAX_CONTENT + " characters");
    }
    assertNoSecret(content, "private note");
    const dir = this.dir(botId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = path.join(dir, "." + name + "." + randomUUID() + ".tmp");
    await writeFile(temp, content, { mode: 0o600 });
    await renameWithRetry(temp, file);
    const info = await stat(file);
    return { name, size: info.size, updatedAt: info.mtime.toISOString() };
  }

  async remove(botId: string, name: string): Promise<boolean> {
    try {
      await rm(this.file(botId, name));
      return true;
    } catch {
      return false;
    }
  }

  private file(botId: string, name: string): string {
    assertBot(botId);
    if (!SAFE_NAME.test(name) || name === "." || name === "..") {
      throw new Error("invalid note name: " + name);
    }
    return path.join(this.dir(botId), name);
  }
}

function assertBot(botId: string): void {
  if (!SAFE_BOT.test(botId) || botId === "." || botId === "..") {
    throw new Error("invalid bot id: " + botId);
  }
}
