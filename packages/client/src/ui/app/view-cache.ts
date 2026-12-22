/**
 * 面板最近一次成功拉取的视图缓存（仅进程内，不落盘）。
 * 面板重新打开时先用它渲染，再在后台刷新，避免二次进入先空一屏。
 *
 * 阶段 4：加入 TTL、用户维度与登出清理，避免跨用户串数据与陈旧视图常驻。
 */
interface CacheEntry {
  value: unknown;
  at: number;
}

const TTL_MS = 5 * 60 * 1000;
const views = new Map<string, CacheEntry>();
let owner = "";

/** 由登录态注入当前用户；切换用户时自动清空旧用户的缓存。 */
export function setViewCacheOwner(userId: string): void {
  if (owner === userId) return;
  owner = userId;
  views.clear();
}

function scopedKey(key: string): string {
  return owner + "\u0000" + key;
}

export function readViewCache<T>(key: string): T | null {
  const entry = views.get(scopedKey(key));
  if (!entry) return null;
  if (Date.now() - entry.at > TTL_MS) {
    views.delete(scopedKey(key));
    return null;
  }
  return entry.value as T;
}

export function writeViewCache<T>(key: string, value: T): T {
  views.set(scopedKey(key), { value, at: Date.now() });
  return value;
}

/** 按前缀失效（如某面板数据变更后清掉自己的缓存）；无前缀则清空全部。 */
export function invalidateViewCache(prefix?: string): void {
  if (!prefix) {
    views.clear();
    return;
  }
  for (const key of views.keys()) {
    if (key.slice(key.indexOf("\u0000") + 1).startsWith(prefix)) views.delete(key);
  }
}

/** 登出时清空缓存，避免下一个用户看到上一个用户的数据。 */
export function clearViewCache(): void {
  views.clear();
}
