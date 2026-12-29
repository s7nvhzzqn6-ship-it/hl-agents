/**
 * 简报设置（按 owner 保存）、发送状态与当天摘要缓存。
 * - digestTime/quietStart/quietEnd 均为本地时间 HH:mm；
 * - lastSentDate 做一天一次幂等；
 * - digestCache 保存当天已生成的主助理摘要（narrative）或确定性摘要，Today 与推送共用。
 */
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";

export interface DigestSettings {
  digestTime: string;
  quietStart: string;
  quietEnd: string;
  narrative: boolean;
}

export interface DigestOwnerState extends DigestSettings {
  lastSentDate?: string;
  digestCache?: { date: string; summary: string; generatedAt: number; narrative?: boolean };
}

const DEFAULT_SETTINGS: DigestSettings = {
  digestTime: "09:00",
  quietStart: "22:00",
  quietEnd: "08:00",
  narrative: false,
};

interface DigestFileState {
  owners: Record<string, DigestOwnerState>;
}

function timeOr(value: unknown, fallback: string): string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback;
}

function normalizeOwner(raw: unknown): DigestOwnerState {
  const entry = raw && typeof raw === "object" ? (raw as Partial<DigestOwnerState>) : {};
  const cache = entry.digestCache && typeof entry.digestCache === "object" ? entry.digestCache : undefined;
  return {
    digestTime: timeOr(entry.digestTime, DEFAULT_SETTINGS.digestTime),
    quietStart: timeOr(entry.quietStart, DEFAULT_SETTINGS.quietStart),
    quietEnd: timeOr(entry.quietEnd, DEFAULT_SETTINGS.quietEnd),
    narrative: entry.narrative === true,
    ...(typeof entry.lastSentDate === "string" && entry.lastSentDate ? { lastSentDate: entry.lastSentDate } : {}),
    ...(cache && typeof cache.date === "string" && typeof cache.summary === "string" && typeof cache.generatedAt === "number"
      ? { digestCache: { date: cache.date, summary: cache.summary, generatedAt: cache.generatedAt, ...(cache.narrative ? { narrative: true } : {}) } }
      : {}),
  };
}

export class DigestSettingsStore {
  private readonly file: string;
  private owners: Record<string, DigestOwnerState> = {};
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "digest-settings.json");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const loaded = await loadJsonState<Partial<DigestFileState> & Partial<DigestSettings>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<DigestFileState> & Partial<DigestSettings>) : null),
    );
    const data = loaded.data;
    if (!data) return;
    if (data.owners && typeof data.owners === "object") {
      for (const [key, value] of Object.entries(data.owners)) this.owners[key] = normalizeOwner(value);
      return;
    }
    // 兼容旧版扁平单设置文件：归到默认 owner。
    if (data.digestTime || data.quietStart || data.quietEnd || data.narrative !== undefined) {
      this.owners.owner = normalizeOwner(data);
    }
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async persist(): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    await atomicWriteJson(this.file, { owners: this.owners } satisfies DigestFileState);
  }

  private stateOf(ownerKey: string): DigestOwnerState {
    return this.owners[ownerKey] ?? { ...DEFAULT_SETTINGS };
  }

  get(ownerKey = "owner"): DigestSettings {
    const state = this.stateOf(ownerKey);
    return {
      digestTime: state.digestTime,
      quietStart: state.quietStart,
      quietEnd: state.quietEnd,
      narrative: state.narrative,
    };
  }

  getState(ownerKey = "owner"): DigestOwnerState {
    const state = this.stateOf(ownerKey);
    return {
      ...state,
      ...(state.digestCache ? { digestCache: { ...state.digestCache } } : {}),
    };
  }

  ownerKeys(): string[] {
    const keys = new Set(Object.keys(this.owners));
    if (keys.size === 0) keys.add("owner");
    return [...keys].sort();
  }

  async update(ownerKey: string, patch: Partial<DigestSettings>): Promise<DigestSettings> {
    await this.load();
    return await this.enqueue(async () => {
      const current = this.stateOf(ownerKey);
      const next: DigestOwnerState = {
        ...current,
        digestTime: timeOr(patch.digestTime, current.digestTime),
        quietStart: timeOr(patch.quietStart, current.quietStart),
        quietEnd: timeOr(patch.quietEnd, current.quietEnd),
        narrative: patch.narrative !== undefined ? patch.narrative === true : current.narrative,
      };
      if (patch.narrative !== undefined && patch.narrative !== current.narrative) {
        // 摘要风格变化后当天缓存失效，下次打开/推送重新计算。
        delete next.digestCache;
      }
      this.owners[ownerKey] = next;
      await this.persist();
      return this.get(ownerKey);
    });
  }

  async markSent(ownerKey: string, date: string, summary: string, narrative = false): Promise<void> {
    await this.load();
    await this.enqueue(async () => {
      const current = this.stateOf(ownerKey);
      this.owners[ownerKey] = {
        ...current,
        lastSentDate: date,
        digestCache: { date, summary, generatedAt: Date.now(), ...(narrative ? { narrative: true } : {}) },
      };
      await this.persist();
    });
  }

  async cacheSummary(ownerKey: string, date: string, summary: string, narrative: boolean): Promise<void> {
    await this.load();
    await this.enqueue(async () => {
      const current = this.stateOf(ownerKey);
      this.owners[ownerKey] = {
        ...current,
        digestCache: { date, summary, generatedAt: Date.now(), ...(narrative ? { narrative: true } : {}) },
      };
      await this.persist();
    });
  }
}
