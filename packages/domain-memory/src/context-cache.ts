/** 本地复用缓存：避免每轮重新拼装稳定 system prompt，并缓存短 TTL 的检索结果。 */

const MAX_PROMPT_ENTRIES = 64;
const MAX_RETRIEVAL_ENTRIES = 256;

export class StablePromptCache {
  private readonly entries = new Map<string, string>();

  get(key: string, build: () => string): string {
    const cached = this.entries.get(key);
    if (cached !== undefined) return cached;
    const text = build();
    this.entries.set(key, text);
    if (this.entries.size > MAX_PROMPT_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return text;
  }
}

export interface RetrievalCacheLike {
  get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T>;
}

export class RetrievalCache implements RetrievalCacheLike {
  private readonly entries = new Map<
    string,
    { value: unknown; at: number; version: number }
  >();
  private version = 0;

  async get<T>(key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
    const hit = this.entries.get(key);
    if (hit && hit.version === this.version && Date.now() - hit.at < ttlMs) {
      return hit.value as T;
    }
    const value = await load();
    this.entries.set(key, { value, at: Date.now(), version: this.version });
    if (this.entries.size > MAX_RETRIEVAL_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    return value;
  }

  /** 会话内容发生变化时调用：旧条目立即失效，不用逐条扫描 */
  invalidate(): void {
    this.version += 1;
    this.entries.clear();
  }
}
