import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson } from "@hl/domain-bots";

export interface NotificationMute {
  id: string;
  /** 全部关键词都命中才静默，避免单个泛词误伤 */
  keywords: string[];
  reason?: string;
  createdAt: number;
  createdBy: string;
}

const MAX_RULES = 100;
const MAX_KEYWORDS = 8;
const MAX_KEYWORD_CHARS = 80;
const MAX_REASON_CHARS = 300;

/** 用户通过主 Bot 反馈形成的全局提醒偏好，所有子 Bot 发布通知前共用。 */
export class NotificationPreferenceStore {
  private readonly file: string;
  private chain: Promise<NotificationMute[]> = Promise.resolve([]);
  private loaded = false;

  constructor(root: string) {
    this.file = path.join(root, "notification-preferences.json");
  }

  private async load(): Promise<NotificationMute[]> {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as unknown;
      return Array.isArray(parsed)
        ? (parsed.filter(
            (item): item is NotificationMute =>
              !!item &&
              typeof item === "object" &&
              typeof (item as NotificationMute).id === "string" &&
              Array.isArray((item as NotificationMute).keywords),
          ) as NotificationMute[])
        : [];
    } catch {
      return [];
    }
  }

  private async read(): Promise<NotificationMute[]> {
    if (!this.loaded) {
      this.loaded = true;
      this.chain = this.load();
    }
    return this.chain;
  }

  private async commit(items: NotificationMute[]): Promise<NotificationMute[]> {
    this.chain = this.chain
      .then(async () => {
        await atomicWriteJson(this.file, items);
        return items;
      })
      .catch(async () => await this.load());
    return this.chain;
  }

  async list(): Promise<NotificationMute[]> {
    return [...(await this.read())];
  }

  async add(input: {
    keywords: unknown;
    reason?: unknown;
    createdBy: string;
  }): Promise<NotificationMute> {
    if (!Array.isArray(input.keywords)) throw new Error("keywords must be an array");
    const keywords = input.keywords
      .filter((value): value is string => typeof value === "string")
      .map((value) => value.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, MAX_KEYWORDS);
    if (keywords.length === 0 || keywords.some((value) => value.length > MAX_KEYWORD_CHARS)) {
      throw new Error("keywords must be 1..8 non-empty strings of at most 80 chars");
    }
    const rule: NotificationMute = {
      id: "mute-" + randomUUID(),
      keywords,
      ...(typeof input.reason === "string" && input.reason.trim()
        ? { reason: input.reason.trim().slice(0, MAX_REASON_CHARS) }
        : {}),
      createdAt: Date.now(),
      createdBy: input.createdBy,
    };
    const items = await this.read();
    await this.commit([rule, ...items].slice(0, MAX_RULES));
    return rule;
  }

  async remove(id: string): Promise<boolean> {
    const items = await this.read();
    const kept = items.filter((item) => item.id !== id);
    if (kept.length === items.length) return false;
    await this.commit(kept);
    return true;
  }

  async isMuted(text: string): Promise<boolean> {
    const lower = text.toLowerCase();
    return (await this.read()).some(
      (rule) =>
        rule.keywords.length > 0 &&
        rule.keywords.every((keyword) => lower.includes(keyword)),
    );
  }
}
