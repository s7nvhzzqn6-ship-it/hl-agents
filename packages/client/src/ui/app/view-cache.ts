/**
 * 面板最近一次成功拉取的视图缓存（仅进程内，不落盘）。
 * 面板重新打开时先用它渲染，再在后台刷新，避免二次进入先空一屏。
 */
interface CacheEntry {
  value: unknown;
  at: number;
}

const TTL_MS = 5 * 60 * 1000;
const views = new Map<string, CacheEntry>();

export function readViewCache<T>(key: string): T | null {
  const entry = views.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > TTL_MS) {
    views.delete(key);
    return null;
  }
  return entry.value as T;
}

export function writeViewCache<T>(key: string, value: T): T {
  views.set(key, { value, at: Date.now() });
  return value;
}

/** 登出时清空缓存，避免下一个用户看到上一个用户的数据。 */
export function clearViewCache(): void {
  views.clear();
}
